/**
 * One turn, end to end: get a sandbox, build the context, run the agent, write down
 * everything that happened, commit the result, and ask the project whether it holds up.
 *
 * It owns the lifecycle and nothing inside it. No prompt text, no model parameters, no tool
 * implementations — those belong to the components it calls, and the ordering rules below
 * are the whole reason this layer exists.
 *
 * **Append, then publish — always.** Events reach the store before the bus, one at a time
 * and in the order they were emitted. A subscriber that received an event which was never
 * written would be shown history that does not exist, and it would then reconnect, replay
 * from the log, and find the event gone. The agent emits synchronously while persistence is
 * asynchronous, so the sink (`event-sink.ts`) serializes the two rather than letting them race.
 *
 * **A failed turn commits nothing.** The workspace stays at the last good commit, so a
 * refusal or a crash leaves a project someone can still open. This is structural rather
 * than a branch to remember: committing happens inside the `finalize` hook, and the agent
 * calls that hook on exactly one path — the one where the turn completed.
 *
 * **One turn at a time per session.** Two turns in the same chat would otherwise interleave
 * their events in the log and their edits in the workspace. Different sessions are
 * unaffected: the lock is per session, not per process.
 *
 * **A completed turn is the model's claim; verification arbitrates it.** A turn that changed
 * the workspace is committed exactly as before and then checked, and only a passing check
 * makes the commit a checkpoint. This sits *above* the invariant two paragraphs up rather than
 * changing it: a failed turn still commits nothing, and a turn that changed nothing is never
 * verified at all. See `arbitrate` in `job-loop.ts`, and `docs/adr/0006`.
 *
 * **A repair is a Turn**, and that is why the runtime grew a loop and nothing else. A red
 * verification prompts another turn on the same job, carrying the failure; that turn gets the
 * same budgets, the same cancellation, the same event ordering and the same commit-on-completion
 * as the one that opened the job, because it is the same kind of thing. Bounded at three, and
 * exhaustion reverts nothing — the code stays committed with `HEAD` diverged from the last
 * checkpoint, which is a state the user can usually close with one sentence.
 *
 * **Where each part lives.** This file holds the entry points and the options. A message's turn
 * is `message-turn.ts`, an app test `app-test-turn.ts`, a resume `resume-session.ts`. Each runs
 * its turns through `turn-attempt.ts` and touches the project through `project-steps.ts`; a
 * message and a resume run their job through `job-loop.ts`. `runtime-core.ts` has the state they
 * share.
 */

import { TEMPLATE_DEV_PORT } from "@nap/sandbox/template";
import { getLogger, withLogContext } from "@nap/shared/logging";
import type { AgentService } from "@nap/shared/ports/agent-service";
import type { ContextEngine } from "@nap/shared/ports/context-engine";
import type { EventBus } from "@nap/shared/ports/event-bus";
import type { EventStore } from "@nap/shared/ports/event-store";
import type { MemoryProvider } from "@nap/shared/ports/memory-provider";
import type { ObjectStore } from "@nap/shared/ports/object-store";
import type { RepositoryWorkspace } from "@nap/shared/ports/repository-workspace";
import type { Reviewer } from "@nap/shared/ports/reviewer";
import type {
  ContinueOptions,
  ResumeOutcome,
  Runtime,
  TurnOutcome,
  TurnRequest,
} from "@nap/shared/ports/runtime";
import type { SandboxCapacity } from "@nap/shared/ports/sandbox-capacity";
import type { SandboxManager } from "@nap/shared/ports/sandbox-manager";
import type { SandboxRecordings } from "@nap/shared/ports/sandbox-recordings";
import type { SessionStore } from "@nap/shared/ports/session-store";
import type { SnapshotStore } from "@nap/shared/ports/snapshot-store";
import { restoreDepsOf } from "./acquire-sandbox.ts";
import { runAppTest } from "./app-test-turn.ts";
import { runTurnLogged } from "./message-turn.ts";
import type { ProjectComputer } from "./project-computer.ts";
import { resumeLogged } from "./resume-session.ts";
import type { RuntimeCore } from "./runtime-core.ts";
import { SessionQueue } from "./session-queue.ts";
import type { ThumbnailLane } from "./thumbnail-lane.ts";

