import { describe, expect, it } from "vitest";
import { type NapEvent, NapEventSchema } from "./events.ts";

/**
 * Every event type gets four assertions: it parses, it rejects a malformed fixture at a
 * named path, it discriminates, and it survives a JSON round trip unchanged.
 *
 * One case per type drives all four blocks, so coverage is structural rather than clerical —
 * you cannot add a type without adding its case (see "the case table covers the union").
 */

const ENVELOPE = {
  sessionId: "0b7f8f1e-3c2a-4d5b-9e6f-1a2b3c4d5e6f",
  turnId: "7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f",
  seq: 0,
  createdAt: "2026-08-07T12:00:00.000Z",
} as const;

const JOB_ID = "3f9a1c2d-5e6b-4f7a-8b9c-0d1e2f3a4b5c";

it("replays old prompts and validates a repair's durable request and job ownership", () => {
  const legacy = { ...ENVELOPE, type: "user.message", payload: { text: "old prompt" } };
  expect(NapEventSchema.parse(legacy)).toEqual(legacy);
  const prompt = {
    ...legacy,
    payload: {
      text: "repair prompt",
      repair: { requestId: ENVELOPE.turnId, jobId: JOB_ID },
    },
  };
  expect(NapEventSchema.parse(JSON.parse(JSON.stringify(prompt)))).toEqual(prompt);
  for (const repair of [
    { requestId: "not-a-uuid", jobId: JOB_ID },
    { requestId: ENVELOPE.turnId },
    { requestId: ENVELOPE.turnId, jobId: JOB_ID, guessed: true },
  ]) {
    expect(
      NapEventSchema.safeParse({ ...prompt, payload: { text: "repair", repair } }).success,
    ).toBe(false);
  }
});

it("carries a prompt's plan intent and a turn that ended awaiting approval, and still reads old ones", () => {
  const asks = { intent: "propose" } as const;
  const approves = { intent: "approve", planTurnId: JOB_ID } as const;
  for (const plan of [asks, approves]) {
    const prompt = { ...ENVELOPE, type: "user.message", payload: { text: "go", plan } };
    expect(NapEventSchema.parse(JSON.parse(JSON.stringify(prompt)))).toEqual(prompt);
  }
  for (const plan of [
    { intent: "approve" },
    { intent: "approve", planTurnId: "not-a-uuid" },
    { intent: "propose", planTurnId: JOB_ID },
    { intent: "build" },
  ])
    expect(
      NapEventSchema.safeParse({ ...ENVELOPE, type: "user.message", payload: { text: "go", plan } })
        .success,
    ).toBe(false);

  const completed = {
    ...ENVELOPE,
    type: "turn.completed",
    payload: { usage: { inputTokens: 1, outputTokens: 1 }, durationMs: 1, commitSha: null },
  };
  expect(NapEventSchema.parse(completed)).toEqual(completed);
  const awaiting = { ...completed, payload: { ...completed.payload, awaiting: "plan_approval" } };
  expect(NapEventSchema.parse(awaiting)).toEqual(awaiting);
  expect(
    NapEventSchema.safeParse({
      ...completed,
      payload: { ...completed.payload, awaiting: "answer" },
    }).success,
  ).toBe(false);
});

type Case = {
  readonly type: NapEvent["type"];
  readonly valid: NapEvent;
  /** `valid` with exactly one field broken — one fixture, one reason to fail. */
  readonly malformed: unknown;
  /** Where `malformed`'s first issue must point. Asserted, not just "it threw". */
  readonly issuePath: readonly (string | number)[];
};

