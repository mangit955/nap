/**
 * A job, round by round: arbitrate the turn's claim with the project's checks, and prompt a
 * repair turn while they say no and the budget lasts (docs/adr/0006). Part of
 * `SingleAgentRuntime`.
 */
import { VERIFICATION_ROUND_LIMIT_MS } from "@nap/shared/command-windows";
import type { JobOutcome, NapEvent } from "@nap/shared/events";
import { MAX_REPAIR_ATTEMPTS } from "@nap/shared/job-state";
import { getLogger, withLogContext } from "@nap/shared/logging";
import { REVIEW_REPAIRS_LEFT } from "@nap/shared/ports/reviewer";
import type { TurnOutcome } from "@nap/shared/ports/runtime";
import type { VerificationResult } from "@nap/verify/run-checks";
import { finishRepositoryJob, photograph, preserve } from "./project-steps.ts";
import { type JobReviewRequest, reviewJob } from "./review-round.ts";
import {
  type JobRun,
  type Payload,
  type RuntimeCore,
  scopeFor,
  type TurnScope,
} from "./runtime-core.ts";
import { repair } from "./turn-attempt.ts";
import { type CheckFailure, failureOf, toVerifiedChecks, verifyTurn } from "./verify-turn.ts";

/**
 * What a job leaves to do after its rounds, carried across them by `driveJob`.
 */
type JobTail = {
  /**
   * The snapshot of the newest round that committed. At most one is ever in flight, because the
   * next round does not begin until it has settled.
   */
  preserving: Promise<void>;
  /** Whether any round this loop ran committed — the one thing worth a new picture. */
  changed: boolean;
};

/**
 * Where the loop is picked up: after a turn this process just ran, or at whatever a restart
 * found in the log. See `continue-job.ts`.
 */
type JobEntry = {
  /** The turn to arbitrate — or, for a continued job, the commit it left behind. */
  outcome: TurnOutcome;
  /** A failure already recorded, to repair from without asking the project again. */
  failed: CheckFailure | null;
  /** Whether the first round writes its own `verification.started`. */
  announce: boolean;
  /**
   * Whether that first arbitration follows a turn this loop ran, and so has work to snapshot
   * and something new to photograph. False for a continuation: it is arbitrating a commit that
   * was preserved before the process died.
   */
  fresh: boolean;
};

/**
 * The job, turn by turn, until something ends it.
 *
 * Every iteration arbitrates one completed turn and then decides whether there is another to
 * run. This loop is the whole of the repair machinery: a repair turn needs no new lifecycle
 * because it is the same one, run again with a different prompt.
 *
 * **It is also where a continued job rejoins.** A job left open by a process restart is the
 * same job with some of its budget spent, so opening the project hands this the state the log
 * folded to and lets it carry on (`continue-job.ts`). The entry says which of the loop's two
 * halves to start in: a commit nothing has checked enters at the arbitration, and a failure
 * the log already recorded enters at the repair it prompts.
 *
 * **Every round that commits is snapshotted, and the next round waits for it.** A repair does not
 * begin until the round before it has reached storage, or failed to: a worker can die outright,
 * with no `finally` run, and a repair that had committed by then would leave the newest durable
 * snapshot older than both rounds. The job does not return — so the lease does not go back —
 * until the last of them has settled either. See the note on `preserve`.
 *
 * **The picture is asked for once, as the job closes**, and only if some round of it changed the
 * app: a repair round's app is one its own checks just called broken, and the round that closes
 * the job may itself have committed nothing.
 */
export async function driveJob(
  core: RuntimeCore,
  run: JobRun,
  entry: JobEntry,
): Promise<TurnOutcome> {
  const tail: JobTail = { preserving: Promise.resolve(), changed: false };
  // `finally`, because a close that throws after the last round committed must still not hand
  // the lease back over its upload.
  // `preserve` never rejects, so this cannot replace the error it waits behind.
  const outcome = await driveRounds(core, run, entry, tail).finally(() => tail.preserving);

  // Not for a turn that was stopped: a worker that has lost its lease does nothing further on
  // this session's behalf (`docs/scaling-design.md` §21, 10).
  const { settings } = run;
  if (
    tail.changed &&
    run.previewPort !== null &&
    settings.signal?.aborted !== true &&
    settings.work?.stopped !== true
  )
    await photograph(core, run.session.projectId, run.sandboxId, run.previewPort);
  return outcome;
}