/**
 * How long a newly created sandbox's dev server has to answer before it goes unannounced. The
 * turn does not wait on it (see `startPreviewAnnouncement`), but the turn's ending does, so this
 * bounds how long a turn that finishes first can be held. The template serves in about two
 * seconds from cold.
 */
const PREVIEW_TIMEOUT_MS = 20_000;

/**
 * How long a sandbox found already running, whose preview the log never announced, has to answer.
 *
 * Short, because it is asked again on every call. Such a sandbox is one whose dev server missed its
 * creating call's wait — usually because it never answers at `/` at all (a 404 there, an API-only
 * server, a crash), and an imported repository makes that common. A full wait would then hold the
 * ending of every short turn, `/compact` and plan proposal for it, and the lease with it, so a
 * queued message would wait too. A server that has been up for a while answers the first probe in
 * well under a second; this is about one of the provider adapter's own probe windows. What it
 * gives up is a server still coming up — a create cancelled moments ago, still reinstalling — and
 * the next call asks again.
 */
const PREVIEW_RECHECK_MS = 5_000;

/**
 * How long a sandbox is kept alive after a turn touches it.
 *
 * Longer than the reaper's idle threshold on purpose: the reaper takes a snapshot before it
 * destroys anything, and the provider's own timer does not. Whichever fires first decides
 * whether an idle project is put away or simply lost, so this side has to be the slower one.
 */
const DEFAULT_SANDBOX_TTL_MS = 30 * 60 * 1000;

export type SingleAgentRuntimeOptions = {
  sessions: SessionStore;
  sandbox: SandboxManager;
  context: ContextEngine;
  agent: AgentService;
  computer?: {
    coordinator: ProjectComputer;
    objects: ObjectStore;
    recordings?: SandboxRecordings;
  };
  events: EventStore;
  bus: EventBus;
  memory: MemoryProvider;
  repository?: RepositoryWorkspace;
  /**
   * Where a project's bytes and its snapshot rows live. Supply both to make a project
   * survive its sandbox; supply neither and a session without a live sandbox starts from
   * the bare template, which is all this could do before snapshots existed.
   */
  objects?: ObjectStore;
  snapshots?: SnapshotStore;
  /**
   * Where to ask for the picture of the project the dashboard puts on its card.
   *
   * Optional and independent of the pair above: a deployment with no browser to drive still
   * runs turns and still keeps the work — it just shows a colour where a screenshot would be.
   */
  thumbnails?: ThumbnailLane;
  /**
   * The ceiling on how many sandboxes exist at once, claimed at the moment one is created.
   *
   * **This is the authoritative one**, and the route's quota check is an advisory refusal in
   * front of it: a turn may wait before it runs, so capacity claimed at admission would be held
   * for work that has not started. Absent means uncapped — the harness, which creates one sandbox
   * at a time and pays for it either way. Every deployment supplies one, and
   * `compose.test.ts` is what says so.
   */
  capacity?: SandboxCapacity;
  /**
   * Whether a completed turn's claim is arbitrated, or simply believed. Defaults to arbitrating.
   *
   * **This exists for measurement, not for a deployment.** A benchmark measures what the loop is
   * worth by running the same tasks with it and without it, and an arm that could only be built
   * by checking out an older Nap would differ from the other arm in every commit between them
   * rather than in the one thing being measured (docs/adr/0004). The retired NapBench was its
   * caller; nothing sets `trust` today. `trust` *is* v1's behaviour: the turn commits, and the job
   * closes `unverified`, which is the same word a turn that changed nothing already closes with —
   * no claim about the code was arbitrated, and it must not read as a pass.
   *
   * Two words rather than a boolean, so that neither value can be arrived at by a stray `false`
   * and so that reading a composition tells you which one it asked for.
   */
  verification?: "arbitrate" | "trust";
  /**
   * Checks an imported repository's job after its checks pass and before it is published
   * (ADR-0036). Absent, a job is arbitrated by its checks alone, as before.
   */
  reviewer?: Reviewer;
  /** Injected so a test can assert on whole events rather than on everything but the clock. */
  now?: () => string;
  /**
   * Injected for the same reason: a turn id a test can predict.
   *
   * **Repairs only, and that is now literally true.** Both entry points take their turn id from
   * the caller — `TurnRequest.turnId` and `ContinueOptions.turnId` — so the only Turns this
   * runtime still names are the ones nobody asked for by name: a repair the verifier prompted.
   */
  newTurnId?: () => string;
  /** The port the project's dev server listens on. Defaults to the template's. */
  previewPort?: number;
  /** How long a sandbox this call created has to start serving before it goes unannounced. */
  previewTimeoutMs?: number;
  /** How long one found running, but never announced, gets instead. See `PREVIEW_RECHECK_MS`. */
  previewRecheckMs?: number;
  /**
   * How long a resumed sandbox is kept alive for, in milliseconds.
   *
   * Must stay comfortably longer than whatever idle threshold the reaper uses, or the
   * provider's own timer wins the race and the project is destroyed without a snapshot.
   */
  sandboxTtlMs?: number;
};