const CASES = [
  {
    type: "test.recording",
    valid: {
      ...ENVELOPE,
      type: "test.recording",
      payload: {
        recording: {
          state: "available",
          key: "computer/p/s/t/recording.mp4",
          durationMs: 1000,
          width: 1024,
          height: 768,
          interrupted: false,
        },
      },
    },
    malformed: {
      ...ENVELOPE,
      type: "test.recording",
      payload: {
        recording: {
          state: "available",
          key: "clip",
          durationMs: 1000,
          width: 0,
          height: 768,
          interrupted: false,
        },
      },
    },
    issuePath: ["payload", "recording", "width"],
  },
  {
    type: "test.started",
    valid: {
      ...ENVELOPE,
      type: "test.started",
      payload: { jobId: JOB_ID, commitSha: "abc1234", objective: "Save notes" },
    },
    malformed: {
      ...ENVELOPE,
      type: "test.started",
      payload: { jobId: JOB_ID, commitSha: "abc1234", objective: "" },
    },
    issuePath: ["payload", "objective"],
  },
  {
    type: "test.annotation",
    valid: {
      ...ENVELOPE,
      type: "test.annotation",
      payload: {
        annotation: {
          type: "assertion",
          id: "save",
          expectation: "The item appears",
          result: "untested",
        },
        timeMs: 0,
      },
    },
    malformed: {
      ...ENVELOPE,
      type: "test.annotation",
      payload: {
        annotation: {
          type: "assertion",
          id: "save",
          expectation: "The item appears",
          result: "untested",
        },
        timeMs: -1,
      },
    },
    issuePath: ["payload", "timeMs"],
  },
  {
    type: "test.completed",
    valid: {
      ...ENVELOPE,
      type: "test.completed",
      payload: {
        jobId: JOB_ID,
        status: "completed",
        counts: { passed: 1, failed: 0, untested: 0 },
      },
    },
    malformed: {
      ...ENVELOPE,
      type: "test.completed",
      payload: { jobId: JOB_ID, status: "passed", counts: { passed: 1, failed: 0, untested: 0 } },
    },
    issuePath: ["payload", "status"],
  },
  {
    type: "computer.screenshot",
    valid: {
      ...ENVELOPE,
      type: "computer.screenshot",
      payload: {
        toolCallId: "screen",
        key: "computer/project/session/turn/screen.jpg",
        width: 1024,
        height: 768,
      },
    },
    malformed: {
      ...ENVELOPE,
      type: "computer.screenshot",
      payload: { toolCallId: "screen", key: "k", width: 0, height: 768 },
    },
    issuePath: ["payload", "width"],
  },
  {
    type: "computer.status",
    valid: {
      ...ENVELOPE,
      type: "computer.status",
      payload: { toolCallId: "screen", state: "starting" },
    },
    malformed: {
      ...ENVELOPE,
      type: "computer.status",
      payload: { toolCallId: "screen", state: "secret" },
    },
    issuePath: ["payload", "state"],
  },
  {
    type: "compaction.started",
    valid: { ...ENVELOPE, type: "compaction.started", payload: { id: JOB_ID, trigger: "manual" } },
    malformed: { ...ENVELOPE, type: "compaction.started", payload: {} },
    issuePath: ["payload", "id"],
  },
  {
    type: "compaction.completed",
    valid: {
      ...ENVELOPE,
      type: "compaction.completed",
      payload: {
        id: JOB_ID,
        result: { kind: "api", checkpoint: { coveredThrough: 0, summary: "Summary", tail: [] } },
        usage: null,
        beforeTokens: 1000,
        afterTokens: 100,
      },
    },
    malformed: { ...ENVELOPE, type: "compaction.completed", payload: {} },
    issuePath: ["payload", "id"],
  },
  {
    type: "compaction.failed",
    valid: {
      ...ENVELOPE,
      type: "compaction.failed",
      payload: { id: JOB_ID, message: "cancelled", cancelled: true, usage: null },
    },
    malformed: { ...ENVELOPE, type: "compaction.failed", payload: {} },
    issuePath: ["payload", "id"],
  },
  {
    type: "context.usage",
    valid: {
      ...ENVELOPE,
      type: "context.usage",
      payload: { inputTokens: 1000, source: "estimated", budgetTokens: 80000, windowTokens: null },
    },
    malformed: { ...ENVELOPE, type: "context.usage", payload: {} },
    issuePath: ["payload", "inputTokens"],
  },

  {
    type: "user.message",
    valid: { ...ENVELOPE, type: "user.message", payload: { text: "build me a todo list" } },
    malformed: { ...ENVELOPE, type: "user.message", payload: { text: 42 } },
    issuePath: ["payload", "text"],
  },
  {
    type: "agent.thinking",
    valid: { ...ENVELOPE, type: "agent.thinking", payload: { text: "considering the layout" } },
    malformed: { ...ENVELOPE, type: "agent.thinking", payload: {} },
    issuePath: ["payload", "text"],
  },
  {
    type: "agent.message",
    valid: { ...ENVELOPE, type: "agent.message", payload: { text: "Added App.tsx." } },
    malformed: { ...ENVELOPE, type: "agent.message", payload: { text: null } },
    issuePath: ["payload", "text"],
  },
  {
    type: "tool.call",
    valid: {
      ...ENVELOPE,
      type: "tool.call",
      payload: {
        toolCallId: "call_1",
        toolName: "write_file",
        input: { path: "src/App.tsx", content: "export default () => null;" },
      },
    },
    // A tool name outside the six proxy tools must not reach the event log.
    malformed: {
      ...ENVELOPE,
      type: "tool.call",
      payload: { toolCallId: "call_1", toolName: "rm_rf", input: {} },
    },
    issuePath: ["payload", "toolName"],
  },
  {
    type: "tool.result",
    valid: {
      ...ENVELOPE,
      type: "tool.result",
      payload: { toolCallId: "call_1", toolName: "write_file", ok: true, output: "wrote 2 lines" },
    },
    malformed: {
      ...ENVELOPE,
      type: "tool.result",
      payload: { toolCallId: "call_1", toolName: "write_file", ok: "yes", output: "" },
    },
    issuePath: ["payload", "ok"],
  },
  {
    type: "file.changed",
    valid: {
      ...ENVELOPE,
      type: "file.changed",
      payload: {
        path: "src/App.tsx",
        changeType: "modified",
        diff: "@@ -1 +1 @@\n-old\n+new\n",
      },
    },
    malformed: {
      ...ENVELOPE,
      type: "file.changed",
      payload: { path: "src/App.tsx", changeType: "renamed", diff: "" },
    },
    issuePath: ["payload", "changeType"],
  },
  {
    type: "command.output",
    valid: {
      ...ENVELOPE,
      type: "command.output",
      payload: { toolCallId: "call_1", stream: "stdout", chunk: "vite v6.0.0 ready\n" },
    },
    malformed: {
      ...ENVELOPE,
      type: "command.output",
      payload: { toolCallId: "call_1", stream: "stdlog", chunk: "" },
    },
    issuePath: ["payload", "stream"],
  },
  {
    type: "preview.ready",
    valid: {
      ...ENVELOPE,
      type: "preview.ready",
      payload: { url: "https://5173-abc.e2b.dev", port: 5173 },
    },
    malformed: {
      ...ENVELOPE,
      type: "preview.ready",
      payload: { url: "not a url", port: 5173 },
    },
    issuePath: ["payload", "url"],
  },
  {
    type: "preview.stopped",
    valid: { ...ENVELOPE, type: "preview.stopped", payload: {} },
    // Nothing in the payload to break, so the envelope stands in — the same fixture
    // `turn.started` uses, and for the same reason.
    malformed: { ...ENVELOPE, sessionId: "not-a-uuid", type: "preview.stopped", payload: {} },
    issuePath: ["sessionId"],
  },
  {
    type: "turn.started",
    valid: { ...ENVELOPE, type: "turn.started", payload: { source: "verification" } },
    // The envelope is part of every member's contract, so break it here.
    malformed: { ...ENVELOPE, seq: -1, type: "turn.started", payload: { source: "user" } },
    issuePath: ["seq"],
  },
  {
    type: "turn.completed",
    valid: {
      ...ENVELOPE,
      type: "turn.completed",
      payload: {
        usage: {
          inputTokens: 31_200,
          outputTokens: 340,
          cacheWriteTokens: 1_800,
          cacheReadTokens: 28_000,
        },
        durationMs: 8_400,
        commitSha: "a1b2c3d",
      },
    },
    malformed: {
      ...ENVELOPE,
      type: "turn.completed",
      payload: {
        usage: { inputTokens: 1200.5, outputTokens: 340 },
        durationMs: 8_400,
        commitSha: null,
      },
    },
    issuePath: ["payload", "usage", "inputTokens"],
  },
  {
    type: "turn.failed",
    valid: {
      ...ENVELOPE,
      type: "turn.failed",
      payload: { reason: "budget_exceeded", message: "step budget of 40 exceeded" },
    },
    malformed: {
      ...ENVELOPE,
      type: "turn.failed",
      payload: { reason: "vibes", message: "" },
    },
    issuePath: ["payload", "reason"],
  },
  {
    type: "system.notice",
    valid: {
      ...ENVELOPE,
      type: "system.notice",
      payload: { level: "warning", text: "Could not restore the last snapshot." },
    },
    malformed: {
      ...ENVELOPE,
      type: "system.notice",
      payload: { level: "shout", text: "something happened" },
    },
    issuePath: ["payload", "level"],
  },
  {
    type: "job.started",
    valid: {
      ...ENVELOPE,
      type: "job.started",
      payload: { jobId: JOB_ID, objective: "build me a todo list" },
    },
    // A job with no objective is a job nothing can be verified against.
    malformed: { ...ENVELOPE, type: "job.started", payload: { jobId: JOB_ID, objective: "" } },
    issuePath: ["payload", "objective"],
  },
  {
    type: "verification.started",
    valid: { ...ENVELOPE, type: "verification.started", payload: { jobId: JOB_ID } },
    malformed: { ...ENVELOPE, type: "verification.started", payload: { jobId: "job-1" } },
    issuePath: ["payload", "jobId"],
  },
  {
    type: "verification.completed",
    valid: {
      ...ENVELOPE,
      type: "verification.completed",
      payload: {
        jobId: JOB_ID,
        checks: [
          { name: "typecheck", outcome: "passed", output: null },
          { name: "lint", outcome: "failed", output: "1 error" },
          // Short-circuiting: everything after the first failure was never asked.
          { name: "build", outcome: "absent", output: null },
          // A review written since findings are kept apart, and one written before.
          {
            name: "review",
            outcome: "passed",
            output: "- a note",
            findings: [{ summary: "a note", command: "ls", observed: "x" }],
          },
          { name: "review", outcome: "passed", output: "- a note" },
        ],
      },
    },
    // `skipped` is the boolean-shaped answer the three outcomes exist to refuse.
    malformed: {
      ...ENVELOPE,
      type: "verification.completed",
      payload: { jobId: JOB_ID, checks: [{ name: "lint", outcome: "skipped", output: null }] },
    },
    issuePath: ["payload", "checks", 0, "outcome"],
  },
  {
    type: "review.completed",
    valid: {
      ...ENVELOPE,
      type: "review.completed",
      payload: {
        jobId: JOB_ID,
        usage: { inputTokens: 41_000, outputTokens: 900, cacheReadTokens: 30_000 },
      },
    },
    // A review that reported nothing it spent is the gap this event exists to close.
    malformed: { ...ENVELOPE, type: "review.completed", payload: { jobId: JOB_ID } },
    issuePath: ["payload", "usage"],
  },
  {
    type: "job.checkpointed",
    valid: {
      ...ENVELOPE,
      type: "job.checkpointed",
      payload: { jobId: JOB_ID, commitSha: "9f1c2b3" },
    },
    malformed: {
      ...ENVELOPE,
      type: "job.checkpointed",
      payload: { jobId: JOB_ID, commitSha: "" },
    },
    issuePath: ["payload", "commitSha"],
  },
  {
    type: "job.completed",
    valid: { ...ENVELOPE, type: "job.completed", payload: { jobId: JOB_ID, outcome: "verified" } },
    malformed: {
      ...ENVELOPE,
      type: "job.completed",
      payload: { jobId: JOB_ID, outcome: "done" },
    },
    issuePath: ["payload", "outcome"],
  },
  {
    type: "plan.updated",
    valid: {
      ...ENVELOPE,
      type: "plan.updated",
      payload: {
        toolCallId: "toolu_plan",
        items: [
          { content: "Add the list", status: "completed" },
          { content: "Style it", status: "in_progress" },
        ],
      },
    },
    malformed: {
      ...ENVELOPE,
      type: "plan.updated",
      payload: { toolCallId: "toolu_plan", items: [{ content: "Style it", status: "doing" }] },
    },
    issuePath: ["payload", "items", 0, "status"],
  },
  {
    type: "skills.discovered",
    valid: {
      ...ENVELOPE,
      type: "skills.discovered",
      payload: {
        skills: [
          {
            name: "add-migration",
            description: "Adding a database migration",
            path: "/home/user/app/.nap/skills/add-migration/SKILL.md",
          },
        ],
        skipped: [{ path: "/home/user/app/.nap/skills/broken/SKILL.md", reason: "no frontmatter" }],
      },
    },
    malformed: {
      ...ENVELOPE,
      type: "skills.discovered",
      payload: { skills: [], skipped: [{ path: "/x/SKILL.md", reason: "" }] },
    },
    issuePath: ["payload", "skipped", 0, "reason"],
  },
  {
    type: "skill.loaded",
    valid: {
      ...ENVELOPE,
      type: "skill.loaded",
      payload: {
        toolCallId: "toolu_skill",
        name: "add-migration",
        path: "/home/user/app/.nap/skills/add-migration/SKILL.md",
        allowedTools: ["read_file", "run_command"],
      },
    },
    malformed: {
      ...ENVELOPE,
      type: "skill.loaded",
      payload: {
        toolCallId: "toolu_skill",
        name: "add-migration",
        path: "/home/user/app/.nap/skills/add-migration/SKILL.md",
        allowedTools: ["sudo"],
      },
    },
    issuePath: ["payload", "allowedTools", 0],
  },
  {
    type: "agent.question",
    valid: {
      ...ENVELOPE,
      type: "agent.question",
      payload: {
        toolCallId: "toolu_ask",
        question: "Which layout?",
        options: [
          { label: "Grid", description: null },
          { label: "List", description: "One item per row" },
        ],
        multiSelect: false,
      },
    },
    malformed: {
      ...ENVELOPE,
      type: "agent.question",
      payload: {
        toolCallId: "toolu_ask",
        question: "Which layout?",
        options: [{ label: "Grid", description: null }],
        multiSelect: false,
      },
    },
    issuePath: ["payload", "options"],
  },
  {
    type: "plan.proposed",
    valid: {
      ...ENVELOPE,
      type: "plan.proposed",
      payload: { toolCallId: "toolu_plan", title: "Dark theme", plan: "1. Add tokens" },
    },
    malformed: {
      ...ENVELOPE,
      type: "plan.proposed",
      payload: { toolCallId: "toolu_plan", title: "", plan: "1. Add tokens" },
    },
    issuePath: ["payload", "title"],
  },
  {
    type: "steer.received",
    valid: {
      ...ENVELOPE,
      type: "steer.received",
      payload: { steerId: "5b0e4f7a-6a8c-4c43-9e44-2d8b3a7f0c11", text: "Use Postgres instead" },
    },
    malformed: {
      ...ENVELOPE,
      type: "steer.received",
      payload: { steerId: "not-a-uuid", text: "Use Postgres instead" },
    },
    issuePath: ["payload", "steerId"],
  },
  {
    type: "steer.applied",
    valid: {
      ...ENVELOPE,
      type: "steer.applied",
      payload: { steerId: "5b0e4f7a-6a8c-4c43-9e44-2d8b3a7f0c11", text: "Use Postgres instead" },
    },
    malformed: {
      ...ENVELOPE,
      type: "steer.applied",
      payload: { steerId: "5b0e4f7a-6a8c-4c43-9e44-2d8b3a7f0c11", text: "" },
    },
    issuePath: ["payload", "text"],
  },
  {
    type: "steer.dropped",
    valid: {
      ...ENVELOPE,
      type: "steer.dropped",
      payload: {
        steerId: "5b0e4f7a-6a8c-4c43-9e44-2d8b3a7f0c11",
        text: "Use Postgres instead",
        reason: "stopped",
      },
    },
    malformed: {
      ...ENVELOPE,
      type: "steer.dropped",
      payload: {
        steerId: "5b0e4f7a-6a8c-4c43-9e44-2d8b3a7f0c11",
        text: "Use Postgres instead",
        reason: "expired",
      },
    },
    issuePath: ["payload", "reason"],
  },
  {
    type: "subagent.started",
    valid: {
      ...ENVELOPE,
      type: "subagent.started",
      payload: {
        toolCallId: "toolu_sub",
        subagentId: "sub_1",
        profile: "explore",
        task: "Find where routes are declared",
      },
    },
    malformed: {
      ...ENVELOPE,
      type: "subagent.started",
      payload: { toolCallId: "toolu_sub", subagentId: "sub_1", profile: "admin", task: "x" },
    },
    issuePath: ["payload", "profile"],
  },
  {
    type: "subagent.completed",
    valid: {
      ...ENVELOPE,
      type: "subagent.completed",
      payload: {
        subagentId: "sub_1",
        outcome: "completed",
        summary: "src/routes.ts:4-20",
        toolCalls: 3,
        usage: { inputTokens: 1200, outputTokens: 80 },
      },
    },
    malformed: {
      ...ENVELOPE,
      type: "subagent.completed",
      payload: {
        subagentId: "sub_1",
        outcome: "completed",
        summary: "",
        toolCalls: -1,
        usage: { inputTokens: 1200, outputTokens: 80 },
      },
    },
    issuePath: ["payload", "toolCalls"],
  },
  {
    type: "project.renamed",
    valid: {
      ...ENVELOPE,
      type: "project.renamed",
      payload: {
        name: "Team Standup Streaks",
        source: "model",
        model: "openai/gpt-5.6-luna",
        usage: { inputTokens: 900, outputTokens: 6 },
      },
    },
    malformed: {
      ...ENVELOPE,
      type: "project.renamed",
      payload: {
        name: "Team Standup Streaks",
        source: "guess",
        model: "openai/gpt-5.6-luna",
        usage: { inputTokens: 900, outputTokens: 6 },
      },
    },
    issuePath: ["payload", "source"],
  },
] as const satisfies readonly Case[];

