"use client";

/**
 * The transcript's own cards and lines: a reply's copy button, a repair prompt, a meta line, a
 * failed turn, a message sent mid-turn and a recording marker. `ChatTranscript`
 * (`chat-transcript.tsx`) decides which item is drawn where; these draw one each.
 */

import type { PlanIntent } from "@nap/shared/agent-plan";
import type { MediaAttachment } from "@nap/shared/media";
import { Check, Monitor } from "lucide-react";
import { use, useEffect, useState } from "react";
import { ComputerNavigation } from "../computer/navigation.tsx";
import { turnFailureCopy } from "../errors/failure-copy.ts";
import { AlertIcon, CopyIcon } from "../ui/icons.tsx";
import { ShowcaseContext } from "../ui/showcase.ts";
import { OutputBlock } from "./output-block.tsx";
import type { SteerStatus, TranscriptItem } from "./transcript-items.ts";
import { WorkLogRow } from "./work-log-rows.tsx";

type TurnEnd = Extract<TranscriptItem, { kind: "turn-end" }>;
export type FailedTurn = Extract<TurnEnd, { outcome: "failed" }>;

/**
 * Sends a failed turn's prompt again. The plan intent goes with it, so a plan mode turn retried is
 * still a plan mode turn rather than a build nobody approved — and so does the app test a Fix it
 * repairs, so its job is still judged by that test's goal rather than by the repair prompt.
 */
export type RetryHandler = (
  message: string,
  attachments?: MediaAttachment[],
  plan?: PlanIntent,
  fixesTest?: string,
) => void;

/**
 * Taking one passage of the agent's prose away with you.
 *
 * Scoped to the passage rather than to the turn on purpose. A turn is prose, tool calls, streamed
 * output and a commit line, and "copy" on all of that hands somebody four kilobytes of `vite`
 * banner when they wanted the sentence explaining what changed. The fold has already decided where
 * a passage ends — `transcript.ts` joins a run of `agent.message` events and refuses to join across
 * a tool step — so the boundary this copies is one the reader can see.
 *
 * Floated to the reply's top right and drawn only while the pointer is over the reply, so a long
 * session is not a column of identical icons, and hiding it leaves no empty row under each reply.
 * Prose gives up room on its first line only. A reply that opens with a code block or a table
 * loses the button's width along that whole block, because a box that scrolls its own overflow
 * keeps clear of a float rather than wrapping around it. Both scroll sideways, so nothing is cut.
 * It stays drawn wherever a finger can reach it, while it has keyboard focus, and for a moment
 * after it copies, as a check. "A finger" is `(hover: none)` or `(any-pointer: coarse)`: a
 * touchscreen laptop's main pointer can hover, so the first alone would hide it from the screen.
 */
export function CopyButton({ text }: { text: string }) {
  // Counts copies rather than holding a flag, so a second copy while the check shows starts the
  // timer again; a flag already `true` would not change, and the first copy's timer would end it.
  const [copies, setCopies] = useState(0);
  const copied = copies > 0;
  useEffect(() => {
    if (copies === 0) return;
    const timer = window.setTimeout(() => setCopies(0), COPIED_MS);
    return () => window.clearTimeout(timer);
  }, [copies]);
  if (use(ShowcaseContext)?.copyButtons === false) return null;
  return (
    <button
      type="button"
      // Named rather than labelled by its glyph: the icon is the only thing drawn, so without
      // this the control reads as "button" to anyone listening.
      aria-label={copied ? "Copied" : "Copy response"}
      onClick={() => {
        // The check is drawn only once the text is on the clipboard. The write is refused when
        // the document is not focused or permission is denied; neither is worth telling the
        // reader about mid-transcript, so the icon simply stays as it was.
        navigator.clipboard?.writeText(text).then(
          () => setCopies((count) => count + 1),
          () => {},
        );
      }}
      className={`float-right ms-3 rounded-chip p-1 text-muted transition-[opacity,color,background-color] duration-150 hover:bg-hover hover:text-ink focus-visible:opacity-100 focus-visible:outline-solid focus-visible:outline-1 focus-visible:outline-accent [@media(hover:none)]:opacity-100 [@media(any-pointer:coarse)]:opacity-100 ${copied ? "opacity-100" : "opacity-0 group-hover/reply:opacity-100"}`}
    >
      {copied ? (
        <Check aria-hidden="true" className="size-3.5 text-ink" />
      ) : (
        <CopyIcon className="size-3.5" />
      )}
    </button>
  );
}

