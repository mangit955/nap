import {
  PlanIntentSchema,
  PlanSchema,
  ProposedPlanSchema,
  QuestionOptionSchema,
  SubagentOutcomeSchema,
  SubagentProfileSchema,
} from "./agent-plan.ts";
import { MediaAttachmentsSchema } from "./media.ts";
/**
 * The event contract.
 *
 * `events` is the most load-bearing table in Nap — chat transcript, agent audit log,
 * WebSocket replay source, and v2's memory substrate, all one table (docs/PLAN.md §5).
 * Every producer and consumer validates against this union, so the shape is defined
 * exactly once here.
 *
 * Two rules govern the shapes below, both of them about surviving Postgres `jsonb`:
 *
 *   - **No `Date`, no `undefined`.** Timestamps are ISO-8601 strings and absent values are
 *     `null`. An event must satisfy `parse(JSON.parse(JSON.stringify(e)))` deep-equals `e`,
 *     and neither a `Date` nor a dropped `undefined` key does.
 *   - **Payloads are strict.** An unknown key is a bug in the producer, not something to
 *     silently drop on the way into the log.
 *
 * `sessionId` and `turnId` are UUIDs, matching the `uuid` primary keys the database schema
 * uses. Validating the format here means a malformed id is caught at the boundary rather
 * than by Postgres several layers later.
 */

import { z } from "zod";
import { CheckOutcomeSchema } from "./check-outcome.ts";
import { CompactionResultSchema } from "./compaction.ts";
import { ComputerAnnotationSchema } from "./computer.ts";
import { DiffStatSchema } from "./git-protocol.ts";
import { NameSourceSchema } from "./session-title.ts";
import { TestRecordingStateSchema } from "./test-recording.ts";
import { TokenUsageSchema } from "./usage.ts";

/**
 * Every tool the agent has ever been able to call, and the only names `tool.call` accepts.
 *
 * Closed on purpose: a name outside this list is a tool that does not exist, and the log must
 * not record one. Only ever added to — a session written last year names the tools it had, and
 * removing one would make that session unreadable. Which of these a given turn is *offered* is
 * the agent's registry's decision, not this list's (ADR-0020); the computer is offered only to
 * image-capable models (ADR-0018). `skill` loads one of the project's own instruction packs
 * (ADR-0029).
 */
export const TOOL_NAMES = [
  "read_file",
  "write_file",
  "edit_file",
  "list_files",
  "search_files",
  "run_command",
  "computer",
  "apply_patch",
  "glob",
  "shell_output",
  "shell_input",
  "shell_kill",
  "todo_write",
  "ask_user",
  "run_subagent",
  "read_subagent",
  "propose_plan",
  "skill",
  "view_image",
] as const;

export const ToolNameSchema = z.enum(TOOL_NAMES);
export type ToolName = z.infer<typeof ToolNameSchema>;

/** Why a turn ended badly. One entry per failure mode the runtime can produce. */
export const TurnFailureReasonSchema = z.enum([
  "refusal",
  "budget_exceeded",
  "cancelled",
  "sandbox_unavailable",
  /**
   * The model could not be reached — throttled upstream, overloaded, or briefly down — and the
   * provider's retries were spent on it. Separate from `internal` because nothing here is
   * broken: the answer is to wait a moment and send the same message again, where `internal`
   * means this system did something wrong and the user can only try.
   */
  "model_unavailable",
  /**
   * The model provider refused the call on billing grounds: the key is over its spending limit or
   * the account is out of credit. Not `model_unavailable`, because waiting does not help and no
   * other model on the same key would answer either; not `internal`, because nothing here broke.
   * The answer is the key owner's: add credit or raise the limit.
   */
  "billing_refused",
  "internal",
]);
export type TurnFailureReason = z.infer<typeof TurnFailureReasonSchema>;

/** The limits a turn can run out of. See `turn.failed`'s `budget`. */
export const TurnBudgetKindSchema = z.enum(["steps", "tokens", "context"]);
export type TurnBudgetKind = z.infer<typeof TurnBudgetKindSchema>;

/**
 * How a job ended. Four ways, and the log says which rather than leaving it to be inferred.
 *
 * `unverified` is not a failure and not a success: a turn that answered a question changed no
 * files, so there was nothing to commit and nothing to check. Calling that `verified` would
 * claim the system had found something it never looked for.
 *
 * `abandoned` is the job ending because its turn did — cancelled, refused, or a sandbox that
 * went away. Distinct from `exhausted`, which is the loop running to the end of its rope with
 * checks still red; that one leaves committed code behind and a `HEAD` that has diverged from
 * the last checkpoint, and says so (docs/adr/0006).
 *
 * `superseded` is a job a dead worker left open, closed because a message opened a new job over
 * it before anybody pressed Resume. Its work is still in the workspace, unchecked; the next job's
 * checks run across the whole project and cover it. Not a failure, since nothing found it broken.
 */