function byType(type: NapEvent["type"]): Case {
  const found = CASES.find((c) => c.type === type);
  if (found === undefined) throw new Error(`no case for ${type}`);
  return found;
}

describe("the case table covers the union", () => {
  it("has one case per event type, with no duplicates and none missing", () => {
    const covered = CASES.map((c) => c.type);
    expect(new Set(covered).size).toBe(covered.length);
    expect(CASES).toHaveLength(NapEventSchema.options.length);

    // Fails to compile if a new member is added to the union without a case here.
    const _exhaustive: (typeof CASES)[number]["type"] = null as unknown as NapEvent["type"];
    void _exhaustive;
  });
});

describe.each(CASES)("$type", ({ type, valid, malformed, issuePath }) => {
  it("parses a valid fixture", () => {
    expect(NapEventSchema.safeParse(valid).success).toBe(true);
  });

  it("rejects a malformed fixture with a useful issue path", () => {
    const result = NapEventSchema.safeParse(malformed);
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.issues[0]?.path).toEqual([...issuePath]);
  });

  it("discriminates to the right union member", () => {
    expect(NapEventSchema.parse(valid).type).toBe(type);

    // Pairing this type with a structurally foreign payload must fail — that is what
    // proves the union discriminates rather than passing anything through. The partner
    // has to be picked deliberately: user.message, agent.thinking and agent.message all
    // carry `{ text }` and so are interchangeable at the payload level by design, which
    // is exactly what the assertion above covers for them.
    const partner = type === "tool.call" ? byType("user.message") : byType("tool.call");
    const mismatched = { ...ENVELOPE, type, payload: partner.valid.payload };
    expect(NapEventSchema.safeParse(mismatched).success).toBe(false);
  });

  it("round-trips through JSON unchanged", () => {
    // toStrictEqual, not toEqual: toEqual treats a dropped `undefined` key as equal
    // to a present one, which is exactly the Postgres jsonb bug this assertion exists
    // to catch. Nothing in an event payload may rely on `undefined` surviving.
    const roundTripped = NapEventSchema.parse(JSON.parse(JSON.stringify(valid)));
    expect(roundTripped).toStrictEqual(valid);
  });
});

