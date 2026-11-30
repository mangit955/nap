import { FakeSandboxDesktop } from "@nap/sandbox/testing/fake-sandbox-desktop";
import { InMemorySandboxManager } from "@nap/sandbox/testing/in-memory-sandbox-manager";
import { COMPUTER_IMAGES_HIGH_WATER, COMPUTER_IMAGES_KEPT } from "@nap/shared/computer-context";
import { NapEventSchema } from "@nap/shared/events";
import type { PendingEvent } from "@nap/shared/ports/event-store";
import type { DesktopAction } from "@nap/shared/ports/sandbox-desktop";
import { InMemoryObjectStore } from "@nap/storage/testing/in-memory-object-store";
import { describe, expect, it, vi } from "vitest";
import { NapAgentService } from "../agent-service.ts";
import { ScriptedLLMProvider } from "../testing/scripted-llm-provider.ts";
import { executeTool, type ToolContext } from "./execute.ts";

const sessionId = "2a3f8a24-6c1b-4e0e-9b6f-3a5c0a1d9e77";
const turnId = "7c9b1a52-8d3e-4f21-a0c4-1b2d3e4f5a6b";
function fixture() {
  const desktop = new FakeSandboxDesktop({
    bytes: new Uint8Array([255, 216, 255, 217]),
    width: 1024,
    height: 768,
  });
  const objects = new InMemoryObjectStore();
  const events: PendingEvent[] = [];
  const context: ToolContext = {
    sessionId,
    turnId,
    sandboxId: "sandbox",
    sandbox: new InMemorySandboxManager(),
    emit: (event) => events.push(event),
    computer: {
      desktop,
      objects,
      projectId: "project",
      devServerUrl: "http://localhost:5173",
      beforeStore: async () => {},
    },
  };
  return { desktop, objects, events, context };
}
const call = (actions: unknown[]) => ({ id: "screen", name: "computer", input: { actions } });

