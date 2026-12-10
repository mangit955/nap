import { NapAgentService } from "@nap/agent/agent-service";
import { NapReviewer } from "@nap/agent/reviewer";
import { inspectCommand } from "@nap/agent/safety/commands";
import { ScriptedLLMProvider, type ScriptedTurn } from "@nap/agent/testing/scripted-llm-provider";
import { compactionHistoryPath } from "@nap/context/compaction-history";
import { NapContextEngine } from "@nap/context/context-engine";
import { NoopMemoryProvider } from "@nap/context/noop-memory-provider";
import { REVIEW_PROMPTS } from "@nap/context/review-prompt";
import { TASK_SYSTEM_PROMPT } from "@nap/context/system-prompt";
import { InMemorySandboxManager } from "@nap/sandbox/testing/in-memory-sandbox-manager";
import type { NapEvent } from "@nap/shared/events";
import { PROJECT_ROOT_PATH } from "@nap/shared/files-protocol";
import type { AgentTurnRequest } from "@nap/shared/ports/agent-service";
import type { LLMProvider, LLMRequest } from "@nap/shared/ports/llm-provider";
import { MAX_REVIEW_ROUNDS, type Reviewer, type ReviewRequest } from "@nap/shared/ports/reviewer";
import { describe, expect, it } from "vitest";
import { REVIEW_ATTEMPTS_PER_CLAIM } from "./review-round.ts";
import { REVIEW_COMMAND_KILL_GRACE_MS } from "./task-review-guard.ts";
import {
  linkWorkspaceCommand,
  REVIEW_STOPS_BEFORE_DEADLINE_MS,
  runTaskTurn,
  TaskTurnResultSchema,
} from "./task-turn.ts";

const MODEL = "vendor/model:free";

function isTurns(turn: ScriptedTurn | ScriptedTurn[]): turn is ScriptedTurn[] {
  return Array.isArray(turn[0]);
}

/** A task's working directory holding one large file: many lines, as a read cuts a single line. */
const LARGE_FILE = { [`${PROJECT_ROOT_PATH}/large.txt`]: "tool-output\n".repeat(2200) };

function sandbox(seed: Record<string, string> = {}): InMemorySandboxManager {
  return new InMemorySandboxManager({ defaultExec: () => ({ exitCode: 0, stdout: "" }), seed })
    .script(linkWorkspaceCommand(), { exitCode: 0, stdout: "/app" })
    .script(/\.\/check-regex/, { exitCode: 1, stdout: "FAIL: 1999-13-01 matched\n" });
}

/** A model that writes the answer file and stops. */
const SOLVES: ScriptedTurn = [
  {
    toolCalls: [
      {
        id: "write_1",
        name: "write_file",
        input: { path: `${PROJECT_ROOT_PATH}/regex.txt`, contents: "\\d{4}\n" },
      },
    ],
    usage: { inputTokens: 1_000, outputTokens: 50, cacheReadTokens: 400 },
  },
  { text: "Wrote the regex.", usage: { inputTokens: 1_200, outputTokens: 10 } },
];

async function run(
  turn: ScriptedTurn | ScriptedTurn[],
  box = sandbox(),
  maxSteps = 10,
  extra: {
    signal?: AbortSignal;
    onComplete?: () => void;
    review?: boolean | ((metered: LLMProvider) => Reviewer);
    timeLimitSeconds?: number;
    clock?: () => number;
    sleep?: (ms: number) => Promise<void>;
    model?: string;
  } = {},
) {
  // One script per `startTurn`: the agent's round, then the review's, then the next round's.
  const provider = new ScriptedLLMProvider(isTurns(turn) ? turn : [turn]);
  // What the client below the provider would count: here, one HTTP request per model call plus
  // one retry on the first, so the result is seen to report this number and not the steps.
  let http = 0;
  const counted: LLMProvider = {
    startTurn: (options) => {
      const inner = provider.startTurn(options);
      return {
        ...inner,
        usage: () => inner.usage(),
        complete: (request) => {
          http += http === 0 ? 2 : 1;
          extra.onComplete?.();
          return inner.complete(request);
        },
      };
    },
  };
  const events: NapEvent[] = [];
  let now = 1_000;
  const result = await runTaskTurn({
    sandbox: box,
    context: new NapContextEngine(),
    memory: new NoopMemoryProvider(),
    provider: counted,
    agentFor: (metered, steps, hooks) =>
      new NapAgentService({
        provider: metered,
        budget: { maxSteps: steps },
        hooks: () => [...hooks],
      }),
    maxSteps,
    ...(extra.review === true
      ? {
          reviewerFor: (metered: LLMProvider) =>
            new NapReviewer({
              provider: metered,
              prompts: REVIEW_PROMPTS,
              reportAfterLastStep: true,
            }),
        }
      : typeof extra.review === "function"
        ? { reviewerFor: extra.review }
        : {}),
    ...(extra.timeLimitSeconds === undefined ? {} : { timeLimitSeconds: extra.timeLimitSeconds }),
    requests: () => http,
    ...(extra.signal === undefined ? {} : { signal: extra.signal }),
    instruction: "Save your regex in /app/regex.txt",
    model: extra.model ?? MODEL,
    onEvent: (event) => events.push(event),
    clock: extra.clock ?? (() => (now += 500)),
    ...(extra.sleep === undefined ? {} : { sleep: extra.sleep }),
  });
  return { result, events, provider, box };
}

