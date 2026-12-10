/**
 * A review's result in the two shapes a job already knows: a check, and the failure a repair is
 * prompted from (ADR-0036 D4), and the product job's review round itself.
 *
 * Both compositions read the shapes from here, the product's job and the Terminal-Bench turn, so
 * the findings the agent is sent back with are rendered the same way in each.
 */

import { checkedOutBranch, discardUncommitted, workspaceState } from "@nap/sandbox/git";
import type { NapEvent, VerifiedCheck } from "@nap/shared/events";
import { getLogger } from "@nap/shared/logging";
import type { Effort } from "@nap/shared/model-lines";
import type { ModelCredentials } from "@nap/shared/ports/llm-provider";
import {
  MAX_REVIEW_ROUNDS,
  REVIEW_CHECK_NAME,
  type Reviewer,
  type ReviewFinding,
  type ReviewResult,
} from "@nap/shared/ports/reviewer";
import type { SandboxManager } from "@nap/shared/ports/sandbox-manager";
import { addUsage, type TokenUsage } from "@nap/shared/usage";
import type { CheckFailure } from "./verify-turn.ts";

export type JobReviewRequest = {
  reviewer: Reviewer;
  sandbox: SandboxManager;
  sandboxId: string;
  /** The commit the checks just passed, which the workspace is put back to afterwards. */
  commitSha: string;
  jobId: string;
  /** The session's log, which says how many reviews this job has had and what it changed. */
  history: readonly NapEvent[];
  objective: string;
  model: string | undefined;
  effort: Effort | undefined;
  credentials: ModelCredentials | undefined;
  signal: AbortSignal | undefined;
};

/**
 * What one review of a product job came to: the check to record, and what it cost.
 *
 * Kept apart because a review can cost tokens and still have no check to record, and the person
 * is billed for those tokens either way.
 */
export type JobReview = {
  /**
   * `null` when the job has had its `MAX_REVIEW_ROUNDS`, counted from the log so a restart cannot
   * reset the count, and when the branch cannot be read, every attempt throws or the workspace
   * cannot be put back: a review that did not happen cleanly blocks nothing, and the job goes on
   * as its checks decided.
   */
  verdict: ReturnType<typeof reviewCheck> | null;
  /** What every attempt that returned cost together; `null` when none did. */
  usage: TokenUsage | null;
};

const NO_REVIEW: JobReview = { verdict: null, usage: null };

/**
 * Reviews one claim of done may have. A review that does not finish, from a model error or an
 * unreadable report, says nothing either way, so the claim gets one more before it is let through
 * unreviewed. Retries of one claim are not rounds: `MAX_REVIEW_ROUNDS` counts claims reviewed, and
 * a job's log records one review however many attempts it took.
 */
export const REVIEW_ATTEMPTS_PER_CLAIM = 2;

/**
 * Whether a review decided the claim: it finished cleanly, or it proved a problem however it
 * ended, since a `Reviewer` may report blocking findings with a failure beside them. Anything else
 * is worth another attempt (`REVIEW_ATTEMPTS_PER_CLAIM`).
 */
export function reviewDecided(result: ReviewResult): boolean {
  return (result.status === "completed" && result.failure === null) || result.blocking.length > 0;
}

/**
 * One review of a product job, tried once more on the same commit when it does not finish.
 *
 * The workspace is put back to the checked commit after every attempt if the review changed it.
 * The reviewer has no tool that writes, but a command it runs can (ADR-0036 D2), and nothing it
 * left may reach the next attempt, the next turn or the pull request.
 */
export async function reviewJob(request: JobReviewRequest): Promise<JobReview> {
  if (reviewRounds(request.history, request.jobId) >= MAX_REVIEW_ROUNDS) return NO_REVIEW;
  // The ports report rather than throw, but the job's checks have already passed by now, and a
  // review must never turn that into a failed turn.
  try {
    return await reviewWithRetry(request);
  } catch (error) {
    getLogger().warn({ err: error }, "the review could not be run");
    return NO_REVIEW;
  }
}

async function reviewWithRetry(request: JobReviewRequest): Promise<JobReview> {
  // Read before anything is spent: without the branch, nothing a review's commands changed could
  // be put back safely, so there is no review.
  const branch = await checkedOutBranch(request.sandbox, request.sandboxId);
  if (!branch.ok) return NO_REVIEW;
  let usage: TokenUsage | null = null;
  let result: ReviewResult | null = null;
  for (let attempt = 1; attempt <= REVIEW_ATTEMPTS_PER_CLAIM; attempt += 1) {
    const reviewed = await reviewAndPutBack(request, branch.value);
    // Every attempt's tokens were billed, so all of them are counted, whatever the verdict.
    if (reviewed.result !== null)
      usage = usage === null ? reviewed.result.usage : addUsage(usage, reviewed.result.usage);
    // A workspace that could not be put back is not one to review again, nor to trust a review of.
    if (!reviewed.putBack) return { verdict: null, usage };
    // An attempt that threw reported nothing, so the one before it, if any, is what is known.
    result = reviewed.result ?? result;
    if (result !== null && reviewDecided(result)) break;
    if (request.signal?.aborted === true) break;
  }
  return { verdict: result === null ? null : reviewCheck(result), usage };
}