describe("computer tool", () => {
  it("executes a whole batch in order and stores one final JPEG before emitting its key", async () => {
    const { desktop, objects, events, context } = fixture();
    const actions: DesktopAction[] = [
      { action: "key", text: "ctrl+l" },
      { action: "type", text: "private typed value" },
      { action: "wait", duration: 3 },
      { action: "screenshot" },
    ];
    const journal: string[] = [];
    if (context.computer)
      context.computer.beforeStore = async () => {
        journal.push("durable");
      };
    const put = objects.put.bind(objects);
    vi.spyOn(objects, "put").mockImplementation(async (...args) => {
      const stored = await put(...args);
      journal.push("stored");
      return stored;
    });
    const emit = context.emit;
    context.emit = (event) => {
      if (event.type === "computer.screenshot") journal.push("screenshot");
      emit(event);
    };
    const result = await executeTool(call(actions), context);
    expect(journal).toEqual(["durable", "stored", "screenshot"]);
    expect(result.ok).toBe(true);
    expect(desktop.actions.map((entry) => entry.action)).toEqual(
      actions.filter((action) => action.action !== "screenshot"),
    );
    expect(desktop.screenshots).toEqual(["sandbox"]);
    expect(events.map((event) => event.type)).toEqual([
      "tool.call",
      "computer.status",
      "computer.status",
      "computer.screenshot",
      "tool.result",
    ]);
    const screenshot = events.find((event) => event.type === "computer.screenshot");
    expect(screenshot?.type).toBe("computer.screenshot");
    if (screenshot?.type !== "computer.screenshot") throw new Error("Missing screenshot");
    expect(await objects.get(screenshot.payload.key)).toEqual({
      ok: true,
      value: new Uint8Array([255, 216, 255, 217]),
    });
    expect(result.content).toContainEqual({
      type: "image",
      mediaType: "image/jpeg",
      data: "/9j/2Q==",
    });
    expect(JSON.stringify(events)).not.toContain("/9j/2Q==");
    expect(result.output).not.toContain("private typed value");
    for (const event of events)
      expect(NapEventSchema.safeParse({ ...event, seq: 1 }).success).toBe(true);
  });

  it("sends a model's CTRL+A to the desktop as select-all, not Ctrl+Shift+A", async () => {
    // Seen in the reliability run: CTRL+A reached xdotool as ctrl+A, which it reads as
    // Ctrl+Shift+A, so the field kept its old value and the next keystroke appended to it.
    const { desktop, context } = fixture();
    await executeTool(
      call([
        { action: "key", text: "CTRL+A" },
        { action: "hold_key", text: "Ctrl+V", duration: 0.1 },
        { action: "key", text: "Return" },
      ]),
      context,
    );
    expect(desktop.actions.map((entry) => entry.action)).toEqual([
      { action: "key", text: "CTRL+a" },
      { action: "hold_key", text: "Ctrl+v", duration: 0.1 },
      { action: "key", text: "Return" },
    ]);
  });

  it.each([
    [
      { action: "left_click", coordinate: [1, 2] },
      { action: "left_click", coordinate: [1024, 2] },
    ],
    [{ action: "javascript", text: "document.body.remove()" }],
    [],
    Array.from({ length: 33 }, () => ({ action: "screenshot" })),
  ])("rejects an invalid batch before starting the machine", async (...actions) => {
    const { desktop, events, context } = fixture();
    const result = await executeTool(
      call(actions.length === 1 && Array.isArray(actions[0]) ? actions[0] : actions),
      context,
    );
    expect(result.ok).toBe(false);
    expect(desktop.starts).toEqual([]);
    expect(desktop.screenshots).toEqual([]);
    expect(events.map((event) => event.type)).toEqual(["tool.call", "tool.result"]);
  });

  it("does not publish a screenshot when object storage refuses the upload", async () => {
    const { objects, events, context } = fixture();
    vi.spyOn(objects, "put").mockResolvedValue({
      ok: false,
      error: { code: "unavailable", message: "offline" },
    });
    const result = await executeTool(call([{ action: "screenshot" }]), context);
    expect(result.ok).toBe(false);
    expect(result.content).toBeUndefined();
    expect(events.some((event) => event.type === "computer.screenshot")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "tool.result", payload: { ok: false } });
  });

  it("stops a cancelled batch before the next action or screenshot", async () => {
    const { desktop, context } = fixture();
    const controller = new AbortController();
    const act = desktop.act.bind(desktop);
    vi.spyOn(desktop, "act").mockImplementation(async (...args) => {
      const result = await act(...args);
      controller.abort();
      return result;
    });
    const result = await executeTool(
      call([
        { action: "left_click", coordinate: [1, 2] },
        { action: "type", text: "later" },
      ]),
      { ...context, signal: controller.signal },
    );
    expect(result.ok).toBe(false);
    expect(desktop.actions).toHaveLength(1);
    expect(desktop.screenshots).toEqual([]);
  });

  it.each(["anthropic/claude-sonnet-5", "unknown-text-model"])(
    "gates model tools and image results for %s",
    async (model) => {
      const { desktop, context, events } = fixture();
      const provider = new ScriptedLLMProvider([
        [{ toolCalls: [call([{ action: "screenshot" }])] }, {}],
      ]);
      await new NapAgentService({ provider }).runTurn({
        sessionId,
        turnId,
        sandboxId: "sandbox",
        sandbox: context.sandbox,
        computer: context.computer,
        model,
        context: { systemPrompt: "Build", messages: [], estimatedTokens: 1 },
        onEvent: (event) => events.push(event),
      });
      const enabled = model === "anthropic/claude-sonnet-5";
      expect(provider.requests[0]?.tools.some((tool) => tool.name === "computer")).toBe(enabled);
      expect(desktop.screenshots).toHaveLength(enabled ? 1 : 0);
      const result = provider.requests[1]?.messages.at(-1);
      expect(JSON.stringify(result)).toContain(enabled ? '"type":"image"' : '"isError":true');
    },
  );
});