describe("runTaskTurn", () => {
  it("runs the agent's tools in the task's machine and reports Nap's own count", async () => {
    const { result, events, provider, box } = await run(SOLVES);

    expect(result.status).toBe("completed");
    expect(result.failure).toBeNull();
    expect(result.workdir).toBe("/app");
    // Model calls counted at the provider, HTTP requests from the client's own count, and the
    // usage the provider reported summed.
    expect(result.steps).toBe(2);
    expect(result.requests).toBe(3);
    expect(result.usage).toEqual({ inputTokens: 2_200, outputTokens: 60, cacheReadTokens: 400 });
    expect(TaskTurnResultSchema.parse(result)).toEqual(result);

    const listed = await box.list();
    const id = listed.ok ? (listed.value[0]?.id ?? "") : "";
    expect((await box.readFile(id, `${PROJECT_ROOT_PATH}/regex.txt`)).ok).toBe(true);
    expect(box.commands(id)[0]).toBe(linkWorkspaceCommand());

    // The task's prompt, and nothing a Nap project turn would add.
    expect(provider.requests[0]?.systemPrompt).toContain(TASK_SYSTEM_PROMPT);
    expect(events.map((event) => event.type)).toEqual(
      expect.arrayContaining(["user.message", "turn.started", "tool.call", "turn.completed"]),
    );
    expect(events[0]?.type).toBe("user.message");
    expect(events.at(-1)?.type).toBe("turn.completed");
    expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index + 1));
    expect(events.some((event) => event.type.startsWith("verification."))).toBe(false);
    expect(events.some((event) => event.type.startsWith("preview."))).toBe(false);
  });

  it("counts every request of a turn that runs out of steps, and says why it stopped", async () => {
    const looping: ScriptedTurn = Array.from({ length: 4 }, (_, index) => ({
      toolCalls: [{ id: `ls_${index}`, name: "list_files", input: { path: PROJECT_ROOT_PATH } }],
      usage: { inputTokens: 100, outputTokens: 5 },
    }));
    const { result } = await run(looping, sandbox(), 3);

    expect(result.status).toBe("failed");
    expect(result.failure?.reason).toBe("budget_exceeded");
    expect(result.steps).toBe(3);
    expect(result.requests).toBe(4);
    // A failed turn carries no usage on its event; the count at the provider still has it.
    expect(result.usage).toEqual({ inputTokens: 300, outputTokens: 15 });
  });

  it("refuses a machine whose working directory is the filesystem root, before any request", async () => {
    const box = new InMemorySandboxManager().script(linkWorkspaceCommand(), {
      exitCode: 1,
      stderr: "the task's working directory is /, which is not a project",
    });
    const { result, provider } = await run(SOLVES, box);

    expect(result.status).toBe("failed");
    expect(result.failure).toEqual({
      reason: "sandbox_unavailable",
      message: "the task's working directory is /, which is not a project",
    });
    expect(result.requests).toBe(0);
    expect(result.steps).toBe(0);
    expect(provider.requests).toHaveLength(0);
  });

  it("stops when its signal fires, and still reports what it spent", async () => {
    // What the entrypoint does when Harbor closes the channel: a turn nobody can answer for must
    // not keep calling the model.
    const controller = new AbortController();
    const looping: ScriptedTurn = Array.from({ length: 5 }, (_, index) => ({
      toolCalls: [{ id: `ls_${index}`, name: "list_files", input: { path: PROJECT_ROOT_PATH } }],
      usage: { inputTokens: 100, outputTokens: 5 },
    }));
    const { result } = await run(looping, sandbox(), 10, {
      signal: controller.signal,
      onComplete: () => controller.abort(),
    });

    expect(result.status).toBe("failed");
    expect(result.failure?.reason).toBe("cancelled");
    expect(result.steps).toBe(1);
    expect(TaskTurnResultSchema.parse(result)).toEqual(result);
  });
});

