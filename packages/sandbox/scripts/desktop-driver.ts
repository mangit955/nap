/** Bundled into the sandbox image. All input arrives through the private typed command schema. */
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import {
  DESKTOP_HEIGHT,
  DESKTOP_WIDTH,
  DesktopActionSchema,
  type DesktopError,
  type DesktopObservation,
  isDesktopInput,
} from "@nap/shared/ports/sandbox-desktop";

import { observeDesktopPage } from "../src/desktop-cdp.ts";
import { runCdpMode } from "../src/desktop-cdp-bridge.ts";
import { type DesktopActionHost, performDesktopAction } from "../src/desktop-input.ts";
import { DesktopOperations } from "../src/desktop-operations.ts";
import { runDesktopProcess } from "../src/desktop-process.ts";
import {
  DESKTOP_REQUEST_MAX_BASE64_CHARS,
  DESKTOP_STATE,
  DesktopRequestSchema,
  DesktopSizeSchema,
} from "../src/desktop-protocol.ts";
import { DesktopRecorder } from "../src/desktop-recorder.ts";
import { RELEASE_PRESSED_INPUT } from "../src/desktop-release.ts";
import { DesktopScopes } from "../src/desktop-scopes.ts";

// The browser's debugger bridge and its readiness probe ship inside this same bundle, so
// the image carries one artifact. Neither shape can be mistaken for a base64 request.
if (process.argv[2] === "--cdp-bridge" || process.argv[2] === "--cdp-probe")
  process.exit(await runCdpMode(process.argv.slice(2)));
const encoded = process.argv[2];
if (!encoded) {
  console.log(
    JSON.stringify({
      protocol: 2,
      operations: [
        "start",
        "act",
        "close_scope",
        "observe",
        "screenshot",
        "run",
        "credentials",
        "cancel",
        "recording_begin",
        "recording_timestamp",
        "recording_finish",
        "recording_discard",
      ],
    }),
  );
  process.exit(0);
}
const controller = new AbortController();
let errorCode: DesktopError["code"] = "unavailable";
let operationId: string | undefined;
const operations = new DesktopOperations(`${DESKTOP_STATE}/ops`);
const signal = () => controller.abort();
let inputLock: number | undefined;
function run(
  program: string,
  args: readonly string[],
  options: { input?: string; signal?: AbortSignal; maxBytes?: number; inheritInput?: boolean } = {},
): Promise<Buffer> {
  const { inheritInput, ...processOptions } = options;
  return runDesktopProcess(program, args, {
    ...processOptions,
    inputFd: inheritInput ? inputLock : undefined,
  });
}
async function acquireInputLock(): Promise<void> {
  mkdirSync(DESKTOP_STATE, { recursive: true, mode: 0o700 });
  inputLock = openSync(`${DESKTOP_STATE}/action.lock`, "a", 0o600);
  // flock's descriptor 3 and this process refer to the same open file description.
  // Closing the driver cannot unlock an input descendant that still retains it.
  await run("flock", ["-x", "-w", "6", "3"], { inheritInput: true });
}
const scopes = new DesktopScopes(`${DESKTOP_STATE}/scopes`);
function startTicks(pid: number): string | undefined {
  try {
    return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]?.split(" ")[19];
  } catch {
    return undefined;
  }
}
/**
 * Whether the desktop the last start brought up is still there for this page, from what that
 * start recorded: the browser's identity and port, and the display's socket. Files only, so a
 * warm call pays nothing for it; only a start proves the browser answers. See start-desktop.sh.
 */
