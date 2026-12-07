/**
 * Finding the verify-nap run to act on, and the page it drives: shared by the one-action driver
 * (`verify-nap.ts`) and the checks that drive several actions in one go (`frame-check.ts`).
 */
import { execFileSync } from "node:child_process";
import { access, readdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "playwright-core";
import {
  type Command,
  chooseRun,
  FIXTURE_MARKER,
  type FoundRun,
  type RunFile,
  RunFileSchema,
  StartedFileSchema,
} from "./verify-nap-cli.ts";

export const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether `pid` is still the process that was recorded, not one the OS has since reused: its
 * command line has to contain the marker recorded with it.
 */
export function ours(pid: number, marker: string): boolean {
  if (!alive(pid)) return false;
  try {
    return execFileSync("ps", ["-ww", "-o", "command=", "-p", String(pid)], {
      encoding: "utf8",
    }).includes(marker);
  } catch {
    return false;
  }
}

export const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

export async function readRun(directory: string): Promise<RunFile> {
  const raw = await readFile(join(directory, "run.json"), "utf8").catch(() => {
    throw new Error(`${directory} has no run.json: its fixture never became ready.`);
  });
  const parsed = RunFileSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) throw new Error(`${directory}/run.json is not a verify-nap run file.`);
  return parsed.data;
}

export async function readStarted(directory: string) {
  const raw = await readFile(join(directory, "started.json"), "utf8").catch(() => null);
  if (raw === null) return null;
  // A file that will not parse belongs to a run this command cannot act on; skipping it keeps a
  // broken run from failing every command meant for a healthy one.
  try {
    const parsed = StartedFileSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Every run directory that has not been cleaned up: live, still starting, or stale (it died). */
export async function findRuns(): Promise<FoundRun[]> {
  const scratch = join(repositoryRoot, ".scratch");
  const found: FoundRun[] = [];
  for (const entry of await readdir(scratch).catch(() => [])) {
    if (!entry.startsWith("verify-nap-")) continue;
    const directory = join(scratch, entry);
    if (await exists(join(directory, "cleanup.json"))) continue;
    const started = await readStarted(directory);
    if (started === null) continue;
    const up = ours(started.pid, FIXTURE_MARKER);
    // A fixture still starting has no run.json yet and cannot be driven; `ready` waits for it.
    const ready = up && (await exists(join(directory, "run.json")));
    found.push({ directory, state: ready ? "live" : up ? "starting" : "stale" });
  }
  return found;
}

/** The run named by --run or VERIFY_NAP_RUN, else the only one that fits the command. */
export async function findRunDirectory(explicit: string | undefined, kind: Command["kind"]) {
  const named = explicit ?? process.env.VERIFY_NAP_RUN;
  if (named !== undefined) return resolve(named);
  const chosen = chooseRun(await findRuns(), kind);
  if (!chosen.ok) throw new Error(chosen.error);
  return chosen.value;
}

/**
 * Waits until React has hydrated the page. Before that the markup is there but inert: a value
 * filled into a textbox is wiped by hydration and a click submits the form natively, which on
 * a first, still-compiling `next dev` request is several seconds of a page that looks ready.
 * Next's root layout renders <body>, so a fiber on it means the tree is live.
 */
export async function hydrated(page: Page) {
  await page.waitForLoadState("load");
  await page.waitForFunction(
    () => Object.keys(document.body).some((key) => key.startsWith("__reactFiber$")),
    undefined,
    { timeout: 120_000 },
  );
}