/** A review that runs the test and reports what it proved, or nothing. */
function reviewing(problem: boolean): ScriptedTurn {
  return [
    {
      toolCalls: [{ id: "rc_1", name: "run_command", input: { command: "./check-regex" } }],
      usage: { inputTokens: 500, outputTokens: 20 },
    },
    {
      text: JSON.stringify({
        problems: problem
          ? [
              {
                summary: "matches years only",
                command: "./check-regex",
                observed: "FAIL: 1999-13-01 matched",
              },
            ]
          : [],
        notes: [],
      }),
      usage: { inputTokens: 600, outputTokens: 30 },
    },
  ];
}

const FIXES: ScriptedTurn = [{ text: "Fixed it.", usage: { inputTokens: 1_500, outputTokens: 5 } }];

describe("runTaskTurn with the reviewer", () => {
  it("writes no reviews without one, so a baseline result reads as it did", async () => {
    const { result } = await run(SOLVES);
    expect(result).not.toHaveProperty("reviews");
  });

  it("reviews a claim of done, and keeps the reviewer's steps out of the agent's", async () => {
    const { result } = await run([SOLVES, reviewing(false)], sandbox(), 10, { review: true });
    expect(result.status).toBe("completed");
    expect(result.steps).toBe(2);
    expect(result.reviews).toEqual([
      expect.objectContaining({ status: "completed", blocking: 0, steps: 2, sentBack: false }),
    ]);
    // Every token is counted: the agent's 2,200 input and the review's 1,100.
    expect(result.usage.inputTokens).toBe(3_300);
  });

  it("sends the agent back on a proved problem, with the steps the first round left", async () => {
    const { result, events, provider } = await run([SOLVES, reviewing(true), FIXES], sandbox(), 3, {
      review: true,
    });
    expect(result.status).toBe("completed");
    // Two steps in the first round, one in the fix: never more than the task's three.
    expect(result.steps).toBe(3);
    expect(result.reviews?.map((review) => review.sentBack)).toEqual([true]);
    expect(result.reviews?.[0]?.findings).toEqual([
      "- matches years only\n  `./check-regex` printed:\n    FAIL: 1999-13-01 matched",
    ]);
    const prompts = events.filter((event) => event.type === "user.message");
    expect(prompts).toHaveLength(2);
    expect(JSON.stringify(prompts[1])).toContain("A reviewer checked your work");
    // The fix round carries the first round's conversation, as a repair turn does. It is the
    // last request: with the task's steps spent, nothing is left for a second review to send back.
    const fix = provider.requests.at(-1);
    expect(JSON.stringify(fix?.messages)).toContain("Wrote the regex.");
  });

  it("never lets a fix round take the task past the steps it was given", async () => {
    const read = { id: "r", name: "read_file", input: { path: `${PROJECT_ROOT_PATH}/regex.txt` } };
    const slowFix: ScriptedTurn = [
      { toolCalls: [{ ...read, id: "r1" }] },
      { toolCalls: [{ ...read, id: "r2" }] },
      { text: "Fixed it." },
    ];
    const { result } = await run([SOLVES, reviewing(true), slowFix], sandbox(), 3, {
      review: true,
    });
    expect(result.steps).toBe(3);
    expect(result).toMatchObject({ status: "failed", failure: { reason: "budget_exceeded" } });
  });

  it("does not review a turn that ran out of steps, which claimed nothing", async () => {
    const { result } = await run([SOLVES, reviewing(true)], sandbox(), 1, { review: true });
    expect(result.status).toBe("failed");
    expect(result.reviews).toEqual([]);
  });

  it("does not review a claim no step is left to fix, and says why", async () => {
    const { result } = await run([SOLVES, reviewing(true)], sandbox(), 2, { review: true });
    expect(result.status).toBe("completed");
    expect(result.reviews).toEqual([]);
    expect(result.unreviewed).toBe("steps_used");
  });

  it(`reviews at most ${MAX_REVIEW_ROUNDS} times`, async () => {
    const { result } = await run(
      [SOLVES, reviewing(true), FIXES, reviewing(true), FIXES, reviewing(true)],
      sandbox(),
      10,
      { review: true },
    );
    expect(result.reviews).toHaveLength(MAX_REVIEW_ROUNDS);
    expect(result.steps).toBe(2 + MAX_REVIEW_ROUNDS);
    // The claim after the last round a review could send back goes to the tests unreviewed, and
    // the result says so rather than leaving it to be inferred.
    expect(result.unreviewed).toBe("rounds_used");
    expect(TaskTurnResultSchema.parse(result)).toEqual(result);
  });

  it("records a claim a review finished on as reviewed", async () => {
    const { result } = await run([SOLVES, reviewing(false)], sandbox(), 10, { review: true });
    expect(result.unreviewed).toBeNull();
    expect(TaskTurnResultSchema.parse(result)).toEqual(result);
  });

  it("does not count a review that could not finish as approval: it is tried again", async () => {
    // The first review ran out of steps, as a dev trial's did; the second proved a problem.
    let calls = 0;
    const flaky = (metered: LLMProvider): Reviewer => {
      const real = new NapReviewer({
        provider: metered,
        prompts: REVIEW_PROMPTS,
        reportAfterLastStep: true,
      });
      return {
        review: (request) => {
          calls += 1;
          return calls === 1
            ? Promise.resolve(reviewEnded("Ran out of steps before reporting."))
            : real.review(request);
        },
      };
    };
    const { result, events } = await run(
      [SOLVES, reviewing(true), FIXES, reviewing(false)],
      sandbox(),
      10,
      { review: flaky },
    );
    // The first two reviews were of one claim, and a retry is not a round: the fix's claim still
    // had its own review.
    expect(result.reviews?.map((review) => [review.status, review.sentBack])).toEqual([
      ["failed", false],
      ["completed", true],
      ["completed", false],
    ]);
    expect(events.filter((event) => event.type === "user.message")).toHaveLength(2);
    expect(result.unreviewed).toBeNull();
  });

  it("tries again a review of a later claim, which is still not a round", async () => {
    // The first claim is sent back; the first review of the fix's claim fails, and is retried.
    let calls = 0;
    const flaky = (metered: LLMProvider): Reviewer => {
      const real = new NapReviewer({
        provider: metered,
        prompts: REVIEW_PROMPTS,
        reportAfterLastStep: true,
      });
      return {
        review: (request) => {
          calls += 1;
          return calls === 2
            ? Promise.resolve(reviewEnded("Ran out of steps before reporting."))
            : real.review(request);
        },
      };
    };
    const { result } = await run(
      [SOLVES, reviewing(true), FIXES, reviewing(false)],
      sandbox(),
      10,
      { review: flaky },
    );
    expect(result.reviews?.map((review) => [review.status, review.sentBack])).toEqual([
      ["completed", true],
      ["failed", false],
      ["completed", false],
    ]);
    expect(result.unreviewed).toBeNull();
  });

  it(`lets a claim through unreviewed after ${REVIEW_ATTEMPTS_PER_CLAIM} reviews that could not finish, and says so`, async () => {
    const failing = (): Reviewer => ({
      review: async () => reviewEnded("Ran out of steps before reporting."),
    });
    const { result } = await run(SOLVES, sandbox(), 10, { review: failing });
    expect(result.status).toBe("completed");
    expect(result.reviews).toHaveLength(REVIEW_ATTEMPTS_PER_CLAIM);
    expect(result.unreviewed).toBe("review_failed");
  });
});