describe("usage's cache split", () => {
  const completed = (usage: unknown) => ({
    ...ENVELOPE,
    type: "turn.completed",
    payload: { usage, durationMs: 1, commitSha: null },
  });

  it("reads usage written before the cache fields existed exactly as it was written", () => {
    // Replay parses the rows it finds. A default here would put a zero into every old event
    // that nobody measured; absent already means "nothing cached".
    const old = completed({ inputTokens: 40_000, outputTokens: 900 });

    expect(NapEventSchema.parse(old)).toStrictEqual(old);
  });

  it("carries the split through every payload that reports usage", () => {
    const usage = { inputTokens: 30, outputTokens: 2, cacheWriteTokens: 5, cacheReadTokens: 20 };
    const events = [
      completed(usage),
      {
        ...ENVELOPE,
        type: "subagent.completed",
        payload: { subagentId: "helper-1", outcome: "completed", summary: "", toolCalls: 0, usage },
      },
      {
        ...ENVELOPE,
        type: "compaction.failed",
        payload: { id: ENVELOPE.turnId, message: "no", cancelled: false, usage },
      },
    ];
    for (const event of events)
      expect(NapEventSchema.parse(JSON.parse(JSON.stringify(event)))).toStrictEqual(event);
  });

  it("refuses cached input larger than the input it is part of", () => {
    const result = NapEventSchema.safeParse(
      completed({ inputTokens: 10, outputTokens: 0, cacheReadTokens: 11 }),
    );

    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual(["payload", "usage", "inputTokens"]);
  });
});