/** One attempt, and whether the workspace is as the checks left it afterwards. */
async function reviewAndPutBack(
  request: JobReviewRequest,
  branch: string | null,
): Promise<{ result: ReviewResult | null; putBack: boolean }> {
  const { sandbox, sandboxId, commitSha, jobId, history } = request;
  const before = await workspaceState(sandbox, sandboxId);
  let result: ReviewResult | null = null;
  try {
    result = await request.reviewer.review({
      sandbox,
      sandboxId,
      objective: request.objective,
      changedFiles: changedFilesOf(history, jobId),
      model: request.model,
      effort: request.effort,
      credentials: request.credentials,
      signal: request.signal,
    });
    getLogger().info(
      {
        commitSha,
        status: result.status,
        blocking: result.blocking.length,
        notes: result.notes.length,
        steps: result.steps,
        usage: result.usage,
      },
      "reviewed the job",
    );
  } catch (error) {
    getLogger().warn({ err: error }, "the review could not be run");
  }
  // Whether or not the review finished: its commands may have run either way.
  return { result, putBack: await putBack(request, branch, before) };
}

/**
 * Resets the workspace to the checked commit and branch if the review changed either, and says
 * whether it is now as the checks left it. Never throws: the review has already been paid for by
 * the time this runs, and a throw would lose the record of that along with the review.
 */
async function putBack(
  { sandbox, sandboxId, commitSha }: JobReviewRequest,
  branch: string | null,
  before: Awaited<ReturnType<typeof workspaceState>>,
): Promise<boolean> {
  try {
    const after = await workspaceState(sandbox, sandboxId);
    const branchAfter = await checkedOutBranch(sandbox, sandboxId);
    const unchanged =
      branchAfter.ok &&
      branch === branchAfter.value &&
      before.ok &&
      after.ok &&
      before.value === after.value;
    if (unchanged) return true;
    const reset = await discardUncommitted(sandbox, sandboxId, { sha: commitSha, branch });
    if (!reset.ok)
      getLogger().warn({ err: reset.error }, "could not reset the workspace after the review");
    return reset.ok;
  } catch (error) {
    getLogger().warn({ err: error }, "could not reset the workspace after the review");
    return false;
  }
}

/** Reviews the job has had, read from its `verification.completed` events. */
export function reviewRounds(history: readonly NapEvent[], jobId: string): number {
  return history.filter(
    (event) =>
      event.type === "verification.completed" &&
      event.payload.jobId === jobId &&
      event.payload.checks.some((check) => check.name === REVIEW_CHECK_NAME),
  ).length;
}

/** The review as a check, and, when it found something it proved, the failure to repair. */
export function reviewCheck(result: ReviewResult): {
  check: VerifiedCheck;
  failure: CheckFailure | null;
} {
  if (result.blocking.length === 0) {
    const notes: ReviewFinding[] = [
      ...(result.failure === null
        ? []
        : [
            // Quoted, not summarised: it can be a provider's or the sandbox's own error message,
            // which may echo a tool result back, and a public pull request shows no quotes.
            {
              summary: "The review did not finish cleanly:",
              command: null,
              observed: result.failure,
            },
          ]),
      ...result.notes,
    ];
    return {
      check:
        notes.length === 0
          ? { name: REVIEW_CHECK_NAME, outcome: "passed", output: null }
          : {
              name: REVIEW_CHECK_NAME,
              outcome: "passed",
              output: notes.map(renderFinding).join("\n\n"),
              findings: notes,
            },
      failure: null,
    };
  }

  const output = result.blocking.map(renderFinding).join("\n\n");
  const count = result.blocking.length;
  return {
    check: { name: REVIEW_CHECK_NAME, outcome: "failed", output },
    failure: {
      name: REVIEW_CHECK_NAME,
      detail: `${count} ${count === 1 ? "problem" : "problems"} shown by commands the reviewer ran`,
      output,
    },
  };
}

/** One finding as a person, or the agent, reads it: what is wrong, and the evidence. */
export function renderFinding(finding: ReviewFinding): string {
  if (finding.command === null && finding.observed === null) return `- ${finding.summary}`;
  return [
    `- ${finding.summary}`,
    ...(finding.command === null ? [] : [`  \`${finding.command}\` printed:`]),
    ...(finding.observed ?? "").split("\n").map((line) => `    ${line}`),
  ].join("\n");
}

/**
 * The files the agent changed, oldest first, once each: what the reviewer is pointed at.
 *
 * With a `jobId`, only those changed since that job opened, across all of its turns, because a
 * repair's review is of the job's work, not of the repair alone.
 */
export function changedFilesOf(events: readonly NapEvent[], jobId?: string): string[] {
  const start =
    jobId === undefined
      ? 0
      : events.findIndex((event) => event.type === "job.started" && event.payload.jobId === jobId);
  const files = new Set<string>();
  for (const event of events.slice(Math.max(start, 0)))
    if (event.type === "file.changed") files.add(event.payload.path);
  return [...files];
}