/** Lets a test see each command sent to `box`, and the bound it was sent with, as it goes. */
function onExec(
  box: InMemorySandboxManager,
  see: (command: string, timeoutMs: number | undefined) => void,
): void {
  const exec = box.exec.bind(box);
  box.exec = (sandboxId, command, onOutput, options) => {
    see(command, options?.timeoutMs);
    return exec(sandboxId, command, onOutput, options);
  };
}

/** A review's result with nothing found, as one that finished or one stopped part way. */
function reviewEnded(failure: string | null): Awaited<ReturnType<Reviewer["review"]>> {
  return {
    status: failure === null ? "completed" : "failed",
    blocking: [],
    notes: [],
    failure,
    steps: failure === null ? 1 : 0,
    usage: { inputTokens: 0, outputTokens: 0 },
  };
}

describe("a task's time limit", () => {
  it("tells the agent the limit the harness set, and when it runs out, in every request", async () => {
    const { result, provider } = await run(SOLVES, sandbox(), 10, {
      timeLimitSeconds: 1_350,
      clock: () => Date.parse("2026-12-08T10:00:00Z"),
    });
    expect(result.timeLimitSeconds).toBe(1_350);
    expect(provider.requests).toHaveLength(2);
    for (const request of provider.requests) {
      expect(request.systemPrompt.startsWith(TASK_SYSTEM_PROMPT)).toBe(true);
      expect(request.systemPrompt).toContain("You have 22 minutes 30 seconds for this task");
      expect(request.systemPrompt).toContain("until 10:22:30 UTC");
    }
  });

  it("tells it nothing, and says so, when the harness gave no limit", async () => {
    const { result, provider } = await run(SOLVES);
    expect(result.timeLimitSeconds).toBeNull();
    expect(provider.requests[0]?.systemPrompt).toBe(TASK_SYSTEM_PROMPT);
  });

  it("starts no review with too little time left to put back what it wrote", async () => {
    const reviews: ReviewRequest[] = [];
    const recording = (): Reviewer => ({
      review: async (request) => {
        reviews.push(request);
        throw new Error("no review should start");
      },
    });
    const { result } = await run(SOLVES, sandbox(), 10, {
      review: recording,
      timeLimitSeconds: REVIEW_STOPS_BEFORE_DEADLINE_MS / 1_000,
      clock: () => 0,
    });
    expect(reviews).toEqual([]);
    expect(result).toMatchObject({ status: "completed", reviews: [], unreviewed: "too_late" });
  });

  it("stops a review before the deadline, puts back what it wrote, and lets the claim stand", async () => {
    // Fifty real milliseconds before the review has to stop, on a clock that never moves.
    const limit = (REVIEW_STOPS_BEFORE_DEADLINE_MS + 50) / 1_000;
    const box = sandbox()
      .script(/tar -cf/, { exitCode: 0, stdout: "copied\n" })
      .script(/ -newer /, { exitCode: 0, stdout: "./out.txt\n" });
    // What happened, in order: each command the review ran and with what bound, the wait, the restore.
    const log: string[] = [];
    onExec(box, (command, timeoutMs) =>
      log.push(
        / -newer /.test(command)
          ? "restore"
          : command === "./check-regex"
            ? `review command, bounded to ${timeoutMs}ms`
            : "other",
      ),
    );
    const waiting = (): Reviewer => ({
      review: async (request) => {
        // A command that asks for ten minutes, as a review running the task's program may.
        await request.sandbox.exec(request.sandboxId, "./check-regex", undefined, {
          timeoutMs: 600_000,
        });
        return new Promise((resolve) => {
          request.signal?.addEventListener("abort", () =>
            resolve(reviewEnded("Cancelled before it finished.")),
          );
        });
      },
    });
    const { result } = await run(SOLVES, box, 10, {
      review: waiting,
      timeLimitSeconds: limit,
      clock: () => 0,
      sleep: async (ms) => {
        log.push(`waited ${ms}ms`);
      },
    });
    expect(result.status).toBe("completed");
    // One review, not retried: the deadline stopped it, and no time is left for another.
    expect(result.reviews).toEqual([
      expect.objectContaining({
        status: "failed",
        sentBack: false,
        wrote: ["./out.txt"],
        restored: true,
      }),
    ]);
    expect(result.unreviewed).toBe("too_late");
    // The command is bounded in the machine to end when the review stops (here, 50ms away, which
    // the channel's one-second floor raises), and the restore waits until it must have ended.
    const after = log.slice(log.indexOf("review command, bounded to 1000ms"));
    expect(after).toEqual([
      "review command, bounded to 1000ms",
      `waited ${REVIEW_COMMAND_KILL_GRACE_MS}ms`,
      "restore",
    ]);
  });

  it("bounds a review's commands to the stop it was given, however long the copy before it took", async () => {
    // A clock that moves only while the task's directory is copied: five seconds of it.
    let now = 0;
    const box = sandbox();
    const bounds: (number | undefined)[] = [];
    onExec(box, (command, timeoutMs) => {
      if (/tar -cf/.test(command)) now += 5_000;
      if (command === "./check-regex") bounds.push(timeoutMs);
    });
    const quick = (): Reviewer => ({
      review: async (request) => {
        await request.sandbox.exec(request.sandboxId, "./check-regex", undefined, {
          timeoutMs: 600_000,
        });
        return reviewEnded(null);
      },
    });
    // Twenty seconds left for the review when it starts, five of them spent on the copy.
    await run(SOLVES, box, 10, {
      review: quick,
      timeLimitSeconds: (REVIEW_STOPS_BEFORE_DEADLINE_MS + 20_000) / 1_000,
      clock: () => now,
    });
    expect(bounds).toEqual([15_000]);
  });

  it("bounds nothing and waits for nothing without a time limit", async () => {
    const box = sandbox();
    const bounds: (number | undefined)[] = [];
    onExec(box, (command, timeoutMs) => {
      if (/check-regex/.test(command)) bounds.push(timeoutMs);
    });
    const slept: number[] = [];
    await run([SOLVES, reviewing(false)], box, 10, {
      review: true,
      sleep: async (ms) => {
        slept.push(ms);
      },
    });
    expect(bounds).toEqual([60_000]);
    expect(slept).toEqual([]);
  });
});