describe("turn.started's prompt source", () => {
  it("reads a payload written before the field existed as the user's", () => {
    // Every `turn.started` in the log predating repairs has an empty payload, and replay parses
    // the rows it finds rather than the rows it wishes it had. A required field here would make
    // a session written last week unreadable this week.
    const parsed = NapEventSchema.parse({ ...ENVELOPE, type: "turn.started", payload: {} });

    expect(parsed.payload).toStrictEqual({ source: "user" });
  });

  it("refuses a source that is neither the user nor the verifier", () => {
    const result = NapEventSchema.safeParse({
      ...ENVELOPE,
      type: "turn.started",
      payload: { source: "model" },
    });

    expect(result.success).toBe(false);
  });
});

it("round-trips test prompt sources and rejects invalid nested test data", () => {
  const started = { ...ENVELOPE, type: "turn.started", payload: { source: "test" } };
  expect(NapEventSchema.parse(JSON.parse(JSON.stringify(started)))).toStrictEqual(started);
  for (const annotation of [
    { type: "setup", description: "Open the app" },
    { type: "test_start", id: "main", description: "Save a note" },
    { type: "action", description: "Click Save" },
    { type: "assertion", id: "save", expectation: "The note appears", result: "failed" },
  ]) {
    const event = { ...ENVELOPE, type: "test.annotation", payload: { annotation, timeMs: 1200 } };
    expect(NapEventSchema.parse(JSON.parse(JSON.stringify(event)))).toStrictEqual(event);
    expect(
      NapEventSchema.safeParse({
        ...event,
        payload: { ...event.payload, annotation: { ...annotation, bytes: "not metadata" } },
      }).success,
    ).toBe(false);
  }
  const invalid = NapEventSchema.safeParse({
    ...ENVELOPE,
    type: "test.completed",
    payload: { jobId: JOB_ID, status: "completed", counts: { passed: -1, failed: 0, untested: 0 } },
  });
  expect(invalid.success).toBe(false);
  if (!invalid.success)
    expect(invalid.error.issues[0]?.path).toEqual(["payload", "counts", "passed"]);
});
