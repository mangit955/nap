/**
 * Putting a task's directory back after a review, as the product puts a repository back to its
 * commit (ADR-0036 D2).
 *
 * The reviewer has no tool that writes, but its commands can: running the task's program to check
 * it can create the very file the hidden tests read. In the product the job's work is committed,
 * and the workspace is reset to that commit. A benchmark task's machine has no commit, so this
 * copies the task's directory before the review and, afterwards, puts back every file the review
 * wrote: a changed file from the copy, a new one removed.
 *
 * Its limits. A directory over `COPY_LIMIT_KB` is not copied, so what a review writes there is
 * listed but stays, and the record says so. What it cannot see, it cannot record: a file a review
 * deleted, a new empty directory or link, and a file name containing a newline are not put back,
 * and `restored` does not cover them. A write in the same clock tick as the mark is not seen
 * either, which a review cannot make: its first command comes a model call later. And it puts back whatever changed while the review ran, so a
 * file the agent's own background process wrote then is put back too.
 */

import { DEFAULT_EXEC_TIMEOUT_MS } from "@nap/sandbox/channel-sandbox-manager";
import { PROJECT_ROOT_PATH } from "@nap/shared/files-protocol";
import type { SandboxManager } from "@nap/shared/ports/sandbox-manager";
import { shellQuote } from "@nap/shared/shell";

/** The largest directory copied before a review: a tar of it is written and read once each. */
export const COPY_LIMIT_KB = 200 * 1024;

/** How many written files a review's record lists. Every one is put back, listed or not. */
export const WROTE_LIMIT = 20;

/**
 * How long a review's last command can outlive the moment the review is stopped. Stopping a review
 * only stops Nap waiting (`exec-channel.ts`); the command itself ends at its own bound inside the
 * machine, which `boundedBy` sets to that moment, rounded up to a second, with `timeout -k 5` to
 * kill it if it ignores the first signal. A restore that started sooner could miss its last writes.
 */
export const REVIEW_COMMAND_KILL_GRACE_MS = 7_000;

/**
 * The sandbox as a review sees it when the task has a deadline: every command it runs is bounded
 * inside the machine to end when the review must stop, so none is still writing when what the
 * review wrote is put back. Everything else passes through to the real sandbox.
 */
export function boundedBy(
  sandbox: SandboxManager,
  stopsAt: number,
  clock: () => number,
): SandboxManager {
  const exec: SandboxManager["exec"] = (sandboxId, command, onOutput, options) =>
    sandbox.exec(sandboxId, command, onOutput, {
      ...options,
      timeoutMs: Math.max(
        1_000,
        Math.min(options?.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS, stopsAt - clock()),
      ),
    });
  // A proxy rather than a copy, so a sandbox class's private state stays reachable: every other
  // member is the real one, called on the real object.
  return new Proxy(sandbox, {
    get(target, key) {
      if (key === "exec") return exec;
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export type ReviewGuardPaths = {
  /** The task's directory, as the agent sees it. */
  root: string;
  /** Where the mark, the copy and the list go: outside the task's directory. */
  scratch: string;
};

const DEFAULT_PATHS: ReviewGuardPaths = { root: PROJECT_ROOT_PATH, scratch: "/tmp/nap-review" };

/** What `afterReview` found and did. */
export type ReviewGuardOutcome = {
  /** Files the review wrote, up to `WROTE_LIMIT`; `null` when that could not be read. */
  wrote: string[] | null;
  /** Whether what it wrote was put back. False when the directory was not copied. */
  restored: boolean;
};

/** Marks the review's start, and copies the task's directory if it is small enough to. */
export async function beforeReview(
  sandbox: SandboxManager,
  sandboxId: string,
  paths: ReviewGuardPaths = DEFAULT_PATHS,
): Promise<{ marked: boolean; copied: boolean }> {
  const scratch = shellQuote(paths.scratch);
  const command = [
    `rm -rf ${scratch} && mkdir -p ${scratch} && cd ${shellQuote(paths.root)}`,
    // The mark is taken after the copy, so the copy's own reads cannot make a file look written.
    `if [ "$(du -sk . | cut -f1)" -le ${COPY_LIMIT_KB} ] && tar -cf ${scratch}/copy.tar . 2>/dev/null; then echo copied; else rm -f ${scratch}/copy.tar; echo not-copied; fi`,
    `touch ${scratch}/start`,
  ].join(" && ");
  const result = await sandbox.exec(sandboxId, command);
  if (!result.ok || result.value.exitCode !== 0) return { marked: false, copied: false };
  return { marked: true, copied: result.value.stdout.trim() === "copied" };
}

/** Lists what the review wrote and, when there is a copy, puts each file back from it. */
export async function afterReview(
  sandbox: SandboxManager,
  sandboxId: string,
  before: { marked: boolean; copied: boolean },
  paths: ReviewGuardPaths = DEFAULT_PATHS,
): Promise<ReviewGuardOutcome> {
  if (!before.marked) return { wrote: null, restored: false };
  const scratch = shellQuote(paths.scratch);
  const command = [
    `cd ${shellQuote(paths.root)}`,
    `find . -path ./.git -prune -o -type f -newer ${scratch}/start -print > ${scratch}/wrote 2>/dev/null`,
    // A repository's history is listed as one entry and put back whole: a checkout, a commit or a
    // garbage collection changes refs and objects no file-by-file restore would get right.
    `{ [ ! -d .git ] || [ -z "$(find .git -newer ${scratch}/start -print 2>/dev/null | head -n 1)" ] || echo ./.git >> ${scratch}/wrote; }`,
    `head -n ${WROTE_LIMIT} ${scratch}/wrote`,
    ...(before.copied
      ? [
          // A file the copy has comes back as it was; one it lacks was new, and stays removed.
          `while IFS= read -r f; do rm -rf -- "$f"; tar -xf ${scratch}/copy.tar -- "$f" 2>/dev/null || true; done < ${scratch}/wrote`,
        ]
      : []),
    `rm -rf ${scratch}`,
  ].join(" && ");
  const result = await sandbox.exec(sandboxId, command);
  if (!result.ok || result.value.exitCode !== 0) return { wrote: null, restored: false };
  return {
    wrote: result.value.stdout.split("\n").filter((line) => line !== ""),
    restored: before.copied,
  };
}