describe("a task's deadline reminders", () => {
  /** Reads the answer file over and over, then stops: a turn long enough to cross both points. */
  const LONG: ScriptedTurn = [
    ...Array.from({ length: 5 }, (_, index) => ({
      toolCalls: [{ id: `r${index}`, name: "list_files", input: { path: PROJECT_ROOT_PATH } }],
    })),
    { text: "Done." },
  ];

  it("reminds the agent early to put an answer in place, and late to finish, each once", async () => {
    // Fifteen minutes; the clock moves 250 seconds with each model call, so the requests are made
    // at 0, 250, 500, 750, 1000 and 1250 seconds. The first reminder is due at 300, the second at
    // 720 (three minutes, a fifth of the time, before the end).
    let now = 0;
    const { events, provider } = await run(LONG, sandbox(), 10, {
      timeLimitSeconds: 900,
      clock: () => now,
      onComplete: () => {
        now += 250_000;
      },
    });
    const notices = events.filter((event) => event.type === "system.notice");
    expect(notices.map((event) => event.payload.text.slice(0, 40))).toEqual([
      "A third of this task's time has gone; it",
      "About 3 minutes of this task's time are ",
    ]);
    const asked = provider.requests.map((request) => JSON.stringify(request.messages.at(-1)));
    expect(asked.map((last) => last.includes("put your best answer there now"))).toEqual([
      false,
      false,
      true,
      false,
      false,
      false,
    ]);
    expect(
      asked.map((last) => last.includes("Make sure your best answer is in place now")),
    ).toEqual([false, false, false, true, false, false]);
    // Each notice is recorded before the request it rode in on, so the trajectory says when.
    const order = events
      .filter((event) => event.type === "system.notice" || event.type === "tool.call")
      .map((event) => event.type);
    expect(order).toEqual([
      "tool.call",
      "tool.call",
      "system.notice",
      "tool.call",
      "system.notice",
      "tool.call",
      "tool.call",
    ]);
  });

  it("reminds of nothing without a time limit", async () => {
    let now = 0;
    const { events } = await run(LONG, sandbox(), 10, {
      clock: () => now,
      onComplete: () => {
        now += 250_000;
      },
    });
    expect(events.filter((event) => event.type === "system.notice")).toEqual([]);
  });
});