async function driveRounds(
  core: RuntimeCore,
  run: JobRun,
  entry: JobEntry,
  tail: JobTail,
): Promise<TurnOutcome> {
  const { session, sink, sandboxId, jobId, objective, settings, attempts } = run;
  const emit = <T extends NapEvent["type"]>(type: T, payload: Payload<T>): void => {
    run.turn.emit(type, payload);
  };
  /** Written once, wherever the loop leaves. */
  const close = async (outcome: JobOutcome): Promise<void> => {
    emit("job.completed", { jobId, outcome });
    run.open = false;
    await sink.drain();
    // A publish reads the repository, and the snapshot it follows should be of what it read.
    await tail.preserving;
    if (!settings.work?.stopped)
      await finishRepositoryJob(core, {
        scope: run.turn,
        sandboxId,
        jobId,
        requestId: run.requestId,
        signal: settings.signal,
      });
  };

  let { outcome, failed, announce, fresh } = entry;

  for (;;) {
    if (settings.work?.stopped) {
      if (run.open) {
        emit("job.completed", { jobId, outcome: "abandoned" });
        run.open = false;
        await sink.drain();
      }
      return outcome;
    }
    if (failed === null) {
      if (!outcome.ok) {
        // The turn the job was riding on refused, was cancelled, or fell over. Nothing will
        // pick the job back up — that turn changed nothing, and a repair repairs a workspace
        // that was changed.
        await close("abandoned");
        return outcome;
      }

      // Before the snapshot and the photograph: this is what the person watching is waiting
      // for, and the two below are housekeeping nobody is looking at.
      failed = await arbitrate(core, {
        scope: run.turn,
        jobId,
        sandboxId,
        commitSha: outcome.commitSha,
        announce,
        previewPort: run.previewPort,
        signal: settings.signal,
        // Only an imported repository's job, which ends in a pull request, and only while
        // `REVIEW_REPAIRS_LEFT` repairs remain: the review's repair, and one more should that
        // repair break a check. A review can still end a job its checks passed out of repairs,
        // but only when two repairs in a row break a check (ADR-0036 D4).
        review:
          core.options.reviewer !== undefined &&
          settings.workspace === "repository" &&
          run.repairs <= MAX_REPAIR_ATTEMPTS - REVIEW_REPAIRS_LEFT
            ? {
                reviewer: core.options.reviewer,
                objective: run.objective,
                model: settings.model,
                effort: settings.effort,
                credentials: settings.credentials,
              }
            : null,
      });
      // Every round after the first is one this loop began itself.
      announce = true;

      // Only for a turn this loop ran. A continued job is arbitrating a commit that reached
      // storage before the process died, and re-bundling it would pay for the same bytes
      // twice — and photograph an application nothing has changed since the last shot.
      //
      // Started here and waited for before anything else is begun — a repair, a publish, the
      // lease going back — so a close that needs no wait is not held behind it. Under the lease
      // either way, and that is load-bearing: see `preserve`.
      if (fresh && outcome.commitSha !== null) {
        tail.preserving = preserve(core, session.projectId, sandboxId, outcome.commitSha);
        tail.changed = true;
      }

      // Arbitration closed the job: it passed, there was nothing to check, or the run learned
      // nothing about the project.
      if (failed === null) {
        run.open = false;
        await tail.preserving;
        await finishRepositoryJob(core, {
          scope: run.turn,
          sandboxId,
          jobId,
          requestId: run.requestId,
          signal: settings.signal,
        });
        return outcome;
      }
    }

    if (run.repairs >= MAX_REPAIR_ATTEMPTS) {
      // Nothing is reverted. The code stays committed and `HEAD` stays diverged from the
      // last checkpoint, because a user can frequently close the gap with one sentence and
      // throwing the work away to tidy an invariant is the worse trade (docs/adr/0006).
      await close("exhausted");
      getLogger().warn(
        { check: failed.name, repairs: run.repairs },
        "the repair attempts are spent and the checks are still red",
      );
      return outcome;
    }

    // The barrier between rounds: the repair must not commit over a round that is not yet
    // durable. Before the cancel check below, so a cancel that lands during the upload is heard.
    await tail.preserving;

    // Cancellation stops the loop, not just the turn. The signal is checked here as well as
    // inside the agent because this is the one moment where nothing is running: a cancel
    // that landed while the checks were running would otherwise start another turn on it.
    if (settings.signal?.aborted === true) {
      await close("abandoned");
      getLogger().info({ check: failed.name }, "the job was cancelled before its repair");
      return outcome;
    }

    // Recorded before the repair runs, so the turn that is about to try again is told what
    // the checks have said every time so far — including this time.
    attempts.push({ check: failed.name, detail: failed.detail, output: failed.output });

    run.repairs += 1;
    const attempt = run.repairs;
    // A fresh id, and the only kind this runtime still allocates. A repair is a distinct Turn
    // (docs/adr/0006) that shares the request's *lease* rather than its identity — the request
    // id names the Turn it began, and a repair is not that Turn. The repair prompt records
    // both identities so recovery can close this child without closing a later request.
    const repairTurnId = core.newTurnId();
    run.turn = scopeFor(core, session, sink, run.turn.history, settings.sessionId, repairTurnId);
    const repaired = failed;
    outcome = await withLogContext(getLogger(), { turnId: repairTurnId }, () =>
      repair(core, {
        requestId: run.requestId,
        jobId,
        settings,
        scope: run.turn,
        sandboxId,
        failed: repaired,
        previewPort: run.previewPort,
        attempt,
        job: {
          objective,
          attempts: [...attempts],
          ...(run.plan === undefined ? {} : { plan: run.plan }),
        },
      }),
    );
    failed = null;
    fresh = true;
  }
}

