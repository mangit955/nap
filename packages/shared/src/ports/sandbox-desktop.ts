import { z } from "zod";
import type { Result } from "../result.ts";

export const DESKTOP_WIDTH = 1024;
export const DESKTOP_HEIGHT = 768;
const coordinate = z.tuple([
  z
    .int()
    .min(0)
    .max(DESKTOP_WIDTH - 1),
  z
    .int()
    .min(0)
    .max(DESKTOP_HEIGHT - 1),
]);
const region = z
  .tuple([
    z
      .int()
      .min(0)
      .max(DESKTOP_WIDTH - 1),
    z
      .int()
      .min(0)
      .max(DESKTOP_HEIGHT - 1),
    z.int().min(1).max(DESKTOP_WIDTH),
    z.int().min(1).max(DESKTOP_HEIGHT),
  ])
  .refine(
    ([left, top, right, bottom]) => right > left && bottom > top,
    "Region must have positive width and height.",
  );

/** Only observations and input. Lifecycle, credentials and recording are never model actions. */
export const DesktopActionSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("screenshot") }),
  z.strictObject({ action: z.literal("left_click"), coordinate }),
  z.strictObject({ action: z.literal("right_click"), coordinate }),
  z.strictObject({ action: z.literal("middle_click"), coordinate }),
  z.strictObject({ action: z.literal("double_click"), coordinate }),
  z.strictObject({ action: z.literal("triple_click"), coordinate }),
  z.strictObject({ action: z.literal("mouse_move"), coordinate }),
  z.strictObject({
    action: z.literal("left_click_drag"),
    start_coordinate: coordinate,
    coordinate,
  }),
  z.strictObject({ action: z.literal("left_mouse_down") }),
  z.strictObject({ action: z.literal("left_mouse_up") }),
  z.strictObject({ action: z.literal("cursor_position") }),
  z.strictObject({ action: z.literal("key"), text: z.string().min(1).max(100) }),
  z.strictObject({
    action: z.literal("hold_key"),
    text: z.string().min(1).max(100),
    duration: z.number().min(0.1).max(30),
  }),
  z.strictObject({ action: z.literal("type"), text: z.string().max(10000) }),
  z.strictObject({
    action: z.literal("scroll"),
    scroll_direction: z.enum(["up", "down", "left", "right"]),
    scroll_amount: z.int().min(1).max(100),
    coordinate: coordinate.optional(),
  }),
  z.strictObject({ action: z.literal("wait"), duration: z.number().min(0).max(30) }),
  z.strictObject({ action: z.literal("zoom"), region }),
  z.strictObject({ action: z.literal("read_dom") }),
  z.strictObject({ action: z.literal("console") }),
]);
export type DesktopAction = z.infer<typeof DesktopActionSchema>;
/** Actions that only look. Everything else is input, which needs a scope and the input lock. */
const OBSERVATIONS: ReadonlySet<DesktopAction["action"]> = new Set([
  "screenshot",
  "cursor_position",
  "read_dom",
  "console",
  "wait",
  "zoom",
]);
export function isDesktopInput(action: DesktopAction): boolean {
  return !OBSERVATIONS.has(action.action);
}
/**
 * How long a stretch of actions may take on the machine, in milliseconds: a fixed allowance for
 * the round trip, the input lock and the screenshot, plus each action's own worst case. Waits and
 * held keys last as long as they say; typing is one character per millisecond or two.
 */
export function desktopRunBudgetMs(actions: readonly DesktopAction[]): number {
  let budget = 20_000;
  for (const action of actions) {
    budget += 10_000;
    if (action.action === "wait" || action.action === "hold_key") budget += action.duration * 1000;
    if (action.action === "type") budget += action.text.length * 2;
  }
  return Math.min(budget, 300_000);
}
export type DesktopFrame = { bytes: Uint8Array; width: number; height: number };
export type DesktopObservation =
  | { kind: "none" }
  | { kind: "text"; text: string }
  | { kind: "cursor"; coordinate: [number, number] };
/**
 * `outdated`: the machine's desktop image is not the build this runtime drives, so nothing was
 * sent to it. Retrying never clears it; a machine from a republished template does.
 */
export type DesktopError = {
  code: "not_started" | "unavailable" | "cancelled" | "timeout" | "completion_unknown" | "outdated";
  message: string;
};
export type DesktopStart = {
  sandboxId: string;
  devServerUrl: string;
  signal?: AbortSignal | undefined;
};
export type DesktopRunRequest = {
  /** Run in order; a `screenshot` among them is a no-op, since one ends the stretch. */
  actions: DesktopAction[];
  /** Take a screenshot once every action has run. */
  screenshot: boolean;
  /** The page the desktop's browser shows, which says which desktop must be up to run. */
  devServerUrl: string;
};
/** A stretch of actions run in one round trip. */
export type DesktopRun = {
  /** One per action that ran, in order. */
  observations: DesktopObservation[];
  /** Why the action after the last observation failed; null when every action ran. */
  failure: DesktopError | null;
  /** Taken after the last action when asked for and nothing failed. */
  frame: DesktopFrame | null;
};

/** A project machine's desktop. Does not own the sandbox, turns, storage or authorization. */
export interface SandboxDesktop {
  start(options: DesktopStart): Promise<Result<{ width: number; height: number }, DesktopError>>;
  screenshot(sandboxId: string, signal?: AbortSignal): Promise<Result<DesktopFrame, DesktopError>>;
  act(
    sandboxId: string,
    action: DesktopAction,
    signal?: AbortSignal,
  ): Promise<Result<DesktopObservation, DesktopError>>;
  /**
   * A stretch of actions and, optionally, the screenshot after it, in one round trip. Fails as a
   * whole with `not_started`, having run nothing, when the desktop is not up on that page.
   */
  run(
    sandboxId: string,
    request: DesktopRunRequest,
    signal?: AbortSignal,
  ): Promise<Result<DesktopRun, DesktopError>>;
  /**
   * True when this process has already started that desktop, so `start` would answer at once.
   * Absent means unknown, which callers treat as not started.
   */
  isStarted?(request: Omit<DesktopStart, "signal">): boolean;
  /** Private owner-only transport data. Never persist or publish these credentials. */
  streamCredentials(
    sandboxId: string,
  ): Promise<Result<{ url: string; password: string }, DesktopError>>;
}