/** Long enough to be seen after the pointer has left the button; short enough to forget. */
const COPIED_MS = 1600;

/**
 * What a failed check asked the model to do.
 *
 * The heading is the whole point of the treatment: a reader has to be able to see, without
 * reading a word of the prompt, that the next turn was prompted by the project's own checks
 * rather than by them. Self-correction that looks like the app addressing itself in the user's
 * voice reads as a bug, and it is the demo's best moment.
 *
 * Clamped from the top rather than the bottom. The prompt opens by naming the check that
 * failed and closes with a fenced copy of what it printed, which the verifier budgets at four
 * kilobytes a stream — keeping the tail of that would fill the pane with a stack trace and cut
 * off the sentence saying which check produced it.
 */
export function RepairPrompt({ text }: { text: string }) {
  return (
    <div className="flex flex-col rounded-xl border border-edge bg-field/50 px-3 py-2.5">
      <p className="flex items-center gap-1.5 font-medium text-[11.5px] text-muted uppercase tracking-wide">
        <AlertIcon className="size-3.5 shrink-0" />
        Verification asked for a repair
      </p>
      <OutputBlock text={text} keep="head" />
    </div>
  );
}

/**
 * A line about the turn rather than from it.
 *
 * Centred between two hairlines, so it reads as a boundary in the conversation instead of as
 * something one of the two speakers said.
 */
export function Meta({ children }: { children: React.ReactNode }) {
  return (
    <p className="flex items-center gap-2.5 font-mono text-[11px] text-muted">
      <span aria-hidden="true" className="h-px flex-1 bg-edge" />
      {/*
        `min-w-0 truncate` rather than `shrink-0`. A row that cannot shrink pushes the pane
        wider than the window and gives the whole transcript a horizontal scrollbar — which is
        what happened here. Shortening the text that caused it is not the fix; letting the row
        shrink is, so the next long meta line cannot bring the scrollbar back.
      */}
      <span className="min-w-0 truncate">{children}</span>
      <span aria-hidden="true" className="h-px flex-1 bg-edge" />
    </p>
  );
}

/**
 * A failed turn, said in a way somebody can act on.
 *
 * Three parts, and each earns its place: what failed, the specific reason the server gave, and
 * what to do about it. The old version of this was one mono line reading `Failed · sandbox
 * unavailable · <message>`, which names the failure in the system's vocabulary and stops there.
 *
 * The button appears only when retrying is the right advice *and* there is something to send.
 * A turn that ran out of budget would fail identically on a retry, and a log joined mid-turn has
 * no message to resend — in both cases the action is prose, because a control that cannot help
 * is worse than none.
 */
export function TurnFailure({
  item,
  onRetry,
  insideCompaction = false,
}: {
  item: FailedTurn;
  onRetry?: RetryHandler | undefined;
  insideCompaction?: boolean;
}) {
  const message = item.retryMessage;
  const copy =
    message === "/compact"
      ? {
          title: item.reason === "cancelled" ? "Compaction stopped." : "Compaction failed.",
          detail: item.message,
          action: "Your original conversation is still available.",
          recovery: item.reason === "cancelled" ? "none" : "retry",
        }
      : turnFailureCopy(item.reason, item.message);
  const canRetry =
    copy.recovery === "retry" && onRetry !== undefined && message !== undefined && message !== "";

  return (
    <div
      className={
        insideCompaction
          ? "flex flex-col gap-1"
          : `flex flex-col gap-1 rounded-xl border px-3 py-2.5 ${item.reason === "cancelled" ? "border-edge" : "border-danger/30 bg-danger/[0.06]"}`
      }
    >
      {!insideCompaction && (
        <p
          className={`font-medium text-[13px] ${item.reason === "cancelled" ? "text-muted" : "text-danger"}`}
        >
          {copy.title}
        </p>
      )}
      {/* Mono, because this half is the machine talking — the same split the rest of the pane uses. */}
      <p className="break-words font-mono text-[11px] text-muted">{copy.detail}</p>
      <p className="text-[12px] text-muted">{copy.action}</p>

      {canRetry && (
        <button
          type="button"
          onClick={() =>
            item.retryFixesTest !== undefined
              ? onRetry(message, item.retryAttachments, item.retryPlan, item.retryFixesTest)
              : item.retryPlan !== undefined
                ? onRetry(message, item.retryAttachments, item.retryPlan)
                : item.retryAttachments === undefined
                  ? onRetry(message)
                  : onRetry(message, item.retryAttachments)
          }
          className={`mt-1.5 self-start rounded-chip border border-edge px-2 py-1 text-[11px] text-ink-2 transition-colors hover:bg-hover hover:text-ink focus-visible:outline-solid focus-visible:outline-1 focus-visible:outline-accent ${insideCompaction ? "min-h-8" : ""}`}
        >
          Try again
        </button>
      )}
    </div>
  );
}