/**
 * Arbitrating the model's claim: the turn says it is done, and this asks the project.
 *
 * **A turn that mutated nothing is not verified at all.** No commit means no claim about the
 * code — somebody asked a question and got an answer — and running a project's whole test
 * suite against a workspace nobody touched spends a minute to learn what the last
 * verification already said. The job closes *unverified*, which is neither a pass nor a
 * failure and has its own word for exactly that reason.
 *
 * **Only a passing verification checkpoints.** The commit happens either way, as it did in
 * v1; a checkpoint is the sha verification agreed with, and keeping the two apart is what
 * makes a red run unable to corrupt the last known-good state by construction (ADR-0006).
 *
 * **An errored run is not a verification and is never written as one.** `foldJobs` reads an
 * all-absent payload as *verified*, so recording a run that learned nothing would checkpoint
 * a commit against which nothing ran. The job ends *abandoned* instead — the sandbox went
 * away, and a repair turn on that asks a model to fix a machine it cannot see.
 *
 * **A composition that was asked to `trust` never gets here at all**, in the sense that it
 * returns on the first branch below: the job closes unverified, exactly as v1's turns ended.
 * See `SingleAgentRuntimeOptions.verification` for why that switch exists.
 *
 * **A red verification leaves the job open**, at `repairing`, and is the one path that writes
 * no `job.completed`: it returns the check that said no, for the caller to prompt a repair
 * turn with. Nothing here reverts — the broken code stays committed, because the attempt that
 * fixes it needs to be able to read it.
 */