describe("looking at an image on a task machine", () => {
  const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  const LOOKS: ScriptedTurn = [
    { toolCalls: [{ id: "v1", name: "view_image", input: { path: "/app/frame.png" } }] },
    { text: "The frame says e2e4." },
  ];

  /** A machine holding one PNG, which the in-memory sandbox cannot seed as bytes. */
  function withImage(): InMemorySandboxManager {
    const box = sandbox().script(/wc -c/, { exitCode: 0, stdout: `${PNG.length}\n` });
    const read = box.readFileBytes.bind(box);
    box.readFileBytes = async (sandboxId, path) =>
      path === "/app/frame.png" ? { ok: true, value: PNG } : read(sandboxId, path);
    return box;
  }

  it("is offered to a model that takes images, and the image reaches the model as an image", async () => {
    const { provider } = await run(LOOKS, withImage(), 10, { model: "openai/gpt-6-luna" });
    expect(provider.requests[0]?.tools.map((tool) => tool.name)).toContain("view_image");
    const answered = provider.requests[1]?.messages.at(-1);
    const result = Array.isArray(answered?.content)
      ? answered.content.find((block) => block.type === "tool_result")
      : undefined;
    expect(result?.type === "tool_result" ? result.content : undefined).toEqual([
      expect.objectContaining({ type: "text" }),
      { type: "image", mediaType: "image/png", data: Buffer.from(PNG).toString("base64") },
    ]);
  });

  it("is not offered to a model that cannot take images", async () => {
    const { provider } = await run(SOLVES, withImage(), 10);
    expect(provider.requests[0]?.tools.map((tool) => tool.name)).not.toContain("view_image");
  });
});

