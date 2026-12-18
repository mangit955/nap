// Scratch: open, create, destroy, close on real Docker, then print the evidence log normalised.
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(process.argv[2] ?? ".");
const { LocalDockerSandboxManager } = await import(join(root, "apps/api/scripts/computer-local-sandbox.ts"));
const dir = mkdtempSync(join(tmpdir(), "nap-evidence-probe-"));
const repositoryRoot = resolve(process.argv[3] ?? root);
const opened = await LocalDockerSandboxManager.open({ repositoryRoot, memoryMB: 1024, ttlMs: 120_000, evidenceDirectory: dir });
if (!opened.ok) throw new Error(opened.error.message);
const m = opened.value;
const created = await m.create("evidence-probe");
if (!created.ok) throw new Error(created.error.message);
const ran = await m.exec(created.value.id, "echo hi");
console.log("exec", JSON.stringify(ran.ok ? { exitCode: ran.value.exitCode, stdout: ran.value.stdout } : ran));
const url = await m.getPreviewUrl(created.value.id, 5173);
console.log("preview url ok", url.ok && /^http:\/\/127\.0\.0\.1:\d+$/.test(url.value));
console.log("destroy", JSON.stringify(await m.destroy(created.value.id)));
console.log("close", JSON.stringify(await m.close()));
const [file] = readdirSync(dir);
console.log("evidence file", file?.replace(/[0-9a-f-]{36}/, "<run>"));
for (const line of readFileSync(join(dir, file as string), "utf8").trim().split("\n")) {
  const e = JSON.parse(line);
  for (const k of ["at", "runId", "containerId"]) if (k in e) e[k] = `<${k}>`;
  console.log(JSON.stringify(e));
}