async function arbitrate(
  core: RuntimeCore,
  options: {
    scope: TurnScope;
    jobId: string;
    sandboxId: string;
    commitSha: string | null;
    /**
     * Whether this round is new.
     *
     * False when a restart is finishing a `verification.started` that is already in the log:
     * `foldJobs` counts repair attempts from those, so writing a second one for the same round
     * would spend an attempt that no repair turn ever used (`continue-job.ts`).
     */
    announce: boolean;
    previewPort: number | null;
    signal: AbortSignal | undefined;
    /** What the review, if this job may have one, is asked about and billed to. */
    review: Pick<
      JobReviewRequest,
      "reviewer" | "objective" | "model" | "effort" | "credentials"
    > | null;
  },
): Promise<CheckFailure | null> {
  const { scope, jobId, sandboxId, commitSha, announce } = options;
  const { sink, emit } = scope;

  // Nothing to arbitrate against, either because the turn made no claim about the code or
  // because this composition was asked not to arbitrate at all. Both close the job
  // *unverified*, which is the word for a job whose code no check ever looked at.
  if (commitSha === null || core.options.verification === "trust") {
    emit("job.completed", { jobId, outcome: "unverified" });
    await sink.drain();
    return null;
  }

  // Drained before the checks run, not after: this event exists so that "the checks are
  // running right now" is a fact in the log rather than a gap between two others, and a
  // client cannot render a gap. Settled rather than merely drained, because the checks probe
  // the preview themselves and its announcement should not trail the verdict on it.
  if (announce) emit("verification.started", { jobId });
  await sink.settle();

  const verified = await runChecks(core, sandboxId, options.previewPort, options.signal);

  if (verified === null || verified.verdict === "errored") {
    emit("job.completed", { jobId, outcome: "abandoned" });
    await sink.drain();
    getLogger().warn({ commitSha }, "verification learned nothing about the project");
    return null;
  }

  // Only once the checks pass: a red check is already a repair, and a review of work that does
  // not build would be paid for to say so a second time.
  const review =
    verified.verdict === "passed" && options.review !== null
      ? await reviewJob({
          ...options.review,
          sandbox: core.options.sandbox,
          sandboxId,
          commitSha,
          jobId,
          history: await scope.history.read(),
          signal: options.signal,
        })
      : null;
  // Before the check it produced, and whether or not there is one: the turn's payer was billed
  // for these tokens, and no `turn.completed` counts them.
  if (review !== null && review.usage !== null)
    emit("review.completed", { jobId, usage: review.usage });
  const reviewed = review?.verdict ?? null;

  emit("verification.completed", {
    jobId,
    checks: [...toVerifiedChecks(verified.checks), ...(reviewed === null ? [] : [reviewed.check])],
  });

  if (reviewed !== null && reviewed.failure !== null) {
    await sink.drain();
    getLogger().info({ commitSha }, "the review found problems; the job stays open");
    return reviewed.failure;
  }

  if (verified.verdict === "passed") {
    emit("job.checkpointed", { jobId, commitSha });
    emit("job.completed", { jobId, outcome: "verified" });
    await sink.drain();
    getLogger().info({ commitSha }, "turn checkpointed");
    return null;
  }

  const failed = verified.checks.find((check) => check.outcome === "failed");

  // A `failed` verdict *is* a check that said no, so this branch is unreachable — but a job
  // left open with nothing to repair is one that the next opening of the project would try to
  // continue forever, so the disagreement is closed rather than trusted not to happen.
  if (failed === undefined) {
    emit("job.completed", { jobId, outcome: "abandoned" });
    await sink.drain();
    getLogger().warn({ commitSha }, "verification failed without naming a failing check");
    return null;
  }

  await sink.drain();
  getLogger().info({ commitSha, check: failed.name }, "verification failed; the job stays open");
  return failureOf(failed);
}

/**
 * The checks, with a thrown error treated the same as a sandbox that would not answer.
 *
 * Nothing below is supposed to throw — `@nap/verify` returns its failures — but the turn is
 * already complete and committed by the time any of it runs, and turning a finished turn into
 * a failed one because a probe blew up would report the wrong thing to the person waiting.
 */
async function runChecks(
  core: RuntimeCore,
  sandboxId: string,
  previewPort: number | null,
  signal: AbortSignal | undefined,
): Promise<VerificationResult | null> {
  try {
    // Best effort: the verification operation that follows establishes whether the sandbox
    // is still usable.
    await core.options.sandbox.extendTimeout(
      sandboxId,
      Math.max(core.sandboxTtlMs, VERIFICATION_ROUND_LIMIT_MS),
    );
    return await verifyTurn({
      sandbox: core.options.sandbox,
      sandboxId,
      previewPort,
      previewTimeoutMs: core.previewTimeoutMs,
      signal,
    });
  } catch (error) {
    getLogger().warn({ err: error }, "the checks could not be run");
    return null;
  }
}
