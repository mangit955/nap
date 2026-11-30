import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SandboxManager } from "@nap/shared/ports/sandbox-manager";
import { describe, expect, it } from "vitest";
import { DESKTOP_BUILD } from "./desktop-build.ts";
import { DESKTOP_BUILD_FILE, DESKTOP_DRIVER, DesktopRequestSchema } from "./desktop-protocol.ts";
import { E2BSandboxDesktop, stretches } from "./e2b-sandbox-desktop.ts";
import { InMemorySandboxManager } from "./testing/in-memory-sandbox-manager.ts";
import { isolatedDesktop } from "./testing/isolated-desktop.ts";

const jpeg = readFileSync(
  new URL("../../../docs/assets/computer-use/panel-review/fixture-desktop.jpg", import.meta.url),
);
function fixture(replies: unknown[]) {
  const sandbox: SandboxManager = new InMemorySandboxManager();
  const calls: {
    sandboxId: string;
    command: string;
    timeoutMs: number | undefined;
    input: unknown;
  }[] = [];
  sandbox.exec = async (sandboxId, command, onOutput, options) => {
    expect(onOutput).toBeUndefined();
    const encoded = command.match(/'([A-Za-z0-9+/=]+)'$/)?.[1];
    calls.push({
      sandboxId,
      command,
      timeoutMs: options?.timeoutMs,
      input: encoded ? JSON.parse(Buffer.from(encoded, "base64").toString()) : null,
    });
    return {
      ok: true,
      value: { exitCode: 0, stdout: JSON.stringify(replies.shift()), stderr: "" },
    };
  };
  sandbox.getPreviewUrl = async (_id, port) => ({
    ok: true,
    value: `https://${port}-sandbox.e2b.test`,
  });
  const transport = new E2BSandboxDesktop({ sandbox });
  return { sandbox, calls, transport, desktop: isolatedDesktop(transport) };
}
const answer = (value: unknown) => ({ ok: true, value });

