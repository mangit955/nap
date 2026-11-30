import {
  DESKTOP_HEIGHT,
  DESKTOP_WIDTH,
  DesktopActionSchema,
} from "@nap/shared/ports/sandbox-desktop";
import { z } from "zod";

const identity = { id: z.uuid() };
const scoped = { scopeId: z.uuid(), sandboxId: z.string().min(1).max(256) };
export const DesktopRequestSchema = z.discriminatedUnion("op", [
  z.strictObject({ ...identity, op: z.literal("start"), port: z.int().min(1).max(65535) }),
  z.strictObject({ ...identity, ...scoped, op: z.literal("act"), action: DesktopActionSchema }),
  z.strictObject({ ...identity, ...scoped, op: z.literal("close_scope") }),
  z.strictObject({
    ...identity,
    op: z.literal("observe"),
    action: DesktopActionSchema.refine((action) =>
      ["read_dom", "console", "cursor_position", "zoom", "wait"].includes(action.action),
    ),
  }),
  z.strictObject({ ...identity, op: z.literal("screenshot") }),
  /**
   * A stretch of actions and the screenshot after it, in one process: each exec is a round trip
   * of a third of a second from the worker, which used to be paid per action. Input in it needs
   * `scopeId`, which the driver checks; the port names the desktop that must already be up.
   */
  z.strictObject({
    ...identity,
    op: z.literal("run"),
    sandboxId: scoped.sandboxId,
    scopeId: z.uuid().optional(),
    port: z.int().min(1).max(65535),
    actions: z.array(DesktopActionSchema).max(32),
    screenshot: z.boolean(),
  }),
  z.strictObject({ ...identity, op: z.literal("credentials") }),
  z.strictObject({ ...identity, op: z.literal("cancel") }),
  ...(
    ["recording_begin", "recording_timestamp", "recording_finish", "recording_discard"] as const
  ).map((op) => z.strictObject({ ...identity, op: z.literal(op), recordingId: z.uuid() })),
]);
export type DesktopRequest = z.infer<typeof DesktopRequestSchema>;
export const DesktopFailureSchema = z.strictObject({
  code: z.enum(["not_started", "unavailable", "cancelled", "timeout", "completion_unknown"]),
  message: z.string().max(300),
});
export const DesktopReplySchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), value: z.unknown() }),
  z.strictObject({ ok: z.literal(false), error: DesktopFailureSchema }),
]);
export const DesktopSizeSchema = z.strictObject({
  width: z.literal(DESKTOP_WIDTH),
  height: z.literal(DESKTOP_HEIGHT),
});
export const DesktopImageSchema = z.strictObject({
  width: z.int().min(1).max(DESKTOP_WIDTH),
  height: z.int().min(1).max(DESKTOP_HEIGHT),
  data: z
    .string()
    .min(4)
    .max(3_000_000)
    .refine(
      (data) => data.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(data),
      "Invalid base64 data.",
    ),
});
export const DesktopObservationSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("none") }),
  z.strictObject({ kind: z.literal("text"), text: z.string().max(120000) }),
  z.strictObject({
    kind: z.literal("cursor"),
    coordinate: z.tuple([
      z
        .int()
        .min(0)
        .max(DESKTOP_WIDTH - 1),
      z
        .int()
        .min(0)
        .max(DESKTOP_HEIGHT - 1),
    ]),
  }),
]);
export const DesktopRunSchema = z.strictObject({
  observations: z.array(DesktopObservationSchema).max(32),
  failure: DesktopFailureSchema.nullable(),
  image: DesktopImageSchema.nullable(),
});
export const DesktopPasswordSchema = z.strictObject({ password: z.string().min(8).max(32) });
/** What the driver prints with no argument. Loose, so every version ever shipped parses. */
export const DesktopCapabilitiesSchema = z.object({
  protocol: z.int(),
  operations: z.array(z.string()),
});
export const DESKTOP_STATE = "/home/user/.nap-desktop";
export const DESKTOP_DRIVER = "/usr/local/lib/nap-desktop/driver.mjs";
/** Holds the image's `DESKTOP_BUILD`, written when the template is built. */
export const DESKTOP_BUILD_FILE = "/usr/local/lib/nap-desktop/build";
/** The browser debugger: a Unix socket, never a TCP port. See docs/adr/0019. */
export const DESKTOP_CDP_SOCKET = `${DESKTOP_STATE}/cdp.sock`;
export const DESKTOP_STREAM_PORT = 6080;

export const RecordingTimestampSchema = z.strictObject({
  timeMs: z.int().nonnegative().max(605_000),
});
export const RecordingVideoSchema = z.strictObject({
  durationMs: z.int().positive().max(605_000),
  width: z.literal(1024),
  height: z.literal(768),
  data: z
    .string()
    .min(16)
    .max(21_333_336)
    .refine(
      (data) => data.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(data),
      "Invalid base64 data.",
    ),
});
export const RecordingEmptySchema = z.strictObject({ kind: z.literal("none") });

// JSON may escape each permitted text character to six bytes before base64 encoding.
export const DESKTOP_REQUEST_MAX_BASE64_CHARS = 100000;
