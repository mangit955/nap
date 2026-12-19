import { describe, expect, it } from "vitest";
import {
  failure,
  noSuchContainer,
  parseJson,
  processMessage,
  runProcess,
  success,
} from "./computer-local-process.ts";

// The local Docker sandbox runs every Docker and build command through `runProcess`, and reads
// a failure's reason to tell a cancellation from a broken Docker. These hold what it answers for
// each way a process can end, on plain `sh` so no Docker is needed.
describe("runProcess", () => {
  it("answers a finished process with its exit code and whole output, and feeds it its input", async () => {
    const seen: string[] = [];
    const outcome = await runProcess("sh", ["-c", "cat; printf err >&2; exit 3"], {
      input: Buffer.from("hello"),
      onStdout: (data) => seen.push(data),
    });

    expect(outcome).toEqual({ status: "completed", exitCode: 3, stdout: "hello", stderr: "err" });
    expect(seen.join("")).toBe("hello");
  });

  it("stops a process whose output passes its cap and keeps only the bytes under it", async () => {
    const outcome = await runProcess("sh", ["-c", "printf 0123456789; sleep 5"], {
      maxStdoutBytes: 4,
    });

    expect(outcome).toEqual({
      status: "failed",
      reason: "overflow",
      message: "stdout exceeded its limit.",
      stdout: "0123",
      stderr: "",
    });
  });

  it("stops a process that outlives its deadline", async () => {
    const started = Date.now();
    const outcome = await runProcess("sh", ["-c", "sleep 5"], { timeoutMs: 100 });

    expect(outcome).toMatchObject({ status: "failed", reason: "timeout" });
    expect(Date.now() - started).toBeLessThan(4_000);
  });

  it("never starts a process whose signal is already aborted", async () => {
    let spawned = false;
    const outcome = await runProcess("sh", ["-c", "exit 0"], {
      signal: AbortSignal.abort(),
      onSpawn: () => {
        spawned = true;
      },
    });

    expect(outcome).toMatchObject({ status: "failed", reason: "cancelled" });
    expect(spawned).toBe(false);
  });

  it("stops a running process when its signal aborts", async () => {
    const controller = new AbortController();
    const running = runProcess("sh", ["-c", "sleep 5"], { signal: controller.signal });
    setTimeout(() => controller.abort(), 50);

    await expect(running).resolves.toMatchObject({
      status: "failed",
      reason: "cancelled",
      message: "Process cancelled.",
    });
  });

  it("answers an executable that cannot start as a spawn failure", async () => {
    const outcome = await runProcess("nap-no-such-executable-for-this-test", []);

    expect(outcome).toMatchObject({ status: "failed", reason: "spawn" });
  });

  it("answers a command spawn refuses outright as a spawn failure, without throwing", async () => {
    // Node throws from `spawn` itself, before any child exists, for a name it cannot pass to the
    // OS; that is a different path from a child that fails to start.
    const outcome = await runProcess("sh\0", []);

    expect(outcome).toMatchObject({ status: "failed", reason: "spawn", stdout: "", stderr: "" });
  });
});

describe("the helpers beside it", () => {
  it("say what a process outcome means in one line", () => {
    expect(
      processMessage({ status: "completed", exitCode: 2, stdout: "", stderr: "  boom\n" }),
    ).toBe("boom");
    expect(processMessage({ status: "completed", exitCode: 2, stdout: "", stderr: "" })).toBe(
      "exit 2",
    );
    expect(
      processMessage({
        status: "failed",
        reason: "timeout",
        message: "Process exceeded 5 ms.",
        stdout: "",
        stderr: "",
      }),
    ).toBe("Process exceeded 5 ms.");
  });

  it("recognise Docker's answer for a container that is already gone", () => {
    const gone = {
      status: "completed" as const,
      exitCode: 1,
      stdout: "",
      stderr: "Error: No such container: abc",
    };
    expect(noSuchContainer(gone)).toBe(true);
    expect(noSuchContainer({ ...gone, stderr: "permission denied" })).toBe(false);
  });

  it("parse JSON without throwing, and build results", () => {
    expect(parseJson('{"a":1}')).toEqual({ a: 1 });
    expect(parseJson("not json")).toBeUndefined();
    expect(success(5)).toEqual({ ok: true, value: 5 });
    expect(failure("timeout", "late")).toEqual({
      ok: false,
      error: { code: "timeout", message: "late" },
    });
  });
});