describe("E2B desktop through the existing exec port", () => {
  it("starts lazily with the project's exact loopback port", async () => {
    const f = fixture([answer({ width: 1024, height: 768 }), answer({ width: 1024, height: 768 })]);
    for (let i = 0; i < 2; i++)
      expect(
        await f.desktop.start({ sandboxId: "s", devServerUrl: "http://localhost:4321" }),
      ).toEqual(answer({ width: 1024, height: 768 }));
    expect(f.calls.map((c) => c.input)).toEqual([
      expect.objectContaining({ op: "start", port: 4321 }),
      expect.objectContaining({ op: "start", port: 4321 }),
    ]);
  });
  it.each([
    "https://example.com",
    "http://localhost:4321/path",
    "http://user:pass@localhost:4321",
    "http://other.localhost:4321",
  ])("refuses a non-project origin before effects: %s", async (devServerUrl) => {
    const f = fixture([]);
    expect(await f.desktop.start({ sandboxId: "s", devServerUrl })).toMatchObject({
      ok: false,
      error: { code: "unavailable" },
    });
    expect(f.calls).toHaveLength(0);
  });
  it("transfers real JPEG bytes and validates their declared dimensions", async () => {
    const f = fixture([answer({ width: 1024, height: 768, data: jpeg.toString("base64") })]);
    expect(await f.desktop.screenshot("s")).toEqual(
      answer({ width: 1024, height: 768, bytes: Uint8Array.from(jpeg) }),
    );
    expect(f.calls[0]?.input).toMatchObject({ op: "screenshot" });
  });
  it.each([
    answer({ width: 1024, height: 768, data: "bm90LWEtanBlZw==" }),
    answer({ width: 5000, height: 768, data: jpeg.toString("base64") }),
    { ok: true, value: "bad response" },
  ])("rejects malformed frames", async (reply) => {
    const f = fixture([reply]);
    expect(await f.desktop.screenshot("s")).toMatchObject({
      ok: false,
      error: { code: "unavailable" },
    });
  });
  it("carries typed text as encoded data without shell interpolation or output callbacks", async () => {
    const f = fixture([answer({ kind: "none" })]);
    const text = "secret ' \" $(touch /tmp/should-not-exist) `id`\nend";
    expect(await f.desktop.act("s", { action: "type", text })).toEqual(answer({ kind: "none" }));
    expect(f.calls[0]?.command).not.toContain(text);
    expect(f.calls[0]?.input).toMatchObject({ op: "act", action: { action: "type", text } });
  });
  it("returns bounded DOM/cursor observations and private read-only stream credentials", async () => {
    const f = fixture([
      answer({ kind: "text", text: "DOM" }),
      answer({ kind: "cursor", coordinate: [10, 20] }),
      answer({ password: "aB1cD2eF" }),
    ]);
    expect(await f.desktop.act("s", { action: "read_dom" })).toEqual(
      answer({ kind: "text", text: "DOM" }),
    );
    expect(await f.desktop.act("s", { action: "cursor_position" })).toEqual(
      answer({ kind: "cursor", coordinate: [10, 20] }),
    );
    expect(await f.desktop.streamCredentials("s")).toEqual(
      answer({ url: "wss://6080-sandbox.e2b.test/websockify", password: "aB1cD2eF" }),
    );
  });
  it("returns typed failure without leaking remote output", async () => {
    const f = fixture([]);
    f.sandbox.exec = async () => ({
      ok: true,
      value: { exitCode: 1, stdout: "", stderr: "private password" },
    });
    expect(await f.desktop.act("s", { action: "left_click", coordinate: [1, 2] })).toMatchObject({
      ok: false,
      error: { code: "completion_unknown" },
    });
    expect(JSON.stringify(await f.desktop.screenshot("s"))).not.toContain("private password");
  });
  it("does not dispatch aborted work", async () => {
    const f = fixture([]);
    const signal = AbortSignal.abort();
    expect(
      await f.desktop.start({ sandboxId: "s", devServerUrl: "http://localhost:5173", signal }),
    ).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(await f.desktop.act("s", { action: "wait", duration: 3 }, signal)).toMatchObject({
      ok: false,
      error: { code: "cancelled" },
    });
    expect(f.calls).toHaveLength(0);
  });
});

it("accepts the default HTTP port after URL normalization", async () => {
  const f = fixture([answer({ width: 1024, height: 768 })]);
  expect(
    await f.desktop.start({ sandboxId: "s", devServerUrl: "http://localhost:80" }),
  ).toMatchObject({ ok: true });
  expect(f.calls[0]?.input).toMatchObject({ op: "start", port: 80 });
});
it("preserves a typed driver failure even when its process exits nonzero", async () => {
  const f = fixture([]);
  f.sandbox.exec = async () => ({
    ok: true,
    value: {
      exitCode: 1,
      stdout: JSON.stringify({
        ok: false,
        error: { code: "not_started", message: "Desktop not started." },
      }),
      stderr: "",
    },
  });
  expect(await f.desktop.streamCredentials("s")).toMatchObject({
    ok: false,
    error: { code: "not_started" },
  });
});
it("cancels dispatched work by its own identity and discards a late success", async () => {
  const f = fixture([]);
  const controller = new AbortController();
  let finish: (() => void) | undefined;
  const calls: unknown[] = [];
  f.sandbox.exec = async (_id, command) => {
    const data = command.match(/'([A-Za-z0-9+/=]+)'$/)?.[1] ?? "";
    const request: unknown = JSON.parse(Buffer.from(data, "base64").toString());
    calls.push(request);
    if (calls.length === 1)
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
    else finish?.();
    return {
      ok: true,
      value: { exitCode: 0, stdout: JSON.stringify(answer({ kind: "none" })), stderr: "" },
    };
  };
  const result = f.desktop.act("s", { action: "wait", duration: 3 }, controller.signal);
  controller.abort();
  expect(await result).toMatchObject({ ok: false, error: { code: "cancelled" } });
  expect(calls).toEqual([
    expect.objectContaining({ op: "observe", id: expect.any(String) }),
    expect.objectContaining({ op: "cancel", id: expect.any(String) }),
  ]);
  const pair = DesktopRequestSchema.array().parse(calls);
  expect(pair[0]?.id).toBe(pair[1]?.id);
});