export const JobOutcomeSchema = z.enum([
  "verified",
  "unverified",
  "exhausted",
  "abandoned",
  "superseded",
]);
export type JobOutcome = z.infer<typeof JobOutcomeSchema>;

/**
 * Where a turn's prompt came from.
 *
 * A repair is a Turn like any other — same budgets, same cancellation, same ordering, same
 * commit-on-completion — and this is the one thing that distinguishes it (docs/adr/0006). It is
 * on `turn.started` rather than derived from position in the log, because deriving it would mean
 * counting verifications back from a turn and getting it wrong on every truncated window.
 */
export const PromptSourceSchema = z.enum(["user", "verification", "test"]);
export type PromptSource = z.infer<typeof PromptSourceSchema>;

/** One thing a review found: what is wrong, and the command that shows it with what it printed. */
export const ReviewFindingSchema = z.strictObject({
  summary: z.string(),
  /** The command the reviewer says shows it, exactly as it ran it. `null` for a note. */
  command: z.string().nullable(),
  /** What that command printed that shows it, quoted. `null` for a note. */
  observed: z.string().nullable(),
});

/**
 * One check as verification found it.
 *
 * `output` is what a failed check said, already budgeted by whoever ran it — this is a
 * transcript entry, not the place a cap is decided. `null` on a check that passed, was never
 * asked, or failed silently: a passing build's output is noise in a log somebody reads to find
 * out why something broke. The one exception is a passed `review`, whose output is the notes it
 * left without blocking (docs/adr/0036), which the draft pull request then shows.
 */
export const VerifiedCheckSchema = z.strictObject({
  /** The check's name as the project knows it — `typecheck`, `lint`, `build`, `test`, `preview`. */
  name: z.string().min(1),
  outcome: CheckOutcomeSchema,
  output: z.string().nullable(),
  /**
   * A `review`'s findings, the same ones `output` renders, kept apart so a reader can leave out
   * what a command printed: the draft pull request on a public repository does. Absent on every
   * other check, and on a review recorded before findings were kept, whose notes are only `output`.
   */
  findings: z.array(ReviewFindingSchema).optional(),
});
export type VerifiedCheck = z.infer<typeof VerifiedCheckSchema>;

/** Carried by every event. `seq` is assigned by `EventStore.append`, not by the emitter. */
const envelope = {
  sessionId: z.uuid(),
  turnId: z.uuid(),
  seq: z.int().nonnegative(),
  createdAt: z.iso.datetime(),
};

/** Builds one union member, so the envelope is written once rather than once per type. */
function event<const T extends string, S extends z.core.$ZodLooseShape>(type: T, payload: S) {
  return z.strictObject({
    ...envelope,
    type: z.literal(type),
    payload: z.strictObject(payload),
  });
}

const text = { text: z.string() };

const toolRef = {
  toolCallId: z.string().min(1),
  toolName: ToolNameSchema,
};

