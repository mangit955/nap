import { NapReviewer } from "@nap/agent/reviewer";
import { completedTurn, ScriptedAgent } from "@nap/agent/testing/scripted-agent";
import { ScriptedLLMProvider } from "@nap/agent/testing/scripted-llm-provider";
import { NoopMemoryProvider } from "@nap/context/noop-memory-provider";
import { REVIEW_PROMPTS } from "@nap/context/review-prompt";
import { StubContextEngine } from "@nap/context/testing/stub-context-engine";
import { expectEventSequence } from "@nap/db/testing/event-assertions";
import { InMemoryEventBus } from "@nap/db/testing/in-memory-event-bus";
import { InMemoryEventStore } from "@nap/db/testing/in-memory-event-store";
import { InMemorySessionStore } from "@nap/db/testing/in-memory-session-store";
import { InMemorySnapshotStore } from "@nap/db/testing/in-memory-snapshot-store";
import { TEMPLATE_DEV_PORT } from "@nap/sandbox/template";
import { InMemorySandboxManager } from "@nap/sandbox/testing/in-memory-sandbox-manager";
import { FAKE_COMMIT_SHA, scriptGit } from "@nap/sandbox/testing/script-git";
import type { NapEvent } from "@nap/shared/events";
import { foldJobs, MAX_REPAIR_ATTEMPTS } from "@nap/shared/job-state";
import type { RepositorySource, RepositoryWorkspace } from "@nap/shared/ports/repository-workspace";
import {
  MAX_REVIEW_ROUNDS,
  REVIEW_MAX_STEPS,
  REVIEW_REPAIRS_LEFT,
  type Reviewer,
  type ReviewResult,
} from "@nap/shared/ports/reviewer";
import { sessionUsage } from "@nap/shared/session-usage";
import { addUsage, type TokenUsage } from "@nap/shared/usage";
import { InMemoryObjectStore } from "@nap/storage/testing/in-memory-object-store";
import { describe, expect, it, vi } from "vitest";
import { REVIEW_ATTEMPTS_PER_CLAIM } from "./review-round.ts";
import { SingleAgentRuntime } from "./single-agent-runtime.ts";

const sessionId = "2a3f8a24-6c1b-4e0e-9b6f-3a5c0a1d9e77";
const projectId = "4d5e6f70-1a2b-4c3d-8e9f-0a1b2c3d4e5f";
const source: RepositorySource = {
  setupCommand: null,
  devCommand: null,
  previewPort: null,
  initialBundle: async () => ({ ok: true, value: Buffer.from("bundle") }),
};

// Different numbers, so a test that reads a review's usage can tell which review wrote it.
const PASS: ReviewResult = {
  status: "completed",
  blocking: [],
  notes: [{ summary: "naming could be clearer", command: null, observed: null }],
  failure: null,
  steps: 2,
  usage: { inputTokens: 10, outputTokens: 1 },
};
const BLOCK: ReviewResult = {
  status: "completed",
  blocking: [{ summary: "parse returns 2", command: "pytest -q", observed: "expected 3, got 2" }],
  notes: [],
  failure: null,
  steps: 3,
  usage: { inputTokens: 700, outputTokens: 40, cacheReadTokens: 500 },
};

const UNFINISHED: ReviewResult = {
  status: "failed",
  blocking: [],
  notes: [],
  failure: "provider returned 502",
  steps: 1,
  usage: { inputTokens: 40, outputTokens: 0 },
};

/** The turns' own totals, which a review's spend is added to. */
function turnsUsage(events: readonly NapEvent[]): TokenUsage {
  return events.reduce<TokenUsage>(
    (total, event) =>
      event.type === "turn.completed" ? addUsage(total, event.payload.usage) : total,
    { inputTokens: 0, outputTokens: 0 },
  );
}