/** What became of a message sent mid-turn, said under it. */
const STEER_STATUS: Record<Exclude<SteerStatus, "dropped">, string> = {
  read: "Read at this step",
  waiting: "Waiting for the agent's next step",
  queued: "Queued as your next message",
  undelivered: "Not sent: nothing read it before the turn ended.",
};

/**
 * A message the person sent while a turn ran (ADR-0028), in their bubble, with a line saying what
 * became of it.
 *
 * Their bubble because they are their words wherever they landed, and a second shape for the same
 * speaker would read as somebody else talking. What differs is said in words under it rather than
 * by colour alone: read here, still waiting, queued as the next message, or not sent. One that was
 * not sent is offered back, with the plan intent of the turn it was sent to, so a planning message
 * sent again still plans.
 */
export function SteerMessage({
  item,
  onRetry,
}: {
  item: Extract<TranscriptItem, { kind: "steer" }>;
  onRetry?: RetryHandler | undefined;
}) {
  const status =
    item.status !== "dropped"
      ? STEER_STATUS[item.status]
      : item.reason === "interrupted"
        ? "Not sent: the turn was interrupted before the agent read it."
        : "Not sent: you stopped the turn before the agent read it.";
  const unsent = item.status === "dropped" || item.status === "undelivered";
  return (
    // A fieldset for the group role it carries natively, its default box reset. One accessible name
    // for every status, so a reader finds the message by what it is rather than by what became of it.
    <fieldset
      aria-label="Sent while the agent worked"
      className="m-0 flex min-w-0 flex-col items-end gap-1 border-0 p-0 pt-1"
    >
      <div
        className={`chat-user-message ${item.status === "read" ? "" : "opacity-70"}`}
        data-steer-status={item.status}
      >
        <p className="whitespace-pre-wrap">
          <span className="sr-only">You: </span>
          {item.text}
        </p>
      </div>
      <p className={`text-[11px] ${unsent ? "text-warning" : "text-muted"}`}>{status}</p>
      {unsent && onRetry !== undefined && (
        <button
          type="button"
          onClick={() =>
            item.retryPlan === undefined
              ? onRetry(item.text)
              : onRetry(item.text, undefined, item.retryPlan)
          }
          className="rounded-chip border border-edge px-2 py-1 text-[11px] text-ink-2 transition-colors hover:bg-hover hover:text-ink focus-visible:outline-solid focus-visible:outline-1 focus-visible:outline-accent"
        >
          Send again
        </button>
      )}
    </fieldset>
  );
}

export function ComputerRecordingRow({
  item,
}: {
  item: Extract<TranscriptItem, { kind: "computer-recording" }>;
}) {
  const seek = use(ComputerNavigation);
  return (
    <WorkLogRow
      label={
        <button
          type="button"
          onClick={() => seek?.(item.key)}
          disabled={!seek}
          className="flex w-full cursor-pointer items-center gap-1.5 rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70"
        >
          <Monitor aria-hidden="true" className="mx-1 size-4 shrink-0" />
          {item.text}
        </button>
      }
    />
  );
}
