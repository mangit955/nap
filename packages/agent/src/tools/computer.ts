import type { ComputerAction } from "@nap/shared/computer";
import { computerScreenshotKey } from "@nap/shared/computer-artifacts";
import { normalizeKeyChord } from "@nap/shared/computer-key";
import { getLogger } from "@nap/shared/logging";
import {
  type DesktopAction,
  type DesktopFrame,
  isDesktopInput,
} from "@nap/shared/ports/sandbox-desktop";
import type { ToolContext, ToolOutcome } from "./context.ts";

/**
 * What a refused or failed action means for the rest of its batch, said in the result.
 *
 * A batch stops at its first refusal, and anything after it — often the next assertion's
 * declaration and the input meant to test it — never ran. Unsaid, a model carries on as if it
 * had: in the reliability run it gave verdicts for ids that were never recorded and left real
 * assertions untested (docs/computer-use-reliability.md). Typed text is never repeated here.
 */
function stoppedAt(actions: readonly ComputerAction[], index: number, output: string): string {
  const rest = actions.slice(index + 1).filter((action) => action.action !== "screenshot");
  if (rest.length === 0) return output;
  const names = rest.map((action) =>
    action.action === "annotate"
      ? action.annotation.type === "assertion"
        ? action.annotation.result === "untested"
          ? `the declaration of "${action.annotation.id}"`
          : `the verdict for "${action.annotation.id}"`
        : `the ${action.annotation.type} annotation`
      : action.action,
  );
  return `${output}\nStopped at action ${index + 1} of ${actions.length}; the ${rest.length} after it did not run: ${names.join(", ")}. Nothing from them was recorded; send again what you still need.`;
}

type Planned = { action: DesktopAction; index: number };