async function fixture(options: {
  results: ReviewResult[];
  repository?: boolean;
  reviewer?: Reviewer;
}) {
  const sandbox = scriptGit(
    new InMemorySandboxManager({
      seed: { "/home/user/app/package.json": '{"scripts":{"typecheck":"tsc --noEmit"}}' },
    }),
  );
  const created = await sandbox.create(projectId);
  if (!created.ok) throw new Error(created.error.message);
  sandbox.script(/bun run typecheck/, { exitCode: 0 });
  const sessions = new InMemorySessionStore([
    { sessionId, projectId, sandboxId: created.value.id },
  ]);
  const events = new InMemoryEventStore();
  const finishJob = vi.fn<RepositoryWorkspace["finishJob"]>(async () => ({
    ok: true,
    value: undefined,
  }));
  const repository: RepositoryWorkspace = {
    source: async () => ({ ok: true, value: source }),
    prepareJob: async () => ({ ok: true, value: undefined }),
    finishJob,
  };
  const queue = [...options.results];
  const review = vi.fn<Reviewer["review"]>(async () => queue.shift() ?? PASS);
  const agent = new ScriptedAgent(() => completedTurn(FAKE_COMMIT_SHA), true);
  const context = new StubContextEngine();
  const runtime = new SingleAgentRuntime({
    sessions,
    sandbox,
    events,
    objects: new InMemoryObjectStore(),
    snapshots: new InMemorySnapshotStore(),
    ...(options.repository === false ? {} : { repository }),
    agent,
    context,
    reviewer: options.reviewer ?? { review },
    bus: new InMemoryEventBus(),
    memory: new NoopMemoryProvider(),
  });
  const run = (signal?: AbortSignal) =>
    runtime.runTurn({
      ...(signal === undefined ? {} : { signal }),
      sessionId,
      turnId: crypto.randomUUID(),
      message: "Make parse return 3",
      model: "openai/gpt-6-luna",
      credentials: { platform: "openrouter", apiKey: "person's key" },
    });
  return { sandbox, sandboxId: created.value.id, events, finishJob, review, agent, context, run };
}