it.each(["scope", "sandbox", "protocol", "ordinary-ack"])(
  "rejects %s as a drain certificate",
  async (mismatch) => {
    const scopeId = crypto.randomUUID();
    const value = { protocol: 2, kind: "scope_drained", scopeId, sandboxId: "s" };
    const reply =
      mismatch === "ordinary-ack"
        ? { kind: "none" }
        : {
            ...value,
            ...(mismatch === "scope" ? { scopeId: crypto.randomUUID() } : {}),
            ...(mismatch === "sandbox" ? { sandboxId: "other" } : {}),
            ...(mismatch === "protocol" ? { protocol: 1 } : {}),
          };
    const f = fixture([answer(reply)]);
    expect((await f.transport.closeAndDrain({ sandboxId: "s", scopeId })).ok).toBe(false);
    expect(f.calls[0]?.input).toMatchObject({ op: "close_scope", scopeId, sandboxId: "s" });
  },
);
// Exactly what the bundled driver prints with no argument, before and after scoped input.
const protocol1 = {
  protocol: 1,
  operations: ["start", "act", "screenshot", "credentials", "cancel"],
};
const protocol2 = { protocol: 2, operations: ["start", "act", "close_scope", "observe"] };
it.each([
  ["a scoped driver", protocol2, "yes"],
  ["a driver from before scoped input", protocol1, "no"],
  ["a newer protocol without the drain", { protocol: 3, operations: ["act"] }, "no"],
  ["an unrecognised answer", { ok: true, value: { kind: "none" } }, "unknown"],
])("asks the driver's capabilities without input: %s", async (_name, reply, expected) => {
  const f = fixture([reply]);
  expect(await f.transport.supportsScopedInput({ sandboxId: "s" })).toBe(expected);
  expect(f.calls).toHaveLength(1);
  expect(f.calls[0]?.sandboxId).toBe("s");
  expect(f.calls[0]?.input).toBeNull();
  expect(f.calls[0]?.command).toMatch(/node \/usr\/local\/lib\/nap-desktop\/driver\.mjs$/);
});
it("cannot say when the machine cannot be asked", async () => {
  const f = fixture([]);
  f.sandbox.exec = async () => ({
    ok: false,
    error: { code: "unavailable", message: "gone" },
  });
  expect(await f.transport.supportsScopedInput({ sandboxId: "s" })).toBe("unknown");
});

