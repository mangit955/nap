/** Local Nap with Docker files, Chrome and RAM recordings. Codex subscription is opt-in. */
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createDatabase } from "@nap/db/client";
import { projects } from "@nap/db/schema";
import { createProjectSession } from "@nap/db/session-bootstrap";
import { startDockerPostgres } from "@nap/db/testing/docker-postgres";
import { E2BSandboxDesktop } from "@nap/sandbox/e2b-sandbox-desktop";
import { eq } from "drizzle-orm";
import { websocket } from "hono/bun";
import { createAuth } from "../src/auth/auth.ts";
import { HTTP_SERVER_OPTIONS } from "../src/http-options.ts";
import { openComputerLocalCodex } from "./computer-local-codex.ts";
import { computerLocalSeedProvider, parseComputerLocalOptions } from "./computer-local-config.ts";
import { computerLocalProvider } from "./computer-local-model.ts";
import { LocalDockerSandboxManager } from "./computer-local-sandbox.ts";
import { prepareComputerLocalWeb } from "./computer-local-web.ts";
import { FIXTURE_CONFIG } from "./fixture-config.ts";
import { composeLocalNap, signUpLocalOwner } from "./local-nap.ts";
import { assertPortFree, scriptLifecycle } from "./script-lifecycle.ts";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const WEB = "http://127.0.0.1:3047";
const API = "http://127.0.0.1:3048";
const EMAIL = "reader@computer.test";
const PASSWORD = "Computer-local-42";
const life = scriptLifecycle("Local computer");
life.handleSignals();
const { own, stop } = life;
let runDirectory: string | undefined;