describe("what a review wrote", () => {
  it("records the files a review's commands wrote, and that they were put back", async () => {
    const box = sandbox()
      .script(/tar -cf/, { exitCode: 0, stdout: "copied\n" })
      .script(/ -newer /, { exitCode: 0, stdout: "./out.txt\n" });
    const { result } = await run([SOLVES, reviewing(false)], box, 10, { review: true });
    expect(result.reviews?.[0]).toMatchObject({ wrote: ["./out.txt"], restored: true });
  });

  it("says it does not know, rather than nothing, when the start could not be marked", async () => {
    const box = sandbox().script(/tar -cf/, { exitCode: 1 });
    const { result } = await run([SOLVES, reviewing(false)], box, 10, { review: true });
    expect(result.reviews?.[0]).toMatchObject({ wrote: null, restored: false });
  });
});

describe("a task's machine", () => {
  it("runs the commands a task needs, which a person's sandbox refuses", async () => {
    const installs: ScriptedTurn = [
      {
        toolCalls: [
          {
            id: "apt_1",
            name: "run_command",
            input: { command: "apt-get install -y ffmpeg 2>/dev/null && echo ok > /tmp/probe" },
          },
        ],
        usage: { inputTokens: 100, outputTokens: 5 },
      },
      { text: "Installed.", usage: { inputTokens: 100, outputTokens: 5 } },
    ];
    const { events } = await run(installs);
    const result = events.find((event) => event.type === "tool.result");
    expect(result?.type === "tool.result" && result.payload.output).not.toMatch(/Refused/);
    expect(result?.type === "tool.result" && result.payload.ok).toBe(true);
  });

  it("lets the agent write everywhere the task prompt says it may", () => {
    // The prompt promises the machine; the guard decides it. The first paid run had the prompt
    // calling /app the project while the guard refused /app/results.txt. Every directory the prompt
    // names, and the task's own directory, must take a write and a mkdir.
    const named = TASK_SYSTEM_PROMPT.match(/(?<![\w.])\/[a-z][\w/.-]*[\w]/g) ?? [];
    expect(named).toEqual(expect.arrayContaining([PROJECT_ROOT_PATH, "/tmp"]));
    for (const directory of [...named, "/app"])
      for (const command of [`echo x > ${directory}/out.txt`, `mkdir -p ${directory}/work`])
        expect(inspectCommand(command, "task"), command).toEqual({ allowed: true });
  });
});

