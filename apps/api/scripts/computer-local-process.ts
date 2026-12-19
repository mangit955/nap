/**
 * Running a host process for the local Docker sandbox, with byte caps and a deadline, and the
 * result helpers every part of it answers with. Apart from `computer-local-sandbox.ts` so the
 * manager can be read whole.
 */

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { SandboxError } from "@nap/shared/ports/sandbox-manager";
import type { Result } from "@nap/shared/result";

export const ADMIN_TIMEOUT_MS = 30_000;
const PROCESS_DRAIN_MS = 3_000;
export const MAX_ADMIN_STDOUT_BYTES = 22_000_000;
export const MAX_ADMIN_STDERR_BYTES = 2_000_000;

type ProcessFailureReason = "cancelled" | "overflow" | "spawn" | "timeout";
export type ProcessOutcome =
  | { status: "completed"; exitCode: number; stdout: string; stderr: string }
  | {
      status: "failed";
      reason: ProcessFailureReason;
      message: string;
      stdout: string;
      stderr: string;
    };

export type ProcessOptions = {
  cwd?: string;
  input?: Buffer;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
  onSpawn?: (child: ChildProcessWithoutNullStreams) => void;
  onStdout?: (data: string) => void;
  onStderr?: (data: string) => void;
  signal?: AbortSignal;
  timeoutMs?: number;
};

export function success<T>(value: T): Result<T, SandboxError> {
  return { ok: true, value };
}

export function failure(code: SandboxError["code"], message: string): Result<never, SandboxError> {
  return { ok: false, error: { code, message } };
}

export function processMessage(outcome: ProcessOutcome): string {
  if (outcome.status === "completed") return outcome.stderr.trim() || `exit ${outcome.exitCode}`;
  return outcome.message;
}

export function runProcess(
  executable: string,
  args: readonly string[],
  options: ProcessOptions = {},
): Promise<ProcessOutcome> {
  if (options.signal?.aborted) {
    return Promise.resolve({
      status: "failed",
      reason: "cancelled",
      message: "Process cancelled before startup.",
      stdout: "",
      stderr: "",
    });
  }

  return new Promise((resolveProcess) => {
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    const stdout: string[] = [];
    const stderr: string[] = [];
    const maxStdout = options.maxStdoutBytes ?? MAX_ADMIN_STDOUT_BYTES;
    const maxStderr = options.maxStderrBytes ?? MAX_ADMIN_STDERR_BYTES;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let failureState: { reason: ProcessFailureReason; message: string } | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let forceTimer: ReturnType<typeof setTimeout> | undefined;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let child: ChildProcessWithoutNullStreams;

    const clearTimers = () => {
      if (killTimer !== undefined) clearTimeout(killTimer);
      if (forceTimer !== undefined) clearTimeout(forceTimer);
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
    };
    const complete = (exitCode: number) => {
      if (settled) return;
      settled = true;
      clearTimers();
      options.signal?.removeEventListener("abort", abort);
      const finalStdout = stdoutDecoder.end();
      const finalStderr = stderrDecoder.end();
      if (finalStdout) stdout.push(finalStdout);
      if (finalStderr) stderr.push(finalStderr);
      const output = { stdout: stdout.join(""), stderr: stderr.join("") };
      if (failureState !== undefined)
        resolveProcess({ status: "failed", ...failureState, ...output });
      else resolveProcess({ status: "completed", exitCode, ...output });
    };
    const stop = (reason: ProcessFailureReason, message: string) => {
      if (failureState !== undefined || settled) return;
      failureState = { reason, message };
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 1_000);
      forceTimer = setTimeout(() => complete(125), PROCESS_DRAIN_MS);
      killTimer.unref();
      forceTimer.unref();
    };
    const abort = () => stop("cancelled", "Process cancelled.");
    const consume = (stream: "stdout" | "stderr", chunk: Buffer) => {
      const current = stream === "stdout" ? stdoutBytes : stderrBytes;
      const limit = stream === "stdout" ? maxStdout : maxStderr;
      const remaining = Math.max(0, limit - current);
      const accepted = remaining === 0 ? Buffer.alloc(0) : chunk.subarray(0, remaining);
      const decoder = stream === "stdout" ? stdoutDecoder : stderrDecoder;
      const decoded = decoder.write(accepted);
      if (stream === "stdout") {
        stdoutBytes += accepted.byteLength;
        if (decoded) stdout.push(decoded);
      } else {
        stderrBytes += accepted.byteLength;
        if (decoded) stderr.push(decoded);
      }
      try {
        if (decoded) {
          if (stream === "stdout") options.onStdout?.(decoded);
          else options.onStderr?.(decoded);
        }
      } catch {
        stop("overflow", "Output consumer failed.");
        return;
      }
      if (accepted.byteLength !== chunk.byteLength)
        stop("overflow", `${stream} exceeded its limit.`);
    };

    try {
      child = spawn(executable, [...args], {
        stdio: ["pipe", "pipe", "pipe"],
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      });
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      resolveProcess({ status: "failed", reason: "spawn", message, stdout: "", stderr: "" });
      return;
    }
    options.onSpawn?.(child);
    child.stdout.on("data", (chunk: Buffer) => consume("stdout", chunk));
    child.stderr.on("data", (chunk: Buffer) => consume("stderr", chunk));
    child.stdin.once("error", (cause) => stop("spawn", cause.message));
    child.once("error", (cause) => stop("spawn", cause.message));
    child.once("close", (code) => complete(code ?? 125));
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.timeoutMs !== undefined) {
      timeoutTimer = setTimeout(
        () => stop("timeout", `Process exceeded ${options.timeoutMs} ms.`),
        options.timeoutMs,
      );
      timeoutTimer.unref();
    }
    try {
      if (options.input === undefined) child.stdin.end();
      else child.stdin.end(options.input);
    } catch (cause) {
      stop("spawn", cause instanceof Error ? cause.message : String(cause));
    }
  });
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function noSuchContainer(outcome: ProcessOutcome): boolean {
  const text = `${outcome.stdout}\n${outcome.stderr}`;
  return /no such (?:object|container)/i.test(text);
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}