export class SingleAgentRuntime implements Runtime {
  readonly #core: RuntimeCore;
  /** One turn at a time per session; see `session-queue.ts`. */
  readonly #queue = new SessionQueue();

  constructor(options: SingleAgentRuntimeOptions) {
    this.#core = {
      options,
      restore: restoreDepsOf(options),
      now: options.now ?? (() => new Date().toISOString()),
      newTurnId: options.newTurnId ?? (() => crypto.randomUUID()),
      previewPort: options.previewPort ?? TEMPLATE_DEV_PORT,
      previewTimeoutMs: options.previewTimeoutMs ?? PREVIEW_TIMEOUT_MS,
      previewRecheckMs: options.previewRecheckMs ?? PREVIEW_RECHECK_MS,
      sandboxTtlMs: options.sandboxTtlMs ?? DEFAULT_SANDBOX_TTL_MS,
    };
  }

  runTurn(request: TurnRequest): Promise<TurnOutcome> {
    return this.#queue.run(request.sessionId, () => this.#runTurn(request));
  }

  /**
   * Starting a project back up — and continuing the job a restart left open in it.
   *
   * On the same queue as a turn, which is what makes it safe to offer at all: both paths
   * create a sandbox when the project has none, and a page that resumes on arrival while its
   * user types a message asks for both at once. Serialized, the second one finds the first
   * one's sandbox; run in parallel, they would each start one and the project would end up
   * with two, one of which nobody can find and nobody stops paying for.
   *
   * **This is the only thing that continues a job, and that is the design.** A process restart
   * leaves a job open rather than failing it, and nothing sweeps for those: an autonomous loop
   * that spends tokens with nobody watching is a bill, and a crash loop plus auto-continue is a
   * large one. Somebody opening the project is the signal that a person is there.
   */
  resumeSession(sessionId: string, options: ContinueOptions): Promise<ResumeOutcome> {
    return this.#queue.run(sessionId, () => this.#resume(sessionId, options));
  }

  /**
   * Opens the turn's log context before anything else happens in it.
   *
   * Everything below here — the sandbox manager, the context engine, the agent's loop — takes
   * no logger and cannot be given one without changing its interface, so the ids travel
   * ambiently instead. The context is opened around the whole turn rather than around each
   * step, because a turn is one long async chain and `AsyncLocalStorage` follows it across
   * every `await`, including the ones that outlive the request that started it.
   */
  async #runTurn(request: TurnRequest): Promise<TurnOutcome> {
    const { turnId } = request;
    return await withLogContext(getLogger(), { sessionId: request.sessionId, turnId }, () =>
      request.kind === "test"
        ? runAppTest(this.#core, request)
        : runTurnLogged(this.#core, request, turnId),
    );
  }

  /** The same log context a turn gets, around a lifecycle operation that has no turn id. */
  async #resume(sessionId: string, options: ContinueOptions): Promise<ResumeOutcome> {
    const { turnId } = options;
    return await withLogContext(getLogger(), { sessionId, turnId }, () =>
      resumeLogged(this.#core, sessionId, turnId, options),
    );
  }
}