describe("a long task turn", () => {
  /** Reads a large file four times, each read 10k tokens, then stops; summarises when asked. */
  function readingModel(): { provider: LLMProvider; requests: LLMRequest[] } {
    const requests: LLMRequest[] = [];
    let reads = 0;
    return {
      requests,
      provider: {
        startTurn() {
          let inputTokens = 0;
          let outputTokens = 0;
          return {
            usage: () => ({ inputTokens, outputTokens }),
            async complete(request) {
              requests.push(request);
              const summarizing = request.purpose === "compaction";
              inputTokens += summarizing ? 100 : 10_000;
              outputTokens += 10;
              const toolCalls =
                summarizing || reads >= 4
                  ? []
                  : [
                      {
                        id: `read_${++reads}`,
                        name: "read_file",
                        input: { path: `${PROJECT_ROOT_PATH}/large.txt` },
                      },
                    ];
              return {
                type: "message",
                text: summarizing ? "Read large.txt four times. Carry on with the task." : "",
                toolCalls,
                usage: { inputTokens: summarizing ? 100 : 10_000, outputTokens: 10 },
              };
            },
          };
        },
      },
    };
  }

  it("compacts when its context fills, and carries on to the end of the task", async () => {
    const { provider, requests } = readingModel();
    const box = sandbox(LARGE_FILE);
    const events: NapEvent[] = [];
    const result = await runTaskTurn({
      sandbox: box,
      context: new NapContextEngine({ budgetTokens: 24_000 }),
      memory: new NoopMemoryProvider(),
      provider,
      agentFor: (metered, steps) =>
        new NapAgentService({ provider: metered, budget: { maxSteps: steps } }),
      maxSteps: 24,
      requests: () => requests.length,
      instruction: "Save your regex in /app/regex.txt",
      model: MODEL,
      onEvent: (event) => events.push(event),
    });

    expect(result.failure).toBeNull();
    expect(result.status).toBe("completed");
    const types = events.map((event) => event.type);
    expect(types).toContain("compaction.completed");
    // It compacted in the middle of the turn, with reads before it and after it.
    const compacted = types.indexOf("compaction.completed");
    expect(types.indexOf("tool.result")).toBeLessThan(compacted);
    expect(types.lastIndexOf("tool.result")).toBeGreaterThan(compacted);
    expect(events.filter((event) => event.type === "tool.call")).toHaveLength(4);
    // The request after compacting still carries the task.
    const after = requests.filter((request) => request.purpose !== "compaction").at(-1);
    expect(JSON.stringify(after?.messages)).toContain("Save your regex in /app/regex.txt");
    expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index + 1));
  });

  it("tells a round after one that compacted where the replaced conversation is", async () => {
    // Round one compacts, the review sends it back, and round two must be pointed at the history
    // file the summary cites, as a product turn after a compaction is.
    const reading = readingModel();
    const review = new ScriptedLLMProvider([reviewing(true)]);
    const later: LLMRequest[] = [];
    let turns = 0;
    const provider: LLMProvider = {
      startTurn(options) {
        turns += 1;
        if (turns === 1) return reading.provider.startTurn(options);
        if (turns === 2) return review.startTurn(options);
        return {
          usage: () => ({ inputTokens: 0, outputTokens: 0 }),
          async complete(request) {
            later.push(request);
            return {
              type: "message",
              text: "Fixed.",
              toolCalls: [],
              usage: { inputTokens: 1, outputTokens: 1 },
            };
          },
        };
      },
    };
    const box = sandbox(LARGE_FILE);
    const events: NapEvent[] = [];
    await runTaskTurn({
      sandbox: box,
      context: new NapContextEngine({ budgetTokens: 24_000 }),
      memory: new NoopMemoryProvider(),
      provider,
      agentFor: (metered, steps) =>
        new NapAgentService({ provider: metered, budget: { maxSteps: steps } }),
      reviewerFor: (metered) =>
        new NapReviewer({ provider: metered, prompts: REVIEW_PROMPTS, reportAfterLastStep: true }),
      maxSteps: 24,
      requests: () => 0,
      instruction: "Save your regex in /app/regex.txt",
      model: MODEL,
      onEvent: (event) => events.push(event),
    });

    expect(events.some((event) => event.type === "compaction.completed")).toBe(true);
    const sent = JSON.stringify(later[0]);
    expect(sent).toContain(compactionHistoryPath(events[0]?.sessionId ?? ""));
    expect(sent).not.toContain("not available in this sandbox");
  });

  it("hands every round the task machine's guard and a compactor", async () => {
    // The two things a Harbor task turn needs and a product turn must not get. Read off the request
    // itself, so a round built without either fails here rather than in a paid run.
    const seen: AgentTurnRequest[] = [];
    const reviewed: ReviewRequest[] = [];
    const scripted = new ScriptedLLMProvider([SOLVES, reviewing(true), FIXES, reviewing(false)]);
    await runTaskTurn({
      sandbox: sandbox(),
      context: new NapContextEngine(),
      memory: new NoopMemoryProvider(),
      provider: scripted,
      agentFor: (metered, steps) => {
        const agent = new NapAgentService({ provider: metered, budget: { maxSteps: steps } });
        return {
          runTurn: (request) => {
            seen.push(request);
            return agent.runTurn(request);
          },
        };
      },
      reviewerFor: (metered) => {
        const reviewer = new NapReviewer({
          provider: metered,
          prompts: REVIEW_PROMPTS,
          reportAfterLastStep: true,
        });
        return {
          review: (request) => {
            reviewed.push(request);
            return reviewer.review(request);
          },
        };
      },
      maxSteps: 10,
      requests: () => 0,
      instruction: "Save your regex in /app/regex.txt",
      model: MODEL,
    });

    expect(seen).toHaveLength(2);
    expect(reviewed.map((request) => request.machine)).toEqual(["task", "task"]);
    for (const request of seen) {
      expect(request.machine).toBe("task");
      expect(request.compactContext).toBeTypeOf("function");
    }
  });
});