function desktopUp(port: number): boolean {
  try {
    const [pid, ticks, owned, extra] = readFileSync(`${DESKTOP_STATE}/chrome-owner`, "utf8")
      .trim()
      .split(" ");
    return (
      extra === undefined &&
      owned === String(port) &&
      ticks !== undefined &&
      startTicks(Number(pid)) === ticks &&
      existsSync("/tmp/.X11-unix/X99") &&
      existsSync(`${DESKTOP_STATE}/password`)
    );
  } catch {
    return false;
  }
}
async function captureScreen(signal: AbortSignal) {
  let width = DESKTOP_WIDTH;
  let height = DESKTOP_HEIGHT;
  const filters: string[] = [];
  const cropPath = `${DESKTOP_STATE}/zoom.json`;
  if (existsSync(cropPath)) {
    const region: unknown = JSON.parse(readFileSync(cropPath, "utf8"));
    rmSync(cropPath);
    const zoom = DesktopActionSchema.parse({ action: "zoom", region });
    if (zoom.action !== "zoom") throw new Error("Invalid crop.");
    const [x, y, right, bottom] = zoom.region;
    width = right - x;
    height = bottom - y;
    filters.push("-vf", `crop=${width}:${height}:${x}:${y}`);
  }
  const bytes = await run(
    "ffmpeg",
    [
      "-nostdin",
      "-loglevel",
      "error",
      "-f",
      "x11grab",
      "-video_size",
      "1024x768",
      "-i",
      ":99",
      ...filters,
      "-frames:v",
      "1",
      "-q:v",
      "3",
      "-f",
      "image2pipe",
      "-vcodec",
      "mjpeg",
      "pipe:1",
    ],
    { signal, maxBytes: 2_000_000 },
  );
  return { width, height, data: bytes.toString("base64") };
}
let reply: unknown;
try {
  if (encoded.length > DESKTOP_REQUEST_MAX_BASE64_CHARS || !/^[A-Za-z0-9+/=]+$/.test(encoded))
    throw new Error("Invalid command.");
  const request = DesktopRequestSchema.parse(JSON.parse(Buffer.from(encoded, "base64").toString()));
  process.on("SIGTERM", signal);
  process.on("SIGINT", signal);
  if (request.op === "close_scope") {
    // Revocation must precede lock acquisition, including a delayed original action.
    scopes.close(request.scopeId);
    await acquireInputLock();
    const prior = scopes.proof(request.scopeId, request.sandboxId);
    if (prior) reply = { ok: true, value: prior };
    else {
      await run("python3", ["-c", RELEASE_PRESSED_INPUT], { inheritInput: true });
      reply = { ok: true, value: scopes.drained(request.scopeId, request.sandboxId) };
    }
  } else if (request.op === "cancel") {
    const identity = operations.cancel(request.id);
    if (identity && startTicks(identity.pid) === identity.startTicks) {
      try {
        process.kill(identity.pid, "SIGTERM");
      } catch {
        /* The process may have completed after the identity check. */
      }
    }
    reply = { ok: true, value: { kind: "none" } };
  } else {
    // A stretch is input when any of its actions is. Input is checked against its scope under the
    // lock, exactly as a single act is.
    const inputScope =
      request.op === "act"
        ? request.scopeId
        : request.op === "run" && request.actions.some(isDesktopInput)
          ? request.scopeId
          : undefined;
    if (request.op === "run") {
      if (request.actions.some(isDesktopInput) && request.scopeId === undefined)
        throw new Error("Input needs a scope.");
      // Checked before the lock and before anything runs, so `not_started` always means
      // nothing was sent: the caller may start the desktop and send the stretch again.
      if (!desktopUp(request.port)) {
        errorCode = "not_started";
        throw new Error("Desktop not started.");
      }
    }
    if (inputScope !== undefined) {
      await acquireInputLock();
      if (scopes.closed(inputScope)) throw new Error("Input scope is closed.");
    }
    operationId = request.id;
    const ticks = startTicks(process.pid);
    if (!ticks) throw new Error("Cannot identify the desktop process.");
    if (!operations.claim(request.id, { pid: process.pid, startTicks: ticks })) {
      controller.abort();
      controller.signal.throwIfAborted();
    }
    const host: DesktopActionHost = {
      xdotool: async (args, options) => {
        if (inputScope !== undefined && args[0] === "keydown")
          scopes.hold(inputScope, args.slice(1).join("+"));
        return (
          await run("xdotool", args, { ...options, inheritInput: inputScope !== undefined })
        ).toString();
      },
      sleep: async (ms, abort) => {
        await delay(ms, undefined, abort ? { signal: abort } : undefined);
      },
      observe: (kind) => observeDesktopPage(kind, { signal: controller.signal }),
      zoom: async (region) => {
        writeFileSync(`${DESKTOP_STATE}/zoom.json`, JSON.stringify(region), { mode: 0o600 });
      },
    };
    let value: unknown;
    const recorder = new DesktopRecorder();
    // A child can close its pipes before a descriptor-holding descendant exits. Drop only our
    // reference, then acquire a fresh description before reporting success. Never explicitly
    // unlock the old description while descendants may use it.
    const settleInput = async (scopeId: string) => {
      if (inputLock === undefined) throw new Error("Input lock was not acquired.");
      closeSync(inputLock);
      inputLock = undefined;
      await acquireInputLock();
      if (scopes.closed(scopeId)) throw new Error("Input scope was revoked.");
    };
    switch (request.op) {
      case "recording_begin":
        await recorder.begin(request.recordingId, controller.signal);
        value = { kind: "none" };
        break;
      case "recording_timestamp":
        value = { timeMs: await recorder.timestamp(request.recordingId) };
        break;
      case "recording_finish": {
        const { bytes, ...metadata } = await recorder.finish(request.recordingId);
        value = { ...metadata, data: Buffer.from(bytes).toString("base64") };
        break;
      }
      case "recording_discard":
        await recorder.discard(request.recordingId);
        value = { kind: "none" };
        break;
      case "start":
        value = DesktopSizeSchema.parse(
          JSON.parse(
            (
              await run("bash", ["/usr/local/bin/nap-desktop-start", String(request.port)], {
                signal: controller.signal,
              })
            ).toString(),
          ),
        );
        break;
      case "observe":
      case "act":
        value = await performDesktopAction(request.action, host, controller.signal);
        if (request.op === "act") await settleInput(request.scopeId);
        break;
      case "run": {
        const observations: DesktopObservation[] = [];
        let failure: DesktopError | null = null;
        for (const action of request.actions) {
          try {
            // A scope closed while an earlier action ran (a wait, say) sends nothing more.
            if (isDesktopInput(action) && inputScope !== undefined && scopes.closed(inputScope))
              throw new Error("Input scope was revoked.");
            const observed = await performDesktopAction(action, host, controller.signal);
            if (isDesktopInput(action) && inputScope !== undefined) await settleInput(inputScope);
            // The tool keeps the first 30,000 characters of any text; the rest is never read.
            observations.push(
              observed.kind === "text"
                ? { ...observed, text: observed.text.slice(0, 30000) }
                : observed,
            );
          } catch {
            failure = {
              code: controller.signal.aborted ? "cancelled" : "unavailable",
              message: "Desktop action failed.",
            };
            break;
          }
        }
        let image: Awaited<ReturnType<typeof captureScreen>> | null = null;
        // A failed screenshot after input that ran is not input of unknown outcome: it is
        // reported after the last observation, where no action is.
        if (failure === null && request.screenshot)
          try {
            image = await captureScreen(controller.signal);
          } catch {
            failure = {
              code: controller.signal.aborted ? "cancelled" : "unavailable",
              message: "Desktop screenshot failed.",
            };
          }
        value = { observations, failure, image };
        break;
      }
      case "credentials":
        if (!existsSync(`${DESKTOP_STATE}/password`)) {
          errorCode = "not_started";
          throw new Error("Desktop not started.");
        }
        value = { password: readFileSync(`${DESKTOP_STATE}/password`, "utf8").trim() };
        break;
      case "screenshot":
        value = await captureScreen(controller.signal);
        break;
      default: {
        const exhaustive: never = request;
        throw new Error(String(exhaustive));
      }
    }
    controller.signal.throwIfAborted();
    reply = { ok: true, value };
  }
} catch {
  reply = {
    ok: false,
    error: {
      code: controller.signal.aborted ? "cancelled" : errorCode,
      message: controller.signal.aborted
        ? "Desktop operation cancelled."
        : "Desktop operation failed.",
    },
  };
  process.exitCode = 1;
} finally {
  if (operationId) operations.complete(operationId);
  if (inputLock !== undefined) closeSync(inputLock);
  process.removeListener("SIGTERM", signal);
  process.removeListener("SIGINT", signal);
}
console.log(JSON.stringify(reply));