export const NapEventSchema = z.discriminatedUnion("type", [
  event("test.started", {
    jobId: z.uuid(),
    commitSha: z.string().min(1),
    objective: z.string().min(1),
  }),
  event("test.recording", { recording: TestRecordingStateSchema }),
  event("test.annotation", { annotation: ComputerAnnotationSchema, timeMs: z.int().nonnegative() }),
  event("test.completed", {
    jobId: z.uuid(),
    status: z.enum(["completed", "interrupted"]),
    counts: z.strictObject({
      passed: z.int().nonnegative(),
      failed: z.int().nonnegative(),
      untested: z.int().nonnegative(),
    }),
  }),
  event("compaction.started", { id: z.uuid(), trigger: z.enum(["manual", "automatic"]) }),
  event("compaction.completed", {
    id: z.uuid(),
    result: CompactionResultSchema,
    usage: TokenUsageSchema.nullable(),
    beforeTokens: z.int().nonnegative().nullable(),
    afterTokens: z.int().nonnegative().nullable(),
  }),
  event("compaction.failed", {
    id: z.uuid(),
    message: z.string(),
    cancelled: z.boolean(),
    usage: TokenUsageSchema.nullable(),
  }),
  event("context.usage", {
    inputTokens: z.int().nonnegative(),
    source: z.enum(["estimated", "reported"]),
    budgetTokens: z.int().positive(),
    windowTokens: z.int().positive().nullable(),
  }),
  event("user.message", {
    ...text,
    attachments: MediaAttachmentsSchema.optional(),
    // A repair can become durable before turn.started. Its lease owner and original job
    // must travel with the prompt, including when a resume request continues an older job.
    // Absent in legacy logs; absence does not establish ownership of a verification turn.
    repair: z.strictObject({ requestId: z.uuid(), jobId: z.uuid() }).optional(),
    /**
     * Whether this prompt asked for a plan, or approved one (ADR-0025). Absent in every log
     * written before plan mode existed, and on any ordinary prompt since — which is the fact.
     */
    plan: PlanIntentSchema.optional(),
    /**
     * The app test whose failures this prompt asks to fix, by its turn id: what **Fix it** sends.
     * Kept with the prompt so a retry of it repairs the same test. The job it opens takes its
     * goal from that test (`job.started`), never from these words.
     */
    fixesTest: z.uuid().optional(),
  }),
  /**
   * A message somebody sent while a turn was running, admitted to join it rather than wait behind
   * it (ADR-0028). Written by the API the moment admission commits, under the id of the request it
   * joined, so every tab can show it waiting. It is not yet something the agent has read: that is
   * `steer.applied`, wherever in the turn the agent reached a step boundary.
   *
   * `steerId` is the client's id for the message, and also the id of the turn it becomes if the
   * running one ends without reading it. Each of the three `steer.*` events carries the text, so
   * none depends on another having been written first: they come from different processes, and
   * the order they land in is not guaranteed.
   */
  event("steer.received", { steerId: z.uuid(), text: z.string().min(1) }),
  /**
   * The agent read a steer here: everything above it was written before the model saw it, and
   * everything below it after. This is the message's place in the conversation, for the transcript
   * and for every later rebuild of the context.
   */
  event("steer.applied", { steerId: z.uuid(), text: z.string().min(1) }),
  /**
   * A steer the agent never read, and that will not run. `stopped`: somebody stopped the turn first.
   * `interrupted`: the worker running it died, and nothing re-runs a person's words unwatched.
   * A steer the turn simply finished without reading has no event of its own: it becomes the next
   * turn, under its own id, and that turn's `user.message` is its record.
   */
  event("steer.dropped", {
    steerId: z.uuid(),
    text: z.string().min(1),
    reason: z.enum(["stopped", "interrupted"]),
  }),
  /** Summarized reasoning, not raw thinking — the model is run with `display: "summarized"`. */
  event("agent.thinking", text),
  event("agent.message", text),
  event("tool.call", { ...toolRef, input: z.record(z.string(), z.unknown()) }),
  /** A tool failure sets `ok: false` and reports through `output`; it never throws. */
  event("tool.result", { ...toolRef, ok: z.boolean(), output: z.string() }),
  /**
   * The agent's checklist for the work in hand, replaced whole each time it changes.
   *
   * The latest one in a turn is the plan; earlier ones are how it got there. Carried as its own
   * event rather than read back out of `todo_write`'s arguments so that the pane never has to
   * trust a `tool.call` input it did not validate.
   */
  event("plan.updated", { toolCallId: z.string().min(1), items: PlanSchema }),
  /**
   * The agent stopped to ask the person something, and the turn ends with it.
   *
   * The answer is not part of this event: it arrives as the next `user.message`, which is what
   * any answer to a question in a chat already is.
   */
  event("agent.question", {
    toolCallId: z.string().min(1),
    question: z.string().min(1),
    options: z.array(QuestionOptionSchema).min(2).max(4),
    multiSelect: z.boolean(),
  }),
  /**
   * A plan mode turn's proposal, for the person to approve before anything changes (ADR-0025).
   *
   * The turn ends on it. What became of it — approved, revised, set aside — is not recorded here
   * or anywhere else: it is whatever the next message said, folded by `plan-mode.ts`.
   */
  event("plan.proposed", { toolCallId: z.string().min(1), ...ProposedPlanSchema.shape }),
  /**
   * A delegated piece of work began inside this turn. Its own tool traffic is deliberately
   * not in the log: it would replay into the parent's conversation as tool calls the parent
   * never made, which the model API rejects. What it did comes back as its summary.
   */
  event("subagent.started", {
    toolCallId: z.string().min(1),
    subagentId: z.string().min(1),
    profile: SubagentProfileSchema,
    task: z.string().min(1),
  }),
  event("subagent.completed", {
    subagentId: z.string().min(1),
    outcome: SubagentOutcomeSchema,
    summary: z.string(),
    toolCalls: z.int().nonnegative(),
    usage: TokenUsageSchema,
  }),
  /**
   * The skills a turn found in the project, and the ones it passed over and why (ADR-0029).
   *
   * Written at the start of a turn only when it differs from the last one in the session, so a
   * session that never touches its skills records them once, and a skill that is added, edited
   * into something unreadable, or removed is visible where it happened. Nothing replays from it:
   * the agent is told the current skills on every turn regardless.
   */
  event("skills.discovered", {
    skills: z.array(
      z.strictObject({
        name: z.string().min(1),
        description: z.string().min(1),
        path: z.string().min(1),
      }),
    ),
    skipped: z.array(z.strictObject({ path: z.string().min(1), reason: z.string().min(1) })),
  }),
  /**
   * The agent loaded a skill's instructions, by the `skill` call that did it (ADR-0029). Its own
   * event, as `plan.updated` is, so the pane can say which skill without trusting the call's
   * arguments. `allowedTools` is the set the skill narrowed the rest of the turn to, already
   * intersected with what the turn had; `null` when it narrowed nothing.
   */
  event("skill.loaded", {
    toolCallId: z.string().min(1),
    name: z.string().min(1),
    path: z.string().min(1),
    allowedTools: z.array(ToolNameSchema).nullable(),
  }),
  event("computer.screenshot", {
    toolCallId: z.string().min(1),
    key: z.string().min(1),
    width: z.int().positive().max(1024),
    height: z.int().positive().max(768),
  }),
  event("computer.status", { toolCallId: z.string().min(1), state: z.enum(["starting", "ready"]) }),
  event("file.changed", {
    path: z.string().min(1),
    changeType: z.enum(["created", "modified", "deleted"]),
    /** Unified diff, produced by the write tools. */
    diff: z.string(),
  }),
  /**
   * A piece of a `run_command` stream. Ordering is carried by `seq`, not by this event. A piece
   * is not one write by the process: output is coalesced on its way to the log, so only the
   * concatenation of a call's pieces means anything.
   */
  event("command.output", {
    toolCallId: z.string().min(1),
    stream: z.enum(["stdout", "stderr"]),
    chunk: z.string(),
  }),
  event("preview.ready", { url: z.url(), port: z.int().positive() }),
  /**
   * The sandbox serving this project has been destroyed, so the address the last
   * `preview.ready` announced no longer answers.
   *
   * It exists because a client cannot work this out for itself. A preview is put away by a
   * sweep on a timer or by someone in another tab, and without a record of it in the log the
   * pane keeps an iframe pointed at a host that has stopped existing — which renders as the
   * provider's own "not found" page inside a frame that otherwise looks like a working app.
   * Nothing in the payload: which sandbox went away is not something a viewer can act on, and
   * the address it replaces is already in the log above this.
   */
  event("preview.stopped", {}),
  /**
   * A turn opened, and who prompted it.
   *
   * Defaulted rather than required, and this is the only defaulted field in the contract: every
   * `turn.started` written before repairs existed has an empty payload, and a required field
   * would make replaying those sessions throw. A turn recorded before there was a verifier to
   * prompt one was prompted by a user, so the default states a fact rather than guessing.
   */
  event("turn.started", { source: PromptSourceSchema.default("user") }),
  event("turn.completed", {
    /**
     * Present when the turn spent tokens it could not count: a native compaction that did not
     * report them, or a request abandoned before its usage arrived — a helper stopped mid-call.
     */
    usageIncomplete: z.literal(true).optional(),
    usage: TokenUsageSchema,
    durationMs: z.int().nonnegative(),
    /** `null` when the turn changed no files, so there was nothing to commit. */
    commitSha: z.string().min(1).nullable(),
    /**
     * Lines that commit added and removed, counted as it was made. Absent when nothing was
     * committed, when git's count could not be read, and on every turn written before it was
     * recorded — all three of which the sidebar shows as no count rather than as zero.
     */
    diff: DiffStatSchema.optional(),
    /**
     * Present when the turn ended waiting on the person rather than finished: a plan mode turn
     * that proposed a plan. Optional, because every turn written before it ended without one.
     */
    awaiting: z.literal("plan_approval").optional(),
  }),
  event("turn.failed", {
    reason: TurnFailureReasonSchema,
    message: z.string(),
    /**
     * Which limit a `budget_exceeded` hit: the turn's steps, its tokens, or a context that stayed
     * full after compaction. They call for different answers, and a benchmark report counts a
     * step cap against the harness but a full context against the agent. Optional, because a turn
     * written before it does not say, and no fact about those rows would choose for them.
     */
    budget: TurnBudgetKindSchema.optional(),
  }),
  /**
   * Something the system did that the user should know about, said in its own voice.
   *
   * Deliberately not an `agent.message`: every one of those is something the model actually
   * said, and a client renders it as such. The cases this exists for — a snapshot that could
   * not be restored, so the project came up empty — are the platform explaining itself, and
   * attributing them to the model would be a lie about who is talking.
   */
  event("system.notice", { level: z.enum(["info", "warning"]), text: z.string().min(1) }),
  /**
   * A model gave the project a name (docs/adr/0031). Written to the project's newest session, not
   * inside any turn, so every open workspace hears it and refetches the project; the name in the
   * payload is a record of what was written, and nothing applies it from here, because a replayed
   * event would overwrite a newer name somebody typed. `model` and `usage` are what the title
   * cost, recorded like a turn's.
   */
  event("project.renamed", {
    name: z.string().min(1),
    source: NameSourceSchema,
    model: z.string().min(1),
    usage: TokenUsageSchema,
  }),

  /**
   * A job opened. Every turn belongs to one, and these five events are the whole of what a
   * job is: there is no jobs table and no `.nap/state.json`, only the fold in `job-state.ts`.
   *
   * `objective` repeats the prompt that opened the job, which is already in the log as a
   * `user.message`. The duplication is deliberate: it makes "what was asked" answerable from
   * the job events alone, without a reader having to work out which message belongs to which
   * job by counting turn boundaries — and a repair turn's `user.message` is not the objective.
   *
   * `goal` is what an app test of this job is judged against, written only when that differs
   * from the objective: a job opened by **Fix it** has the repair instructions as its objective
   * and the failed test's goal here, copied by the runtime from that test's `test.started`. So
   * the goal is always words the person asked for, never a prompt an earlier repair generated.
   * Absent in every log written before it existed, where the objective is the goal.
   */
  event("job.started", {
    jobId: z.uuid(),
    objective: z.string().min(1),
    goal: z.string().min(1).optional(),
  }),
  /**
   * Verification is running against the commit a turn just produced. Carries nothing but the
   * job: what is being checked is whatever the project declares, discovered rather than
   * announced, and the answer arrives in `verification.completed`.
   *
   * It exists so that "checks are running right now" is a fact in the log rather than a gap
   * between two events, which is what a client would otherwise have to render as nothing.
   */
  event("verification.started", { jobId: z.uuid() }),
  /**
   * What verification found. `failed` is not a field: a verification failed exactly when one
   * of its checks did, and recording the verdict beside the evidence invites the two to
   * disagree. Short-circuiting means the checks after the first failure are `absent`.
   */
  event("verification.completed", { jobId: z.uuid(), checks: z.array(VerifiedCheckSchema) }),
  /**
   * What a review (ADR-0036) cost. It runs on the turn's model and credentials after that turn has
   * completed, so its tokens are in no `turn.completed`, and without this event they would be
   * billed to the person and appear nowhere in their session.
   *
   * Written whenever a review returned, before the `verification.completed` carrying its check,
   * and also when the review is then dropped because the workspace could not be put back: the
   * tokens were spent either way. A review that never ran (the branch could not be read) or whose
   * reviewer threw reported no usage, so it writes nothing.
   */
  event("review.completed", { jobId: z.uuid(), usage: TokenUsageSchema }),
  /**
   * A commit that verification agreed with — a *checkpoint*, as against the commit every
   * completed turn makes. `HEAD == last checkpoint` is what "is this project in a valid state"
   * means, which is why the sha is here and not merely implied by the passing checks above it.
   */
  event("job.checkpointed", { jobId: z.uuid(), commitSha: z.string().min(1) }),
  /**
   * The job closed. The fold can derive most outcomes on its own, and does when a process died
   * before writing this — but "open" is the one thing about a job that must never be guessed,
   * because it is what decides whether opening the project spends tokens continuing it.
   */
  event("job.completed", { jobId: z.uuid(), outcome: JobOutcomeSchema }),
]);

export type NapEvent = z.infer<typeof NapEventSchema>;

/** Every discriminator value — the exhaustiveness source for anything rendering a stream. */
export type NapEventType = NapEvent["type"];

/** Narrow `NapEvent` to a single member — `NapEventOf<"tool.call">`. */
export type NapEventOf<T extends NapEventType> = Extract<NapEvent, { type: T }>;