it("admits annotations only through a test-mode handler and keeps them in batch order", async () => {
  const { context, desktop } = fixture();
  const actions = [
    {
      action: "annotate",
      annotation: {
        type: "assertion",
        id: "sign-in",
        expectation: "Project list appears",
        result: "untested",
      },
    },
    { action: "left_click", coordinate: [100, 200] },
  ];
  expect((await executeTool(call(actions), context)).ok).toBe(false);
  expect(desktop.starts).toEqual([]);
  const annotate = vi.fn(async () => ({ ok: true as const, value: undefined }));
  const result = await executeTool(call(actions), {
    ...context,
    computer: { ...context.computer!, annotate },
  });
  expect(result.ok).toBe(true);
  expect(annotate).toHaveBeenCalledWith(actions[0]?.annotation);
  expect(desktop.actions).toHaveLength(1);
});

it("feeds back recent screenshots, cut in batches, and strips computer images supplied by history", async () => {
  const { context, events } = fixture();
  const provider = new ScriptedLLMProvider([
    [
      ...Array.from({ length: COMPUTER_IMAGES_HIGH_WATER + 3 }, (_, i) => ({
        toolCalls: [{ ...call([{ action: "screenshot" }]), id: `screen${i}` }],
      })),
      {},
    ],
  ]);
  await new NapAgentService({ provider }).runTurn({
    sessionId,
    turnId,
    sandboxId: "sandbox",
    sandbox: context.sandbox,
    computer: context.computer,
    model: "anthropic/claude-sonnet-5",
    context: {
      systemPrompt: "Build",
      messages: [
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "old", name: "computer", input: {} }],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              toolCallId: "old",
              content: [{ type: "image", mediaType: "image/jpeg", data: "old-frame" }],
              isError: false,
            },
          ],
        },
      ],
      estimatedTokens: 1,
    },
    onEvent: (event) => events.push(event),
  });
  expect(JSON.stringify(provider.requests[0]?.messages)).not.toContain("old-frame");
  for (const request of provider.requests) {
    const blocks = request.messages.flatMap((message) =>
      Array.isArray(message.content) ? message.content : [],
    );
    const calls = blocks.flatMap((block) => (block.type === "tool_use" ? [block.id] : []));
    const results = blocks.flatMap((block) =>
      block.type === "tool_result" ? [block.toolCallId] : [],
    );
    expect(results).toEqual(calls);
    expect(
      blocks.flatMap((block) =>
        block.type === "tool_result" && Array.isArray(block.content)
          ? block.content.filter((child) => child.type === "image")
          : [],
      ),
    ).toHaveLength(framesSentWith(provider.requests.indexOf(request)));
  }
});

/** Request n follows n screenshots: all of them up to the mark, then the newest few, refilling. */
function framesSentWith(screenshots: number): number {
  if (screenshots <= COMPUTER_IMAGES_HIGH_WATER) return screenshots;
  const gap = COMPUTER_IMAGES_HIGH_WATER - COMPUTER_IMAGES_KEPT + 1;
  return COMPUTER_IMAGES_KEPT + ((screenshots - COMPUTER_IMAGES_HIGH_WATER - 1) % gap);
}

it("checks test expectations before input and announces observations only after stored frames", async () => {
  const { context, desktop, events, objects } = fixture();
  const before = vi.fn(() => ({
    ok: false as const,
    error: { message: "Declare an expectation" },
  }));
  const observed = vi.fn();
  if (!context.computer) throw new Error("Missing computer");
  context.computer.beforeAction = before;
  context.computer.screenshotStored = observed;
  const denied = await executeTool(call([{ action: "left_click", coordinate: [1, 2] }]), context);
  expect(denied.ok).toBe(false);
  expect(desktop.actions).toEqual([]);
  expect(observed).not.toHaveBeenCalled();
  context.computer.beforeAction = () => ({ ok: true, value: undefined });
  vi.spyOn(objects, "put").mockResolvedValueOnce({
    ok: false,
    error: { code: "unavailable", message: "down" },
  });
  expect((await executeTool(call([{ action: "screenshot" }]), context)).ok).toBe(false);
  expect(observed).not.toHaveBeenCalled();
  await executeTool(call([{ action: "screenshot" }]), context);
  expect(observed).toHaveBeenCalledExactlyOnceWith("screen");
  expect(events.at(-2)?.type).toBe("computer.screenshot");
});

