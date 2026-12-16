/** Local app on real auth/Postgres/queue/WebSocket with fake desktop/model/storage. No cloud clients.
 * Run: bun apps/api/scripts/computer-preview.ts. Stop with Ctrl-C to remove the disposable database.
 */
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createDatabase } from "@nap/db/client";
import { projects } from "@nap/db/schema";
import { createProjectSession } from "@nap/db/session-bootstrap";
import { startDockerPostgres } from "@nap/db/testing/docker-postgres";
import { FakeSandboxDesktop } from "@nap/sandbox/testing/fake-sandbox-desktop";
import { InMemorySandboxManager } from "@nap/sandbox/testing/in-memory-sandbox-manager";
import { eq } from "drizzle-orm";
import { websocket } from "hono/bun";
import { createAuth } from "../src/auth/auth.ts";
import { computerPreviewProvider } from "./computer-preview-model.ts";
import { fakeSandbox } from "./fake-turn.ts";
import { FIXTURE_CONFIG } from "./fixture-config.ts";
import { composeLocalNap, signUpLocalOwner } from "./local-nap.ts";

const WEB = "http://localhost:3037";
const API = "http://localhost:3038";
const EMAIL = "reader@computer.test";
const PASSWORD = "Computer-preview-42";
const secret = "computer-preview-local-secret-32";
const postgres = await startDockerPostgres();
const { db, close } = createDatabase(postgres.url);
const auth = createAuth(db, {
  secret,
  baseUrl: API,
  webOrigin: WEB,
  allowAnonymous: true,
});
const owner = await signUpLocalOwner(db, auth, {
  api: API,
  web: WEB,
  name: "Local reader",
  email: EMAIL,
  password: PASSWORD,
});
const created = await createProjectSession(db, { userId: owner.id, name: "Computer playground" });
const frame = new Uint8Array(
  await readFile(
    fileURLToPath(new URL("../../../packages/sandbox/fixtures/desktop.jpg", import.meta.url)),
  ),
);
const desktop = new FakeSandboxDesktop({ bytes: frame, width: 1024, height: 768 });
const sandbox = fakeSandbox().script(/git diff --no-ext-diff/, {
  exitCode: 0,
  stdout: "+++ src/Notes.tsx\n+<button>Save</button>",
});
const previewUrl = "http://localhost:3039";
sandbox.getPreviewUrl = async (sandboxId, port) => {
  const alive = await InMemorySandboxManager.prototype.getPreviewUrl.call(sandbox, sandboxId, port);
  return alive.ok ? { ...alive, value: previewUrl } : alive;
};
const preview = Bun.serve({
  hostname: "127.0.0.1",
  port: 3039,
  fetch: () =>
    new Response(
      `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{font:16px system-ui;max-width:640px;margin:60px auto;padding:24px;background:#f6f7fb;color:#20222a}input,button{font:inherit;padding:12px;border-radius:10px;border:1px solid #ccc}button{background:#346bf1;color:white}li{padding:12px}</style></head><body><p>Local synthetic app · no cloud services</p><h1>Notes</h1><form><input aria-label="Note" placeholder="Write a note" required><button>Save</button></form><ul aria-label="Saved notes"></ul><script>document.querySelector('form').onsubmit=e=>{e.preventDefault();const i=document.querySelector('input');const li=document.createElement('li');li.textContent=i.value;document.querySelector('ul').append(li);i.value='';};</script></body></html>`,
      { headers: { "content-type": "text/html" } },
    ),
});
const config = {
  ...FIXTURE_CONFIG,
  NAP_WEB_ORIGIN: WEB,
  NAP_FREE_MODEL: "anthropic/claude-sonnet-5",
  NAP_WORKER_CONCURRENCY: 1,
  NAP_MAX_STEPS: 40,
  NAP_CONTEXT_BUDGET_TOKENS: 80_000,
};
const { composed, queue } = composeLocalNap({
  db,
  config,
  auth,
  secret,
  sandbox,
  provider: computerPreviewProvider(350),
  verifyKey: async () => ({
    ok: false,
    message: "Real API keys are disabled in this local preview.",
  }),
  desktop: { transport: desktop.transport },
});
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 3038,
  fetch: composed.app.fetch,
  websocket,
});
const seedId = crypto.randomUUID();
await queue.enqueue({
  id: seedId,
  sessionId: created.sessionId,
  userId: owner.id,
  kind: "turn",
  message: "Save notes and find them in the list",
  model: config.NAP_FREE_MODEL,
  billsToUser: false,
});
const seedDeadline = Date.now() + 60_000;
for (;;) {
  const status = await queue.getStatus({
    id: seedId,
    sessionId: created.sessionId,
    userId: owner.id,
  });
  if (status?.state === "done") break;
  if (!status || status.state === "failed" || status.state === "orphaned")
    throw new Error("The local preview seed turn did not finish successfully.");
  if (Date.now() >= seedDeadline) throw new Error("The local preview seed turn is still pending.");
  await new Promise<void>((resolve) => setTimeout(resolve, 100));
}
await db.update(projects).set({ status: "ready" }).where(eq(projects.id, created.projectId));
const web = Bun.spawn(["bun", "run", "dev", "--port", "3037"], {
  cwd: fileURLToPath(new URL("../../web", import.meta.url)),
  env: { ...process.env, NEXT_PUBLIC_API_URL: API, NEXT_PUBLIC_API_WS_URL: "ws://localhost:3038" },
  stdout: "inherit",
  stderr: "inherit",
});
console.log(
  `\nLocal app: ${WEB}/sign-in\nLogin: ${EMAIL} / ${PASSWORD}\nWorkspace: ${WEB}/p/${created.projectId}\nAll model, desktop and storage operations are fakes. First app test fails; after Fix it, the next passes.`,
);
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  web.kill();
  composed.github.stop();
  composed.reaper.stop();
  composed.janitor.stop();
  await composed.worker.stop();
  server.stop(true);
  preview.stop(true);
  await close();
  await postgres.stop();
  process.exit(0);
}
process.on("SIGINT", () => {
  void stop();
});
process.on("SIGTERM", () => {
  void stop();
});
void web.exited.then(() => stop());