/** Validate the entire batch before this function; a bad final action must have no effects. */
export async function runComputer(
  actions: ComputerAction[],
  toolCallId: string,
  ctx: ToolContext,
): Promise<ToolOutcome> {
  const access = ctx.computer;
  if (!access) return { ok: false, output: "Computer is unavailable for this model or workspace." };
  if (actions.some((action) => action.action === "annotate") && !access.annotate)
    return { ok: false, output: "Annotations are available only during an app test." };
  const status = (state: "starting" | "ready") =>
    ctx.emit({
      type: "computer.status",
      sessionId: ctx.sessionId,
      turnId: ctx.turnId,
      createdAt: ctx.now?.() ?? new Date().toISOString(),
      payload: { toolCallId, state },
    });
  const cancelled: ToolOutcome = { ok: false, output: "Computer action cancelled." };
  if (ctx.signal?.aborted) return cancelled;
  const page = { sandboxId: ctx.sandboxId, devServerUrl: access.devServerUrl };
  const begun = performance.now();
  const phases = { startMs: 0, runMs: 0, runs: 0, storeMs: 0 };
  // Said only when the desktop is really being brought up. Every call used to say it and then
  // "ready" a second later, which drew a line under the call and took it away again.
  const startDesktop = async (again = false) => {
    const at = performance.now();
    const cold = again || !access.desktop.isStarted?.(page);
    if (cold) status("starting");
    const started = await access.desktop.start({ ...page, signal: ctx.signal });
    if (started.ok && cold) status("ready");
    phases.startMs += performance.now() - at;
    return started;
  };
  const started = await startDesktop();
  if (!started.ok) return { ok: false, output: started.error.message };

  const observations: string[] = [];
  let frame: DesktopFrame | null = null;
  let stretch: Planned[] = [];
  const send = async (sent: Planned[], screenshot: boolean) => {
    const at = performance.now();
    phases.runs += 1;
    try {
      return await access.desktop.run(
        ctx.sandboxId,
        { actions: sent.map((entry) => entry.action), screenshot, devServerUrl: page.devServerUrl },
        ctx.signal,
      );
    } finally {
      phases.runMs += performance.now() - at;
    }
  };
  /**
   * Runs the stretch gathered since the last annotation in one round trip. Annotations split
   * stretches because each one is checked against the input before it, and the input after it
   * may be refused on what it says.
   */
  const flush = async (screenshot: boolean): Promise<ToolOutcome | null> => {
    const sent = stretch;
    stretch = [];
    if (sent.length === 0 && !screenshot) return null;
    if (ctx.signal?.aborted) return cancelled;
    const first = sent[0]?.index ?? actions.length - 1;
    const input = sent.filter((entry) => isDesktopInput(entry.action));
    const unknown = (): ToolOutcome => {
      for (const entry of input) access.afterAction?.(entry.action, false);
      return {
        ok: false,
        stop: "computer_unsettled",
        output: "Computer input completion is unknown. No action was replayed.",
      };
    };
    const gone =
      "Nap's computer had stopped, and it has been started again. Nothing from this step was sent; send it again.";
    /**
     * The desktop was not up for `refused` and what follows it, so none of it ran. Refused input
     * still counts against the app test's evidence, as failed input does: a screenshot from
     * before the desktop went away must not carry a verdict.
     */
    const restart = async (refused: Planned): Promise<ToolOutcome> => {
      for (const entry of sent.slice(sent.indexOf(refused)))
        if (isDesktopInput(entry.action)) access.afterAction?.(entry.action, false);
      const restarted = await startDesktop(true);
      if (!restarted.ok) return { ok: false, output: restarted.error.message };
      return { ok: false, output: stoppedAt(actions, refused.index, gone) };
    };
    let result: Awaited<ReturnType<typeof send>>;
    try {
      result = await send(sent, screenshot);
      // Nothing ran: the desktop had gone since it was last started. Start it again; a stretch
      // that only looks may then look, but input is never sent twice on the model's behalf.
      if (!result.ok && result.error.code === "not_started") {
        const refused = sent[0];
        if (refused && input.length > 0) return await restart(refused);
        const restarted = await startDesktop(true);
        if (!restarted.ok) return { ok: false, output: restarted.error.message };
        result = await send(sent, screenshot);
      }
    } catch {
      return unknown();
    }
    if (!result.ok) {
      if (result.error.code === "cancelled" && input.length === 0) return cancelled;
      for (const entry of input) access.afterAction?.(entry.action, false);
      return {
        ok: false,
        output: stoppedAt(actions, first, result.error.message),
        ...(result.error.code === "completion_unknown" || access.stopped?.()
          ? { stop: "computer_unsettled" as const }
          : {}),
      };
    }
    for (const [position, observation] of result.value.observations.entries()) {
      const entry = sent[position];
      if (entry) access.afterAction?.(entry.action, true);
      if (observation.kind === "text") observations.push(observation.text.slice(0, 30000));
      if (observation.kind === "cursor")
        observations.push(`Cursor at (${observation.coordinate.join(", ")}).`);
    }
    const failure = result.value.failure;
    if (failure) {
      const failed = sent[result.value.observations.length];
      // After the last action: only the screenshot failed, and every action ran.
      if (!failed) return { ok: false, output: failure.message };
      if (failure.code === "cancelled") return cancelled;
      if (failure.code === "not_started") return restart(failed);
      access.afterAction?.(failed.action, false);
      return {
        ok: false,
        output: stoppedAt(actions, failed.index, failure.message),
        ...(failure.code === "completion_unknown" || access.stopped?.()
          ? { stop: "computer_unsettled" as const }
          : {}),
      };
    }
    if (screenshot) frame = result.value.frame;
    return null;
  };

  for (const [index, written] of actions.entries()) {
    const action =
      written.action === "key" || written.action === "hold_key"
        ? { ...written, text: normalizeKeyChord(written.text) }
        : written;
    if (ctx.signal?.aborted) return cancelled;
    if (action.action === "screenshot") continue;
    if (action.action === "annotate") {
      const stopped = await flush(false);
      if (stopped) return stopped;
      const result = await access.annotate?.(action.annotation);
      if (!result?.ok)
        return {
          ok: false,
          output: stoppedAt(
            actions,
            index,
            result?.error.message ?? "Annotations are unavailable.",
          ),
        };
      continue;
    }
    // Checked as the stretch is gathered, before any of it runs: whether input is allowed
    // depends on the annotations before it, never on the input itself (app-test-run.ts).
    const allowed = access.beforeAction?.(action);
    if (allowed && !allowed.ok) {
      const stopped = await flush(false);
      if (stopped) return stopped;
      return { ok: false, output: stoppedAt(actions, index, allowed.error.message) };
    }
    stretch.push({ action, index });
  }
  const stopped = await flush(true);
  if (stopped) return stopped;
  if (!frame) return { ok: false, output: "Nap's computer is unavailable." };
  const { bytes, width, height } = frame;
  const storing = performance.now();
  await access.beforeStore();
  const key = computerScreenshotKey({
    projectId: access.projectId,
    sessionId: ctx.sessionId,
    turnId: ctx.turnId,
    toolCallId,
  });
  const stored = await access.objects.put(key, bytes);
  phases.storeMs = performance.now() - storing;
  if (!stored.ok) return { ok: false, output: "Could not store the computer screenshot." };
  ctx.emit({
    type: "computer.screenshot",
    sessionId: ctx.sessionId,
    turnId: ctx.turnId,
    createdAt: ctx.now?.() ?? new Date().toISOString(),
    payload: { toolCallId, key, width, height },
  });
  access.screenshotStored?.(toolCallId);
  // What each part of a call cost, for finding the next slow one (docs/computer-use.md).
  getLogger().debug(
    {
      toolCallId,
      actions: actions.length,
      ...Object.fromEntries(
        Object.entries({ ...phases, totalMs: performance.now() - begun }).map(([name, value]) => [
          name,
          Math.round(value),
        ]),
      ),
    },
    "computer call timing",
  );
  const output = [
    `Completed ${actions.length} computer actions. Screenshot ${width}×${height}.`,
    ...observations,
  ]
    .join("\n")
    .slice(0, 30000);
  return {
    ok: true,
    output,
    content: [
      { type: "text", text: output },
      { type: "image", mediaType: "image/jpeg", data: Buffer.from(bytes).toString("base64") },
    ],
  };
}
