import {
  type DesktopInputTransport,
  type ScopeDrainProof,
  ScopeDrainProofSchema,
  type ScopedDesktopAction,
} from "@nap/shared/ports/desktop-input-transport";
import {
  type DesktopError,
  type DesktopFrame,
  type DesktopObservation,
  type DesktopRun,
  type DesktopStart,
  desktopRunBudgetMs,
  isDesktopInput,
} from "@nap/shared/ports/sandbox-desktop";
import type { SandboxManager } from "@nap/shared/ports/sandbox-manager";
import type {
  RecordedVideo,
  SandboxRecording,
  SandboxRecordings,
} from "@nap/shared/ports/sandbox-recordings";
import type { Result } from "@nap/shared/result";
import { z } from "zod";
import { DESKTOP_BUILD } from "./desktop-build.ts";
import {
  DESKTOP_BUILD_FILE,
  DESKTOP_DRIVER,
  DESKTOP_REQUEST_MAX_BASE64_CHARS,
  DESKTOP_STREAM_PORT,
  DesktopCapabilitiesSchema,
  DesktopImageSchema,
  DesktopObservationSchema,
  DesktopPasswordSchema,
  DesktopReplySchema,
  type DesktopRequest,
  DesktopRequestSchema,
  DesktopRunSchema,
  DesktopSizeSchema,
  RecordingEmptySchema,
  RecordingTimestampSchema,
  RecordingVideoSchema,
} from "./desktop-protocol.ts";

const unavailable: DesktopError = {
  code: "unavailable",
  message: "Nap's computer is unavailable.",
};
const cancelled: DesktopError = { code: "cancelled", message: "Desktop operation cancelled." };
const outdated: DesktopError = {
  code: "outdated",
  message:
    "Nap's computer is unavailable in this workspace: its desktop image does not match this version of Nap. Nothing was sent, and retrying will not help.",
};
/**
 * Prefixes every driver command, so a machine built from another template build never runs its
 * driver against this code — whether the published template was not rebuilt before a deploy,
 * or the machine predates the last rebuild. POSIX only: the sandbox's /bin/sh is dash.
 */
const OUTDATED_EXIT = 86;
const BUILD_GATE = `[ "$(cat ${DESKTOP_BUILD_FILE} 2>/dev/null)" = ${DESKTOP_BUILD} ] || exit ${OUTDATED_EXIT}; `;

/** Thirty-two observations of 30,000 characters, JSON-escaped, beside a screenshot. */
const STDOUT_LIMIT: Partial<Record<DesktopRequest["op"], number>> = {
  recording_finish: 21_400_000,
  run: 8_000_000,
};

/** The port of the page the desktop's browser shows. Only a loopback HTTP origin is accepted. */
function pagePort(devServerUrl: string): number | null {
  try {
    const url = new URL(devServerUrl);
    const port = Number(url.port || "80");
    if (
      url.protocol !== "http:" ||
      !["localhost", "127.0.0.1"].includes(url.hostname) ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash ||
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535
    )
      return null;
    return port;
  } catch {
    return null;
  }
}

function jpegFrame(image: { data: string; width: number; height: number }): DesktopFrame | null {
  const bytes = Buffer.from(image.data, "base64");
  if (
    bytes[0] !== 0xff ||
    bytes[1] !== 0xd8 ||
    bytes[2] !== 0xff ||
    bytes.at(-2) !== 0xff ||
    bytes.at(-1) !== 0xd9
  )
    return null;
  return { bytes: Uint8Array.from(bytes), width: image.width, height: image.height };
}

const encodedLength = (request: unknown) =>
  Math.ceil(Buffer.byteLength(JSON.stringify(request)) / 3) * 4;

/**
 * Consecutive pieces of `actions`, each as long as fits in one request. An action too long to
 * share one goes alone; the schema keeps any single action inside the limit.
 */
export function stretches<T>(actions: readonly T[], size: (actions: T[]) => number): T[][] {
  const pieces: T[][] = [[]];
  for (const action of actions) {
    const current = pieces.at(-1) ?? [];
    if (current.length > 0 && size([...current, action]) > DESKTOP_REQUEST_MAX_BASE64_CHARS)
      pieces.push([action]);
    else current.push(action);
  }
  return pieces;
}