describe("a machine whose desktop image is not this build", () => {
  // What the gate in front of every driver command answers when the image's build differs.
  const outdatedExit = (f: ReturnType<typeof fixture>) => {
    f.sandbox.exec = async (sandboxId, command) => {
      f.calls.push({ sandboxId, command, timeoutMs: undefined, input: null });
      return { ok: true, value: { exitCode: 86, stdout: "", stderr: "" } };
    };
  };
  it("checks the image's build before every driver command", async () => {
    const f = fixture([
      answer({ width: 1024, height: 768 }),
      answer({ kind: "none" }),
      protocol2,
      answer({ kind: "none" }),
    ]);
    await f.desktop.start({ sandboxId: "s", devServerUrl: "http://localhost:5173" });
    await f.desktop.act("s", { action: "left_click", coordinate: [1, 2] });
    await f.transport.supportsScopedInput({ sandboxId: "s" });
    const controller = new AbortController();
    const waiting = f.desktop.act("s", { action: "wait", duration: 3 }, controller.signal);
    controller.abort();
    await waiting;
    const gate = `[ "$(cat ${DESKTOP_BUILD_FILE} 2>/dev/null)" = ${DESKTOP_BUILD} ] || exit 86; `;
    expect(f.calls.length).toBeGreaterThanOrEqual(5);
    for (const call of f.calls) expect(call.command.startsWith(gate)).toBe(true);
  });
  it("refuses start with a typed reason instead of running an older driver", async () => {
    const f = fixture([]);
    outdatedExit(f);
    expect(
      await f.desktop.start({ sandboxId: "s", devServerUrl: "http://localhost:5173" }),
    ).toMatchObject({ ok: false, error: { code: "outdated" } });
  });
  it("says nothing was sent rather than that input completion is unknown", async () => {
    const f = fixture([]);
    outdatedExit(f);
    expect(await f.desktop.act("s", { action: "left_click", coordinate: [1, 2] })).toMatchObject({
      ok: false,
      error: { code: "outdated" },
    });
  });
  it("gives such a machine no scoped input", async () => {
    const f = fixture([]);
    outdatedExit(f);
    expect(await f.transport.supportsScopedInput({ sandboxId: "s" })).toBe("no");
  });
  it.each([
    ["matches", DESKTOP_BUILD, 0],
    ["differs", "0".repeat(64), 86],
    ["is missing", undefined, 86],
  ])(
    "runs the driver under a real shell only when the image's build %s",
    async (_name, stamp, exit) => {
      const f = fixture([answer({ width: 1024, height: 768 })]);
      await f.desktop.start({ sandboxId: "s", devServerUrl: "http://localhost:5173" });
      const directory = mkdtempSync(join(tmpdir(), "nap-desktop-gate-"));
      try {
        const buildFile = join(directory, "build");
        if (stamp !== undefined) writeFileSync(buildFile, `${stamp}\n`);
        const driver = join(directory, "driver.mjs");
        writeFileSync(driver, "process.exit(0);\n");
        const command = (f.calls[0]?.command ?? "")
          .replace(DESKTOP_BUILD_FILE, buildFile)
          .replace(DESKTOP_DRIVER, driver);
        // The sandbox's /bin/sh is dash, so the gate may use nothing bash alone understands.
        expect(spawnSync("sh", ["-c", command]).status).toBe(exit);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );
});

describe("a stretch of actions in one round trip", () => {
  const page = "http://localhost:5173";
  const click = { action: "left_click" as const, coordinate: [10, 20] as [number, number] };
  it("sends the actions, the scope and the page's port in one command, with its screenshot", async () => {
    const f = fixture([
      answer({
        observations: [{ kind: "none" }, { kind: "cursor", coordinate: [10, 20] }],
        failure: null,
        image: { width: 1024, height: 768, data: jpeg.toString("base64") },
      }),
    ]);
    const result = await f.desktop.run(
      "s",
      { actions: [click, { action: "cursor_position" }], screenshot: true, devServerUrl: page },
      undefined,
    );
    expect(result).toEqual(
      answer({
        observations: [{ kind: "none" }, { kind: "cursor", coordinate: [10, 20] }],
        failure: null,
        frame: { width: 1024, height: 768, bytes: Uint8Array.from(jpeg) },
      }),
    );
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]?.input).toMatchObject({
      op: "run",
      port: 5173,
      screenshot: true,
      scopeId: expect.any(String),
      actions: [click, { action: "cursor_position" }],
    });
    // Its deadline is the stretch's own, not the single action's, and the provider's outlasts it
    // rather than cutting it off at the minute it otherwise allows.
    expect(f.calls[0]?.command).toContain("--kill-after=2 40s");
    expect(f.calls[0]?.timeoutMs).toBeGreaterThan(42_000);
  });

  it("runs a stretch that only looks without a scope", async () => {
    const f = fixture([answer({ observations: [{ kind: "none" }], failure: null, image: null })]);
    await f.transport.run({
      sandboxId: "s",
      actions: [{ action: "wait", duration: 1 }],
      screenshot: false,
      devServerUrl: page,
    });
    expect(f.calls[0]?.input).not.toHaveProperty("scopeId");
  });

  it("refuses input without a scope before sending anything", async () => {
    const f = fixture([]);
    expect(
      await f.transport.run({
        sandboxId: "s",
        actions: [click],
        screenshot: true,
        devServerUrl: page,
      }),
    ).toMatchObject({ ok: false, error: { code: "unavailable" } });
    expect(f.calls).toHaveLength(0);
  });

  it("passes on a desktop that is not up, which ran nothing", async () => {
    const f = fixture([
      { ok: false, error: { code: "not_started", message: "Desktop not started." } },
    ]);
    expect(
      await f.desktop.run("s", { actions: [click], screenshot: true, devServerUrl: page }),
    ).toEqual({ ok: false, error: { code: "not_started", message: "Desktop not started." } });
  });

  it("calls a lost reply or a failed input action unknown, and a failed look unavailable", async () => {
    const lost = fixture([{ ok: false, error: { code: "unavailable", message: "x" } }]);
    expect(
      await lost.desktop.run("s", { actions: [click], screenshot: true, devServerUrl: page }),
    ).toMatchObject({ ok: false, error: { code: "completion_unknown" } });
    const failed = fixture([
      answer({
        observations: [{ kind: "none" }],
        failure: { code: "unavailable", message: "Desktop action failed." },
        image: null,
      }),
    ]);
    expect(
      await failed.desktop.run("s", {
        actions: [{ action: "wait", duration: 0 }, click],
        screenshot: true,
        devServerUrl: page,
      }),
    ).toMatchObject({
      ok: true,
      value: { observations: [{ kind: "none" }], failure: { code: "completion_unknown" } },
    });
    const looked = fixture([
      answer({
        observations: [],
        failure: { code: "unavailable", message: "Desktop action failed." },
        image: null,
      }),
    ]);
    expect(
      await looked.desktop.run("s", {
        actions: [{ action: "read_dom" }],
        screenshot: true,
        devServerUrl: page,
      }),
    ).toMatchObject({ ok: true, value: { failure: { code: "unavailable" }, frame: null } });
  });

  it("splits text too long for one process argument, screenshotting only after the last piece", async () => {
    const text = "\u0001".repeat(9000);
    const f = fixture([
      answer({ observations: [{ kind: "none" }], failure: null, image: null }),
      answer({
        observations: [{ kind: "none" }],
        failure: null,
        image: { width: 1024, height: 768, data: jpeg.toString("base64") },
      }),
    ]);
    const result = await f.desktop.run("s", {
      actions: [
        { action: "type", text },
        { action: "type", text },
      ],
      screenshot: true,
      devServerUrl: page,
    });
    expect(result).toMatchObject({ ok: true, value: { observations: [{}, {}], failure: null } });
    expect(f.calls.map((call) => (call.input as { screenshot: boolean }).screenshot)).toEqual([
      false,
      true,
    ]);
    for (const call of f.calls) expect(call.command.length).toBeLessThan(131_072);
  });

  it("packs pieces greedily under the limit", () => {
    expect(stretches([1, 2, 3, 4], (items) => items.length * 40_000)).toEqual([
      [1, 2],
      [3, 4],
    ]);
    expect(stretches([], () => 0)).toEqual([[]]);
  });
});

it("gives the provider a deadline past its one-minute default for a stretch that needs it", async () => {
  const f = fixture([answer({ observations: [], failure: null, image: null })]);
  await f.desktop.run("s", {
    actions: [
      { action: "left_click", coordinate: [1, 1] },
      { action: "wait", duration: 30 },
      { action: "wait", duration: 30 },
    ],
    screenshot: false,
    devServerUrl: "http://localhost:5173",
  });
  // 20 s of allowance, 10 s per action and the 60 s of waits: the driver's own deadline.
  expect(f.calls[0]?.command).toContain("--kill-after=2 110s");
  expect(f.calls[0]?.timeoutMs).toBeGreaterThan(110_000);
});