it.each(["success", "failure", "throw"] as const)(
  "reports physical action completion after %s dispatch while preserving the tool pair",
  async (outcome) => {
    const { context, desktop, events } = fixture();
    const afterAction = vi.fn();
    if (!context.computer) throw new Error("Missing computer");
    context.computer.afterAction = afterAction;
    const action: DesktopAction = { action: "left_click", coordinate: [1, 2] };
    vi.spyOn(desktop, "act").mockImplementation(async () => {
      expect(afterAction).not.toHaveBeenCalled();
      if (outcome === "throw") throw new Error("Transport lost after dispatch");
      return outcome === "success"
        ? { ok: true, value: { kind: "none" } }
        : { ok: false, error: { code: "timeout", message: "Completion unknown" } };
    });
    const result = await executeTool(call([action]), context);
    expect(result.ok).toBe(outcome === "success");
    expect(afterAction).toHaveBeenCalledExactlyOnceWith(action, outcome === "success");
    expect(events[0]?.type).toBe("tool.call");
    expect(events.at(-1)).toMatchObject({ type: "tool.result", payload: { ok: result.ok } });
  },
);

it("says which actions a stopped batch did not run, naming the assertions it never declared", async () => {
  // Seen in the reliability run: a refused verdict at the head of a batch silently dropped the next
  // assertion's declaration and its input, and the model later gave a verdict for an id that was
  // never recorded. Nothing after the refusal may run; the model has to be told so.
  const { context, desktop } = fixture();
  const seen: string[] = [];
  if (context.computer)
    context.computer.annotate = async (annotation) => {
      seen.push(annotation.type);
      return annotation.type === "assertion" && annotation.result === "passed"
        ? { ok: false, error: { message: "Perform the action and inspect a new screenshot." } }
        : { ok: true, value: undefined };
    };
  const result = await executeTool(
    call([
      {
        action: "annotate",
        annotation: { type: "assertion", id: "start", expectation: "Shown", result: "passed" },
      },
      {
        action: "annotate",
        annotation: {
          type: "assertion",
          id: "total",
          expectation: "Total $36",
          result: "untested",
        },
      },
      { action: "annotate", annotation: { type: "action", description: "Set quantity" } },
      { action: "left_click", coordinate: [10, 10] },
      { action: "type", text: "3" },
    ]),
    context,
  );
  expect(result.ok).toBe(false);
  expect(seen).toEqual(["assertion"]);
  expect(desktop.actions).toEqual([]);
  expect(result.output).toMatch(/^Perform the action and inspect a new screenshot\./);
  expect(result.output).toContain("Stopped at action 1 of 5; the 4 after it did not run");
  expect(result.output).toContain('the declaration of "total"');
  expect(result.output).toContain("left_click");
  expect(result.output).not.toContain("3");
});