/** Keeps process commands and private transport data behind the existing sandbox exec port. */
export class E2BSandboxDesktop implements DesktopInputTransport, SandboxRecordings {
  readonly #sandbox: SandboxManager;
  constructor(options: { sandbox: SandboxManager }) {
    this.#sandbox = options.sandbox;
  }

  async start(
    options: DesktopStart,
  ): Promise<Result<{ width: number; height: number }, DesktopError>> {
    const port = pagePort(options.devServerUrl);
    if (port === null) return { ok: false, error: unavailable };
    return this.#request(
      options.sandboxId,
      { id: crypto.randomUUID(), op: "start", port },
      DesktopSizeSchema,
      options.signal,
    );
  }

  async run(
    request: Parameters<DesktopInputTransport["run"]>[0],
  ): ReturnType<DesktopInputTransport["run"]> {
    const port = pagePort(request.devServerUrl);
    if (port === null) return { ok: false, error: unavailable };
    const input = request.actions.some(isDesktopInput);
    if (input && request.scopeId === undefined) return { ok: false, error: unavailable };
    const lost = (error: DesktopError): DesktopError =>
      // Refused before anything ran, so nothing is unknown about it.
      input && error.code !== "outdated" && error.code !== "not_started"
        ? { code: "completion_unknown", message: "Input completion is unknown." }
        : error;
    // One process argument holds at most 128 KiB, so a stretch of long text goes in pieces,
    // each under the same scope and lock, and only the last takes the screenshot.
    const chunks = stretches(request.actions, (actions) =>
      encodedLength({
        id: crypto.randomUUID(),
        op: "run",
        sandboxId: request.sandboxId,
        scopeId: request.scopeId,
        port,
        actions,
        screenshot: true,
      }),
    );
    const observations: DesktopObservation[] = [];
    for (const [index, actions] of chunks.entries()) {
      const last = index === chunks.length - 1;
      const result = await this.#request(
        request.sandboxId,
        DesktopRequestSchema.parse({
          id: crypto.randomUUID(),
          op: "run",
          sandboxId: request.sandboxId,
          ...(request.scopeId === undefined ? {} : { scopeId: request.scopeId }),
          port,
          actions,
          screenshot: last && request.screenshot,
        }),
        DesktopRunSchema,
        request.signal,
        desktopRunBudgetMs(actions),
      );
      if (!result.ok)
        return observations.length === 0
          ? { ok: false, error: lost(result.error) }
          : {
              ok: true,
              value: { observations, failure: lost(result.error), frame: null },
            };
      observations.push(...result.value.observations);
      const failure = result.value.failure;
      if (failure !== null) {
        const failed = actions[result.value.observations.length];
        return {
          ok: true,
          value: {
            observations,
            failure:
              failed && isDesktopInput(failed)
                ? { code: "completion_unknown", message: "Input completion is unknown." }
                : failure,
            frame: null,
          },
        };
      }
      if (last && result.value.image) {
        const frame = jpegFrame(result.value.image);
        if (!frame) return { ok: false, error: unavailable };
        return { ok: true, value: { observations, failure: null, frame } };
      }
    }
    return {
      ok: true,
      value: { observations, failure: null, frame: null } satisfies DesktopRun,
    };
  }

  async screenshot(
    sandboxId: string,
    signal?: AbortSignal,
  ): Promise<Result<DesktopFrame, DesktopError>> {
    const result = await this.#request(
      sandboxId,
      { id: crypto.randomUUID(), op: "screenshot" },
      DesktopImageSchema,
      signal,
    );
    if (!result.ok) return result;
    const frame = jpegFrame(result.value);
    return frame ? { ok: true, value: frame } : { ok: false, error: unavailable };
  }

  async supportsScopedInput(
    request: Parameters<DesktopInputTransport["supportsScopedInput"]>[0],
  ): ReturnType<DesktopInputTransport["supportsScopedInput"]> {
    try {
      const result = await this.#sandbox.exec(
        request.sandboxId,
        `${BUILD_GATE}timeout --signal=TERM --kill-after=2 10s node ${DESKTOP_DRIVER}`,
        undefined,
        request.signal ? { signal: request.signal } : undefined,
      );
      if (result.ok && result.value.exitCode === OUTDATED_EXIT) return "no";
      if (!result.ok || result.value.exitCode !== 0 || result.value.stdout.length > 4096)
        return "unknown";
      const capabilities = DesktopCapabilitiesSchema.safeParse(JSON.parse(result.value.stdout));
      if (!capabilities.success) return "unknown";
      return capabilities.data.protocol >= 2 &&
        ["act", "close_scope"].every((op) => capabilities.data.operations.includes(op))
        ? "yes"
        : "no";
    } catch {
      return "unknown";
    }
  }

  async act(request: ScopedDesktopAction): Promise<Result<DesktopObservation, DesktopError>> {
    const result = await this.#request(
      request.sandboxId,
      DesktopRequestSchema.parse({
        id: crypto.randomUUID(),
        op: "act",
        scopeId: request.scopeId,
        sandboxId: request.sandboxId,
        action: request.action,
      }),
      DesktopObservationSchema,
      request.signal,
    );
    // Refused at the gate, the action never reached the machine.
    return result.ok || result.error.code === "outdated"
      ? result
      : {
          ok: false,
          error: { code: "completion_unknown", message: "Input completion is unknown." },
        };
  }

  async observe(
    request: Parameters<DesktopInputTransport["observe"]>[0],
  ): Promise<Result<DesktopObservation, DesktopError>> {
    return this.#request(
      request.sandboxId,
      DesktopRequestSchema.parse({
        id: crypto.randomUUID(),
        op: "observe",
        action: request.action,
      }),
      DesktopObservationSchema,
      request.signal,
    );
  }

  async closeAndDrain(
    request: Parameters<DesktopInputTransport["closeAndDrain"]>[0],
  ): Promise<Result<ScopeDrainProof, DesktopError>> {
    const result = await this.#request(
      request.sandboxId,
      {
        id: crypto.randomUUID(),
        op: "close_scope",
        scopeId: request.scopeId,
        sandboxId: request.sandboxId,
      },
      ScopeDrainProofSchema,
      request.signal,
    );
    if (!result.ok) return result;
    return result.value.scopeId === request.scopeId && result.value.sandboxId === request.sandboxId
      ? result
      : { ok: false, error: unavailable };
  }

  async streamCredentials(
    sandboxId: string,
  ): Promise<Result<{ url: string; password: string }, DesktopError>> {
    const result = await this.#request(
      sandboxId,
      { id: crypto.randomUUID(), op: "credentials" },
      DesktopPasswordSchema,
    );
    if (!result.ok) return result;
    const host = await this.#sandbox.getPreviewUrl(sandboxId, DESKTOP_STREAM_PORT);
    if (!host.ok) return { ok: false, error: unavailable };
    try {
      const url = new URL(host.value);
      if (url.protocol !== "https:" && url.protocol !== "http:")
        return { ok: false, error: unavailable };
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      url.pathname = "/websockify";
      url.search = "";
      url.hash = "";
      return { ok: true, value: { url: url.toString(), password: result.value.password } };
    } catch {
      return { ok: false, error: unavailable };
    }
  }

  async begin(
    options: SandboxRecording & { signal?: AbortSignal },
  ): Promise<Result<void, DesktopError>> {
    if (!z.uuid().safeParse(options.recordingId).success) return { ok: false, error: unavailable };
    const result = await this.#request(
      options.sandboxId,
      { id: crypto.randomUUID(), op: "recording_begin", recordingId: options.recordingId },
      RecordingEmptySchema,
      options.signal,
    );
    return result.ok ? { ok: true, value: undefined } : result;
  }
  async timestamp(recording: SandboxRecording): Promise<Result<number, DesktopError>> {
    if (!z.uuid().safeParse(recording.recordingId).success)
      return { ok: false, error: unavailable };
    const result = await this.#request(
      recording.sandboxId,
      { id: crypto.randomUUID(), op: "recording_timestamp", recordingId: recording.recordingId },
      RecordingTimestampSchema,
    );
    return result.ok ? { ok: true, value: result.value.timeMs } : result;
  }
  async finish(recording: SandboxRecording): Promise<Result<RecordedVideo, DesktopError>> {
    if (!z.uuid().safeParse(recording.recordingId).success)
      return { ok: false, error: unavailable };
    const result = await this.#request(
      recording.sandboxId,
      { id: crypto.randomUUID(), op: "recording_finish", recordingId: recording.recordingId },
      RecordingVideoSchema,
    );
    if (!result.ok) return result;
    const { data, ...metadata } = result.value;
    const bytes = Buffer.from(data, "base64");
    if (bytes.byteLength > 16_000_000 || bytes.toString("ascii", 4, 8) !== "ftyp")
      return { ok: false, error: unavailable };
    return { ok: true, value: { bytes: Uint8Array.from(bytes), ...metadata } };
  }
  async discard(recording: SandboxRecording): Promise<Result<void, DesktopError>> {
    if (!z.uuid().safeParse(recording.recordingId).success)
      return { ok: false, error: unavailable };
    const result = await this.#request(
      recording.sandboxId,
      { id: crypto.randomUUID(), op: "recording_discard", recordingId: recording.recordingId },
      RecordingEmptySchema,
    );
    return result.ok ? { ok: true, value: undefined } : result;
  }

  #command(request: DesktopRequest, budgetMs = 55_000): string {
    const data = Buffer.from(JSON.stringify(request)).toString("base64");
    const invoke = `node ${DESKTOP_DRIVER} '${data}'`;
    return `${BUILD_GATE}timeout --signal=TERM --kill-after=2 ${Math.ceil(budgetMs / 1000)}s ${invoke}`;
  }

  async #request<T>(
    sandboxId: string,
    request: DesktopRequest,
    schema: z.ZodType<T>,
    signal?: AbortSignal,
    budgetMs?: number,
  ): Promise<Result<T, DesktopError>> {
    if (signal?.aborted) return { ok: false, error: cancelled };
    let cleanup: Promise<unknown> | undefined;
    const abort = () => {
      cleanup = this.#sandbox
        .exec(sandboxId, this.#command({ op: "cancel", id: request.id }), undefined, {
          signal: AbortSignal.timeout(5000),
        })
        .catch(() => undefined);
    };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      const result = await this.#sandbox.exec(
        sandboxId,
        this.#command(request, budgetMs),
        undefined,
        // The provider's own deadline is a minute unless named, which a stretch of waits can pass;
        // it must outlast the driver's, so the driver's is the one that ends a command.
        { timeoutMs: (budgetMs ?? 55_000) + 10_000, ...(signal ? { signal } : {}) },
      );
      if (signal?.aborted) {
        await cleanup;
        return { ok: false, error: cancelled };
      }
      if (!result.ok)
        return {
          ok: false,
          error: {
            ...unavailable,
            code: result.error.code === "timeout" ? "timeout" : "unavailable",
          },
        };
      if (result.value.exitCode === OUTDATED_EXIT) return { ok: false, error: outdated };
      const failure: DesktopError = {
        ...unavailable,
        code: result.value.exitCode === 124 ? "timeout" : "unavailable",
      };
      if (result.value.stdout.length > (STDOUT_LIMIT[request.op] ?? 3_200_000))
        return { ok: false, error: failure };
      let json: unknown;
      try {
        json = JSON.parse(result.value.stdout);
      } catch {
        return { ok: false, error: failure };
      }
      const reply = DesktopReplySchema.safeParse(json);
      if (!reply.success) return { ok: false, error: failure };
      if (!reply.data.ok) return reply.data;
      if (result.value.exitCode !== 0) return { ok: false, error: failure };
      const value = schema.safeParse(reply.data.value);
      return value.success ? { ok: true, value: value.data } : { ok: false, error: unavailable };
    } catch {
      return {
        ok: false,
        error:
          request.op === "act" || (request.op === "run" && request.actions.some(isDesktopInput))
            ? { code: "completion_unknown", message: "Input completion is unknown." }
            : unavailable,
      };
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }
}