try {
  const selected = parseComputerLocalOptions(process.argv.slice(2));
  if (!selected.ok) throw new Error(selected.error.message);
  const mode = selected.value;
  const scripted = computerLocalProvider();
  let provider = scripted;
  let finishSeed = () => {};
  if (mode.kind === "codex") {
    const codex = await openComputerLocalCodex({
      nativeModel: mode.nativeModel,
      napModel: mode.napModel,
      signal: life.signal,
    });
    if (!codex.ok) throw new Error(codex.error.message);
    // Registered first so worker shutdown precedes provider disposal during reverse cleanup.
    await own("Codex subscription provider", codex.value.close);
    const seeded = computerLocalSeedProvider({ seed: scripted, interactive: codex.value.provider });
    provider = seeded.provider;
    finishSeed = seeded.finishSeed;
  }
  const model = mode.kind === "codex" ? mode.napModel : "anthropic/claude-sonnet-5";
  // Fail before Docker allocation; never replace another service on either new port.
  for (const port of [3047, 3048]) await assertPortFree(port);
  await mkdir(join(repositoryRoot, ".scratch"), { recursive: true });
  runDirectory = await mkdtemp(join(repositoryRoot, ".scratch/computer-local-"));
  life.keepRecordIn(runDirectory);
  const opened = await LocalDockerSandboxManager.open({
    repositoryRoot,
    memoryMB: 2048,
    ttlMs: 60 * 60_000,
    evidenceDirectory: join(runDirectory, "sandbox"),
    signal: life.signal,
  });
  if (!opened.ok) throw new Error(opened.error.message);
  const sandbox = opened.value;
  await own("Docker sandbox", async () => {
    const closed = await sandbox.close();
    if (!closed.ok) throw new Error(closed.error.message);
  });
  const postgres = await startDockerPostgres({ signal: life.signal });
  await own("local Postgres", postgres.stop);
  const { db, close } = createDatabase(postgres.url);
  await own("database client", close);
  const copied = await prepareComputerLocalWeb({ repositoryRoot, runDirectory });
  if (!copied.ok) throw new Error(copied.error.message);
  await own("isolated web copy", copied.value.close);
  const secret = randomBytes(32).toString("hex");
  const auth = createAuth(db, { secret, baseUrl: API, webOrigin: WEB, allowAnonymous: true });
  const owner = await signUpLocalOwner(db, auth, {
    api: API,
    web: WEB,
    name: "Local computer reader",
    email: EMAIL,
    password: PASSWORD,
  });
  const created = await createProjectSession(db, {
    userId: owner.id,
    name:
      mode.kind === "codex"
        ? "Real Docker computer · Codex subscription · scripted fixture seed"
        : "Real Docker computer · scripted model · RAM recordings",
  });
  const desktop = new E2BSandboxDesktop({ sandbox });
  const config = {
    ...FIXTURE_CONFIG,
    NAP_WEB_ORIGIN: WEB,
    NAP_FREE_MODEL: model,
    NAP_WORKER_CONCURRENCY: 1,
    NAP_MAX_STEPS: 40,
    NAP_CONTEXT_BUDGET_TOKENS: 80_000,
    NAP_SANDBOX_TTL_MINUTES: 60,
    NAP_REAP_IDLE_MINUTES: 59,
    NAP_DRAIN_TIMEOUT_SECONDS: 30,
    // One project on the one local Docker sandbox the machine can spare, and one more to restart.
    NAP_MAX_SANDBOXES_TOTAL: 2,
  };
  const { composed } = composeLocalNap({
    db,
    config,
    auth,
    secret,
    sandbox,
    provider,
    verifyKey: async () => ({
      ok: false,
      message: "Real API keys are disabled in this local app.",
    }),
    desktop: { transport: desktop, recordings: desktop },
  });
  await own("Nap worker and timers", async () => {
    composed.github.stop();
    composed.reaper.stop();
    composed.janitor.stop();
    await composed.worker.stop();
  });
  const seeded = await composed.runtime.runTurn({
    sessionId: created.sessionId,
    turnId: crypto.randomUUID(),
    message:
      "Build the local Notes demonstration so I can test saving a note in the real computer.",
    model: config.NAP_FREE_MODEL,
    signal: life.signal,
  });
  if (!seeded.ok) throw new Error("The local source/build turn did not finish successfully.");
  await db.update(projects).set({ status: "ready" }).where(eq(projects.id, created.projectId));
  finishSeed();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 3048,
    ...HTTP_SERVER_OPTIONS,
    fetch: composed.app.fetch,
    websocket,
  });
  await own("local API", async () => {
    await server.stop(true);
  });
  const web = Bun.spawn(
    [
      "node",
      join(repositoryRoot, "apps/web/node_modules/next/dist/bin/next"),
      "dev",
      copied.value.directory,
      "--webpack",
      "--port",
      "3047",
      "--hostname",
      "127.0.0.1",
    ],
    {
      cwd: copied.value.directory,
      env: {
        ...process.env,
        NEXT_PUBLIC_API_URL: API,
        NEXT_PUBLIC_API_WS_URL: "ws://127.0.0.1:3048",
      },
      stdout: "inherit",
      stderr: "inherit",
    },
  );
  await own("local Next server", async () => {
    web.kill("SIGTERM");
    const kill = setTimeout(() => web.kill("SIGKILL"), 15_000);
    try {
      await web.exited;
    } finally {
      clearTimeout(kill);
    }
  });
  void web.exited.then(() => {
    if (!life.ending)
      void stop().catch((error: unknown) => {
        console.error(String(error));
        process.exitCode = 1;
      });
  });
  const deadline = Date.now() + 90_000;
  let ready = false;
  while (Date.now() < deadline && !life.ending) {
    try {
      ready = (await fetch(`${WEB}/sign-in`, { signal: AbortSignal.timeout(3000) })).status === 200;
      if (ready) break;
    } catch {
      /* Next's first compilation may still be in progress. */
    }
    await Bun.sleep(300);
  }
  if (!ready) throw new Error("The isolated local web app did not become ready.");
  const workspace = `${WEB}/p/${created.projectId}`;
  await writeFile(
    join(runDirectory, "run.json"),
    JSON.stringify(
      {
        mode: mode.kind === "codex" ? "codex-subscription-local-docker" : "scripted-local-docker",
        model,
        nativeModel: mode.kind === "codex" ? mode.nativeModel : null,
        seed: "scripted",
        pid: process.pid,
        workspace,
        api: API,
        ...created,
      },
      null,
      2,
    ),
  );
  life.started();
  console.log(
    `\nLocal real computer: ${workspace}\nLogin: ${EMAIL} / ${PASSWORD}\n${
      mode.kind === "codex"
        ? `Scripted Notes fixture seed; subsequent turns use the existing ChatGPT Codex subscription with ${mode.nativeModel}.\nNap owns tools and the real Docker files/Git/build/Chrome/input/video. Codex runs read-only in a private host directory with known tools disabled; residual host read access is not fully isolated.\nNo E2B, OpenRouter or API-key model calls.`
        : "Scripted model, real Docker files/Git/build/Chrome/input/video. No E2B, OpenRouter or other model calls."
    }\nRecordings are RAM-only until exit. Stop with Ctrl-C.\nRun evidence: ${runDirectory}\n`,
  );
} catch (error) {
  process.exitCode = await life.fail(error);
}