describe("one round trip per stretch", () => {
  const click: DesktopAction = { action: "left_click", coordinate: [1, 2] };
  it("sends a whole call's actions and its screenshot to the desktop at once", async () => {
    const { desktop, context } = fixture();
    const run = vi.spyOn(desktop, "run");
    const result = await executeTool(
      call([
        click,
        { action: "type", text: "x" },
        { action: "wait", duration: 0 },
        { action: "screenshot" },
      ]),
      context,
    );
    expect(result.ok).toBe(true);
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0]?.[1]).toEqual({
      actions: [click, { action: "type", text: "x" }, { action: "wait", duration: 0 }],
      screenshot: true,
      devServerUrl: "http://localhost:5173",
    });
  });

  it("splits at annotations, so each is checked against the input before it", async () => {
    const { desktop, context } = fixture();
    const journal: string[] = [];
    if (!context.computer) throw new Error("Missing computer");
    context.computer.annotate = async (annotation) => {
      journal.push(`annotate ${annotation.type}`);
      return { ok: true, value: undefined };
    };
    const run = desktop.run.bind(desktop);
    vi.spyOn(desktop, "run").mockImplementation(async (id, request, signal) => {
      journal.push(`run ${request.actions.length}${request.screenshot ? " + screenshot" : ""}`);
      return run(id, request, signal);
    });
    const result = await executeTool(
      call([
        { action: "annotate", annotation: { type: "action", description: "first" } },
        click,
        click,
        { action: "annotate", annotation: { type: "action", description: "second" } },
        click,
        { action: "screenshot" },
      ]),
      context,
    );
    expect(result.ok).toBe(true);
    expect(journal).toEqual(["annotate action", "run 2", "annotate action", "run 1 + screenshot"]);
  });

  it("says the desktop is starting only when it really is", async () => {
    const { context, events } = fixture();
    await executeTool(call([{ action: "screenshot" }]), context);
    const first = events.filter((event) => event.type === "computer.status").length;
    await executeTool(call([{ action: "screenshot" }]), context);
    expect(first).toBe(2);
    expect(events.filter((event) => event.type === "computer.status")).toHaveLength(2);
  });

  it("starts a desktop that went away and looks again, without ever resending input", async () => {
    const { desktop, context, events } = fixture();
    await executeTool(call([{ action: "screenshot" }]), context);
    const gone = { ok: false as const, error: { code: "not_started" as const, message: "down" } };
    const start = vi.spyOn(desktop, "start");
    const run = vi.spyOn(desktop, "run").mockResolvedValueOnce(gone);
    const looked = await executeTool(call([{ action: "cursor_position" }]), context);
    expect(looked.ok).toBe(true);
    expect(run).toHaveBeenCalledTimes(2);
    expect(start).toHaveBeenCalledTimes(2);
    expect(events.filter((event) => event.type === "computer.status")).toHaveLength(4);

    run.mockClear();
    run.mockResolvedValueOnce(gone);
    const afterAction = vi.fn();
    if (context.computer) context.computer.afterAction = afterAction;
    const clicked = await executeTool(call([click, { action: "type", text: "x" }]), context);
    expect(clicked.ok).toBe(false);
    expect(clicked.output).toMatch(/started again\. Nothing from this step was sent/);
    expect(clicked.output).toMatch(/the 1 after it did not run: type/);
    expect(run).toHaveBeenCalledOnce();
    expect(desktop.actions.filter((entry) => entry.action.action === "left_click")).toEqual([]);
    // Refused input still spoils the app test's earlier evidence, as failed input does.
    expect(afterAction.mock.calls).toEqual([
      [click, false],
      [{ action: "type", text: "x" }, false],
    ]);
  });

  it("stops where a later piece found the desktop gone, keeping what ran before it", async () => {
    const { desktop, context } = fixture();
    const afterAction = vi.fn();
    if (context.computer) context.computer.afterAction = afterAction;
    const start = vi.spyOn(desktop, "start");
    vi.spyOn(desktop, "run").mockResolvedValueOnce({
      ok: true,
      value: {
        observations: [{ kind: "none" }],
        failure: { code: "not_started", message: "down" },
        frame: null,
      },
    });
    const result = await executeTool(call([click, { action: "type", text: "x" }]), context);
    expect(result.ok).toBe(false);
    expect(result.output).toMatch(/started again/);
    expect(afterAction.mock.calls).toEqual([
      [click, true],
      [{ action: "type", text: "x" }, false],
    ]);
    expect(start).toHaveBeenCalledTimes(2);
  });
});