describe("the review in an imported repository's job", () => {
  it("runs after the checks pass, on the turn's model and account, and records its notes", async () => {
    const f = await fixture({ results: [PASS] });
    expect(await f.run()).toMatchObject({ ok: true });

    expect(f.review).toHaveBeenCalledOnce();
    expect(f.review.mock.calls[0]?.[0]).toMatchObject({
      objective: "Make parse return 3",
      model: "openai/gpt-6-luna",
      credentials: { platform: "openrouter", apiKey: "person's key" },
    });
    const events = await f.events.readFrom(sessionId, 0);
    const verification = events.find((event) => event.type === "verification.completed");
    expect(verification?.payload.checks.at(-1)).toEqual({
      name: "review",
      outcome: "passed",
      output: "- naming could be clearer",
      findings: [{ summary: "naming could be clearer", command: null, observed: null }],
    });
    expect(foldJobs(events).jobs.at(-1)?.phase).toBe("verified");
    expect(f.finishJob).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ outcome: "verified" }),
    );
  });

  it("sends the agent back with what it proved, then publishes once a review passes", async () => {
    const f = await fixture({ results: [BLOCK, PASS] });
    expect(await f.run()).toMatchObject({ ok: true });

    expect(f.agent.calls).toBe(2);
    expect(f.review).toHaveBeenCalledTimes(2);
    const repair = f.context.requests[1];
    expect(repair?.userMessage).toContain("A reviewer checked your work");
    expect(repair?.userMessage).toContain("expected 3, got 2");
    expect(repair?.job?.attempts.map((attempt) => attempt.check)).toEqual(["review"]);
    const events = await f.events.readFrom(sessionId, 0);
    const outcomes = events
      .filter((event) => event.type === "verification.completed")
      .map((event) => event.payload.checks.find((check) => check.name === "review")?.outcome);
    expect(outcomes).toEqual(["failed", "passed"]);
    expect(f.finishJob).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ outcome: "verified" }),
    );
  });

  it(`runs at most ${MAX_REVIEW_ROUNDS} reviews, then lets the checks alone decide`, async () => {
    const f = await fixture({ results: [BLOCK, BLOCK, BLOCK, BLOCK] });
    expect(await f.run()).toMatchObject({ ok: true });

    expect(f.review).toHaveBeenCalledTimes(MAX_REVIEW_ROUNDS);
    expect(f.agent.calls).toBe(MAX_REVIEW_ROUNDS + 1);
    expect(MAX_REVIEW_ROUNDS).toBeLessThan(MAX_REPAIR_ATTEMPTS);
    const events = await f.events.readFrom(sessionId, 0);
    expect(foldJobs(events).jobs.at(-1)?.phase).toBe("verified");
  });

  it("is not run when the checks fail: the failed check is the repair", async () => {
    const f = await fixture({ results: [] });
    let failures = 1;
    f.sandbox.script(/bun run typecheck/, () =>
      failures-- > 0 ? { exitCode: 1, stderr: "TS2322" } : { exitCode: 0 },
    );
    expect(await f.run()).toMatchObject({ ok: true });
    expect(f.agent.calls).toBe(2);
    expect(f.review).toHaveBeenCalledOnce();
  });

  it("is not run with fewer repairs left than its own and one more for a check it breaks", async () => {
    const f = await fixture({ results: [BLOCK] });
    let failures = MAX_REPAIR_ATTEMPTS - REVIEW_REPAIRS_LEFT + 1;
    f.sandbox.script(/bun run typecheck/, () =>
      failures-- > 0 ? { exitCode: 1, stderr: "TS2322" } : { exitCode: 0 },
    );
    expect(await f.run()).toMatchObject({ ok: true });
    expect(f.review).not.toHaveBeenCalled();
    expect(f.finishJob).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ outcome: "verified" }),
    );
  });

  it("blocks nothing when it throws", async () => {
    const f = await fixture({ results: [] });
    f.review.mockRejectedValue(new Error("provider down"));
    expect(await f.run()).toMatchObject({ ok: true });
    expect(f.agent.calls).toBe(1);
    const events = await f.events.readFrom(sessionId, 0);
    const verification = events.find((event) => event.type === "verification.completed");
    expect(verification?.payload.checks.some((check) => check.name === "review")).toBe(false);
    // It reported nothing it spent, so there is nothing to record, not a review of zero tokens.
    expect(events.some((event) => event.type === "review.completed")).toBe(false);
    expect(foldJobs(events).jobs.at(-1)?.phase).toBe("verified");
  });

  it("puts back anything a reviewer's command left in the workspace", async () => {
    const f = await fixture({ results: [PASS] });
    let reviewing = false;
    f.review.mockImplementation(async () => {
      reviewing = true;
      return PASS;
    });
    f.sandbox.script(/git rev-parse HEAD && git --no-optional-locks status/, () => ({
      exitCode: 0,
      stdout: reviewing ? `${FAKE_COMMIT_SHA}\n?? .pytest_cache/\n` : `${FAKE_COMMIT_SHA}\n`,
    }));
    f.sandbox.script(/git reset --quiet --hard/, { exitCode: 0 });
    expect(await f.run()).toMatchObject({ ok: true });
    expect(f.sandbox.commands(f.sandboxId)).toContain(
      `cd /home/user/app && git checkout --quiet --force 'main' && git reset --quiet --hard '${FAKE_COMMIT_SHA}' && git clean -fdq`,
    );
  });

  it("spends nothing on a review when the branch cannot be read, since nothing could be put back", async () => {
    const f = await fixture({ results: [BLOCK] });
    f.sandbox.script(/git symbolic-ref --quiet HEAD/, { exitCode: 128, stderr: "not a git repo" });
    expect(await f.run()).toMatchObject({ ok: true });
    expect(f.review).not.toHaveBeenCalled();
    expect(f.agent.calls).toBe(1);
    const events = await f.events.readFrom(sessionId, 0);
    expect(events.some((event) => event.type === "review.completed")).toBe(false);
  });

  it("puts back what a review's commands wrote even when the review then throws", async () => {
    const f = await fixture({ results: [] });
    let reviewing = false;
    f.review.mockImplementation(async () => {
      reviewing = true;
      throw new Error("provider down");
    });
    f.sandbox.script(/git rev-parse HEAD && git --no-optional-locks status/, () => ({
      exitCode: 0,
      stdout: reviewing ? `${FAKE_COMMIT_SHA}\n?? stray.txt\n` : `${FAKE_COMMIT_SHA}\n`,
    }));
    f.sandbox.script(/git reset --quiet --hard/, { exitCode: 0 });
    expect(await f.run()).toMatchObject({ ok: true });
    expect(
      f.sandbox
        .commands(f.sandboxId)
        .some((command) => command.includes("git reset --quiet --hard")),
    ).toBe(true);
    expect(f.agent.calls).toBe(1);
  });

  it("puts the job back on its branch when a reviewer's command switched branches", async () => {
    // A checkout at the same commit leaves the commit and the tree as they were, so the branch is
    // compared on its own.
    const f = await fixture({ results: [] });
    let reviewing = false;
    f.review.mockImplementation(async () => {
      reviewing = true;
      return PASS;
    });
    f.sandbox.script(/git symbolic-ref --quiet HEAD/, () => ({
      exitCode: 0,
      stdout: reviewing ? "refs/heads/elsewhere\n" : "refs/heads/nap/job\n",
    }));
    f.sandbox.script(/git reset --quiet --hard/, { exitCode: 0 });
    expect(await f.run()).toMatchObject({ ok: true });
    expect(
      f.sandbox
        .commands(f.sandboxId)
        .some((command) => command.includes("git checkout --quiet --force 'nap/job' && git reset")),
    ).toBe(true);
  });

  it("records what each review spent, so the session's total counts it beside the turns", async () => {
    const f = await fixture({ results: [BLOCK, PASS] });
    expect(await f.run()).toMatchObject({ ok: true });
    const events = await f.events.readFrom(sessionId, 0);
    const jobId = events.find((event) => event.type === "job.started")?.payload.jobId;

    // Written before the check it produced, so a crash between the two loses no spend that a
    // replay would then show as a review.
    expectEventSequence(events, [
      "user.message",
      "job.started",
      "turn.started",
      "turn.completed",
      "verification.started",
      "review.completed",
      "verification.completed",
      "user.message",
      "turn.started",
      "turn.completed",
      "verification.started",
      "review.completed",
      "verification.completed",
      "job.checkpointed",
      "job.completed",
    ]);
    expect(
      events.flatMap((event) => (event.type === "review.completed" ? [event.payload] : [])),
    ).toEqual([
      { jobId, usage: BLOCK.usage },
      { jobId, usage: PASS.usage },
    ]);
    expect(sessionUsage(events)).toEqual(
      addUsage(turnsUsage(events), addUsage(BLOCK.usage, PASS.usage)),
    );
  });

  it("records a review's spend even when what its commands left could not be put back", async () => {
    // The review is dropped, so nothing it found counts; the tokens it cost were still billed.
    const f = await fixture({ results: [BLOCK] });
    let reviewing = false;
    f.review.mockImplementation(async () => {
      reviewing = true;
      return BLOCK;
    });
    f.sandbox.script(/git rev-parse HEAD && git --no-optional-locks status/, () => ({
      exitCode: 0,
      stdout: reviewing ? `${FAKE_COMMIT_SHA}\n?? stray.txt\n` : `${FAKE_COMMIT_SHA}\n`,
    }));
    f.sandbox.script(/git reset --quiet --hard/, { exitCode: 1, stderr: "locked" });
    expect(await f.run()).toMatchObject({ ok: true });
    const events = await f.events.readFrom(sessionId, 0);
    expect(
      events.flatMap((event) => (event.type === "review.completed" ? [event.payload.usage] : [])),
    ).toEqual([BLOCK.usage]);
    expect(sessionUsage(events)).toEqual(addUsage(turnsUsage(events), BLOCK.usage));
    expect(f.agent.calls).toBe(1);
  });

  it("records a review's spend even when putting the workspace back throws", async () => {
    const f = await fixture({ results: [BLOCK] });
    let reviewing = false;
    f.review.mockImplementation(async () => {
      reviewing = true;
      return BLOCK;
    });
    f.sandbox.script(/git rev-parse HEAD && git --no-optional-locks status/, () => {
      if (reviewing) throw new Error("sandbox went away");
      return { exitCode: 0, stdout: `${FAKE_COMMIT_SHA}\n` };
    });
    expect(await f.run()).toMatchObject({ ok: true });
    const events = await f.events.readFrom(sessionId, 0);
    expect(
      events.flatMap((event) => (event.type === "review.completed" ? [event.payload.usage] : [])),
    ).toEqual([BLOCK.usage]);
    expect(f.agent.calls).toBe(1);
  });

  it("records no review spend for a job that had no review, and the total is its turns alone", async () => {
    const f = await fixture({ results: [BLOCK], repository: false });
    f.sandbox.listen(f.sandboxId, TEMPLATE_DEV_PORT);
    expect(await f.run()).toMatchObject({ ok: true });
    const events = await f.events.readFrom(sessionId, 0);
    expect(events.some((event) => event.type === "review.completed")).toBe(false);
    expect(turnsUsage(events).inputTokens).toBeGreaterThan(0);
    expect(sessionUsage(events)).toEqual(turnsUsage(events));
  });

  it("is not run for a Nap project, which publishes no pull request", async () => {
    const f = await fixture({ results: [BLOCK], repository: false });
    f.sandbox.listen(f.sandboxId, TEMPLATE_DEV_PORT);
    expect(await f.run()).toMatchObject({ ok: true });
    expect(f.review).not.toHaveBeenCalled();
    expect(f.agent.calls).toBe(1);
    // Arbitrated, so the review was skipped rather than never reached.
    const events = await f.events.readFrom(sessionId, 0);
    expect(foldJobs(events).jobs.at(-1)?.phase).toBe("verified");
  });

  it("with the real reviewer, bills the turn's account and sends the job back on real output", async () => {
    const provider = new ScriptedLLMProvider([
      [
        { toolCalls: [{ id: "t", name: "run_command", input: { command: "pytest -q" } }] },
        {
          text: JSON.stringify({
            problems: [
              { summary: "parse returns 2", command: "pytest -q", observed: "expected 3, got 2" },
            ],
          }),
        },
      ],
      [{ text: JSON.stringify({ problems: [], notes: [] }) }],
    ]);
    const reviewer = new NapReviewer({ provider, prompts: REVIEW_PROMPTS });
    const f = await fixture({ results: [], reviewer });
    f.sandbox.script(/pytest -q/, {
      exitCode: 1,
      stdout: "FAILED test_parse - expected 3, got 2\n",
    });

    expect(await f.run()).toMatchObject({ ok: true });

    expect(provider.turnOptions[0]).toEqual({
      model: "openai/gpt-6-luna",
      credentials: { platform: "openrouter", apiKey: "person's key" },
    });
    expect(provider.requests[0]?.messages[0]?.content).toContain("Make parse return 3");
    expect(f.sandbox.commands(f.sandboxId).some((command) => command.includes("pytest -q"))).toBe(
      true,
    );
    expect(f.agent.calls).toBe(2);
    expect(f.context.requests[1]?.userMessage).toContain("expected 3, got 2");
    expect(f.finishJob).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ outcome: "verified" }),
    );
  });

  it("tries a review that did not finish once more, on the same commit, as one review", async () => {
    const f = await fixture({ results: [UNFINISHED, BLOCK, PASS] });
    expect(await f.run()).toMatchObject({ ok: true });

    // The retry decided the first claim and sent the agent back; the repair's review passed.
    expect(f.review).toHaveBeenCalledTimes(3);
    expect(f.agent.calls).toBe(2);
    expect(f.context.requests[1]?.userMessage).toContain("expected 3, got 2");
    expect(f.context.requests[1]?.job?.attempts.map((attempt) => attempt.check)).toEqual([
      "review",
    ]);
    const events = await f.events.readFrom(sessionId, 0);
    const jobId = events.find((event) => event.type === "job.started")?.payload.jobId;
    const outcomes = events
      .filter((event) => event.type === "verification.completed")
      .map((event) => event.payload.checks.find((check) => check.name === "review")?.outcome);
    expect(outcomes).toEqual(["failed", "passed"]);
    // One record per review, holding what both of its attempts were billed.
    expect(
      events.flatMap((event) => (event.type === "review.completed" ? [event.payload] : [])),
    ).toEqual([
      { jobId, usage: addUsage(UNFINISHED.usage, BLOCK.usage) },
      { jobId, usage: PASS.usage },
    ]);
    expect(f.finishJob).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ outcome: "verified" }),
    );
  });

  it("does not count a retry as a round: each of the job's reviews gets its own", async () => {
    const f = await fixture({ results: [UNFINISHED, BLOCK, UNFINISHED, BLOCK] });
    expect(await f.run()).toMatchObject({ ok: true });

    expect(f.review).toHaveBeenCalledTimes(MAX_REVIEW_ROUNDS * REVIEW_ATTEMPTS_PER_CLAIM);
    expect(f.agent.calls).toBe(MAX_REVIEW_ROUNDS + 1);
    const events = await f.events.readFrom(sessionId, 0);
    expect(events.filter((event) => event.type === "review.completed")).toHaveLength(
      MAX_REVIEW_ROUNDS,
    );
  });

  it("tries a review that threw once more", async () => {
    const f = await fixture({ results: [] });
    f.review.mockRejectedValueOnce(new Error("provider down")).mockResolvedValueOnce(BLOCK);
    expect(await f.run()).toMatchObject({ ok: true });
    expect(f.agent.calls).toBe(2);
    expect(f.context.requests[1]?.userMessage).toContain("expected 3, got 2");
  });

  it(`blocks nothing after ${REVIEW_ATTEMPTS_PER_CLAIM} attempts that did not finish, and says so`, async () => {
    const f = await fixture({ results: [UNFINISHED, UNFINISHED] });
    expect(await f.run()).toMatchObject({ ok: true });

    expect(f.review).toHaveBeenCalledTimes(REVIEW_ATTEMPTS_PER_CLAIM);
    expect(f.agent.calls).toBe(1);
    const events = await f.events.readFrom(sessionId, 0);
    const verification = events.find((event) => event.type === "verification.completed");
    expect(verification?.payload.checks.at(-1)).toMatchObject({
      name: "review",
      outcome: "passed",
      findings: [
        { summary: "The review did not finish cleanly:", observed: "provider returned 502" },
      ],
    });
    expect(
      events.flatMap((event) => (event.type === "review.completed" ? [event.payload.usage] : [])),
    ).toEqual([addUsage(UNFINISHED.usage, UNFINISHED.usage)]);
    expect(foldJobs(events).jobs.at(-1)?.phase).toBe("verified");
  });

  it("puts back what the first attempt's commands wrote before the second attempt starts", async () => {
    const f = await fixture({ results: [] });
    let dirty = false;
    const resetsBeforeAttempt: number[] = [];
    const resets = () =>
      f.sandbox
        .commands(f.sandboxId)
        .filter((command) => command.includes("git reset --quiet --hard")).length;
    f.review.mockImplementation(async () => {
      resetsBeforeAttempt.push(resets());
      dirty = true;
      return resetsBeforeAttempt.length === 1 ? UNFINISHED : PASS;
    });
    f.sandbox.script(/git rev-parse HEAD && git --no-optional-locks status/, () => ({
      exitCode: 0,
      stdout: dirty ? `${FAKE_COMMIT_SHA}\n?? stray.txt\n` : `${FAKE_COMMIT_SHA}\n`,
    }));
    f.sandbox.script(/git reset --quiet --hard/, () => {
      dirty = false;
      return { exitCode: 0 };
    });
    expect(await f.run()).toMatchObject({ ok: true });
    expect(resetsBeforeAttempt).toEqual([0, 1]);
    expect(resets()).toBe(2);
  });

  it("keeps the first attempt's failure when the second throws, so the check still says why", async () => {
    const f = await fixture({ results: [] });
    f.review.mockResolvedValueOnce(UNFINISHED).mockRejectedValueOnce(new Error("provider down"));
    expect(await f.run()).toMatchObject({ ok: true });
    expect(f.review).toHaveBeenCalledTimes(2);
    const events = await f.events.readFrom(sessionId, 0);
    const verification = events.find((event) => event.type === "verification.completed");
    expect(verification?.payload.checks.at(-1)).toMatchObject({
      name: "review",
      outcome: "passed",
      findings: [{ observed: "provider returned 502" }],
    });
  });

  it("does not try again once the turn is cancelled", async () => {
    const f = await fixture({ results: [] });
    const cancel = new AbortController();
    f.review.mockImplementation(async () => {
      cancel.abort();
      return UNFINISHED;
    });
    await f.run(cancel.signal);
    expect(f.review).toHaveBeenCalledOnce();
  });

  it("does not try again when the workspace could not be put back after a failed attempt", async () => {
    const f = await fixture({ results: [] });
    let reviewing = false;
    f.review.mockImplementation(async () => {
      reviewing = true;
      return UNFINISHED;
    });
    f.sandbox.script(/git rev-parse HEAD && git --no-optional-locks status/, () => ({
      exitCode: 0,
      stdout: reviewing ? `${FAKE_COMMIT_SHA}\n?? stray.txt\n` : `${FAKE_COMMIT_SHA}\n`,
    }));
    f.sandbox.script(/git reset --quiet --hard/, { exitCode: 1, stderr: "locked" });
    expect(await f.run()).toMatchObject({ ok: true });
    expect(f.review).toHaveBeenCalledOnce();
    const events = await f.events.readFrom(sessionId, 0);
    expect(
      events.flatMap((event) => (event.type === "review.completed" ? [event.payload.usage] : [])),
    ).toEqual([UNFINISHED.usage]);
  });

  it("with the real reviewer, reaches a verdict when the model keeps running commands through its last step", async () => {
    // Every step asks to run the tests; only the report after the last step can answer, and what
    // the earlier runs printed is the proof it quotes.
    const busy = Array.from({ length: REVIEW_MAX_STEPS }, (_, step) => ({
      toolCalls: [{ id: `t${step}`, name: "run_command", input: { command: "pytest -q" } }],
    }));
    const provider = new ScriptedLLMProvider([
      [
        ...busy,
        {
          text: JSON.stringify({
            problems: [
              { summary: "parse returns 2", command: "pytest -q", observed: "expected 3, got 2" },
            ],
          }),
        },
      ],
      [{ text: JSON.stringify({ problems: [], notes: [] }) }],
    ]);
    const reviewer = new NapReviewer({
      provider,
      prompts: REVIEW_PROMPTS,
      reportAfterLastStep: true,
    });
    const f = await fixture({ results: [], reviewer });
    f.sandbox.script(/pytest -q/, {
      exitCode: 1,
      stdout: "FAILED test_parse - expected 3, got 2\n",
    });

    expect(await f.run()).toMatchObject({ ok: true });

    expect(f.agent.calls).toBe(2);
    expect(f.context.requests[1]?.userMessage).toContain("expected 3, got 2");
    const events = await f.events.readFrom(sessionId, 0);
    const outcomes = events
      .filter((event) => event.type === "verification.completed")
      .map((event) => event.payload.checks.find((check) => check.name === "review")?.outcome);
    expect(outcomes).toEqual(["failed", "passed"]);
  });
});
