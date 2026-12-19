"use client";

/**
 * The transcript: a conversation, with the work folded away between its turns.
 *
 * What somebody is reading is an exchange — they asked for something, the agent went away and did
 * forty small things, and it came back — so the two voices are drawn as two voices, the user's
 * words in a bubble on the right and the agent's as markdown across the pane, and the forty small
 * things are a work log between them. That log is T3 Code's chat timeline, cloned (MIT — see
 * `apps/web/THIRD_PARTY_NOTICES.md`): 24px rows that sit flush in the conversation, one live row
 * for whatever is running, "Working for 12s" under the prompt while it does, and a finished
 * turn folded into one "Worked for 1m 12s" row with its answer beneath. `timeline.ts` decides
 * which rows there are; this draws them.
 *
 * The container is a `log` landmark, which is what makes new events announce themselves to a
 * screen reader instead of appearing silently — a transcript that only updates visually is
 * unusable for the person who most needs to know the agent is still working.
 */

import { type ReactNode, use, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AppTestResult } from "../computer/app-test-cards.tsx";
import { ShowcaseContext } from "../ui/showcase.ts";
import { type PlanActions, PlanCard, ProposedPlanCard, QuestionCard } from "./agent-cards.tsx";
import { ChangedFilesCard } from "./changed-files-card.tsx";
import { CHAT_LANE } from "./chat-lane.ts";
import { ChatMarkdown, ProjectFiles } from "./chat-markdown.tsx";
import {
  ComputerRecordingRow,
  CopyButton,
  type FailedTurn,
  Meta,
  RepairPrompt,
  type RetryHandler,
  SteerMessage,
  TurnFailure,
} from "./chat-transcript-items.tsx";
import { CompactionRow } from "./compaction-row.tsx";
import { buildTimeline, type PassThroughItem, type TimelineRow } from "./timeline.ts";
import type { TranscriptItem } from "./transcript.ts";
import {
  LiveWorkRow,
  TurnFoldRow,
  WorkEntryRow,
  WorkGroupList,
  WorkingRow,
  WorkToggleRow,
} from "./work-log-rows.tsx";

// Defined beside the cards that take it; re-exported so importers of this file keep their path.
export type { RetryHandler } from "./chat-transcript-items.tsx";

export function ChatTranscript({
  items,
  running = false,
  pending = false,
  startedAt,
  onRetry,
  onAnswer,
  planActions,
  files = [],
  onOpenFile,
  onOpenChanges,
}: {
  /**
   * The log, already folded into items.
   *
   * Passed in rather than folded here because the pane above reads the same fold for the composer
   * and the context meter, and two components folding one log is two walks of it per frame of a
   * streaming turn. `buildTranscript(events)` is the whole derivation; see `transcript.ts`.
   */
  items: readonly TranscriptItem[];
  /**
   * Whether a turn is in flight, from the pane — which knows from the click, long before the log
   * does. It is what draws "Working for" and the live row; without it the newest work is drawn
   * like any other.
   */
  running?: boolean;
  /**
   * A request was sent and the log does not hold it yet. `running` alone cannot say whether a log
   * ending at a turn end has anything still to come: see `TimelineOptions` in `timeline.ts`.
   */
  pending?: boolean;
  /** When the server says the open turn began. Absent until `turn.started` arrives. */
  startedAt?: string | undefined;
  /** Re-sends a failed turn's message. Absent means no retry is offered, not a broken button. */
  onRetry?: RetryHandler | undefined;
  /** Sends a question's chosen answer as the next message. Absent, a question cannot be clicked. */
  onAnswer?: ((text: string) => void) | undefined;
  /** Approving or revising a proposed plan. Absent, a plan card can be read but not acted on. */
  planActions?: PlanActions | undefined;
  /** The project's files, so a path in a reply can become a chip that opens it. */
  files?: readonly string[] | undefined;
  /** Opens a file in the Code tab. Absent, a path is still a chip, just not a button. */
  onOpenFile?: ((path: string) => void) | undefined;
  onOpenChanges?: (() => void) | undefined;
}) {
  // Which folds and groups the reader has opened, by the ids `timeline.ts` derives from the item
  // each opened with — stable as the turn grows, so nothing springs shut mid-turn.
  const [folds, setFolds] = useState<ReadonlyMap<string, "open" | "closing">>(() => new Map());
  const transcript = useRef<HTMLDivElement>(null);
  const [openFolds, closingFolds] = useMemo(() => {
    const open = new Set<string>();
    const closing = new Set<string>();
    for (const [id, state] of folds) (state === "open" ? open : closing).add(id);
    return [open, closing];
  }, [folds]);

  useLayoutEffect(() => {
    if (closingFolds.size === 0 || transcript.current === null) return;
    let current = true;
    const segments = Array.from(
      transcript.current.querySelectorAll<HTMLElement>(
        ':scope > .chat-fold-content[data-open="false"]',
      ),
    );
    for (const id of closingFolds) {
      const exits = segments
        .filter((segment) => segment.dataset.fold === id)
        .flatMap((segment) =>
          (segment.getAnimations?.() ?? []).map((animation) => animation.finished),
        );
      // A reversal cancels the old CSS transition, settling `finished`; `current` then says this
      // commit's wait is stale. Reduced motion has no transition, so the rows go at once, and so
      // does jsdom, which has no `getAnimations` at all.
      void Promise.allSettled(exits).then(() => {
        if (!current) return;
        setFolds((latest) => {
          const next = new Map(latest);
          next.delete(id);
          return next;
        });
      });
    }
    return () => {
      current = false;
    };
  }, [closingFolds]);
  const [openGroups, setOpenGroups] = useState<ReadonlySet<string>>(() => new Set());
  const rows = useMemo(
    () =>
      buildTimeline(items, {
        running,
        pending,
        startedAt,
        expandedFolds: openFolds,
        closingFolds,
        expandedGroups: openGroups,
      }),
    [items, running, pending, startedAt, openFolds, closingFolds, openGroups],
  );
  const projectFiles = useMemo(
    () => ({ files, onOpenFile, onOpenChanges }),
    [files, onOpenFile, onOpenChanges],
  );

  // The only prose that can still be added to is the last item — everything above it has been
  // overtaken by something newer. That alone is the whole rule, and it needs no check for whether
  // a turn is open: a turn that ended ends *with* its `turn.completed` or `turn.failed`, so
  // replaying a finished session leaves the last word on a line that has no prose to fade in. A
  // client that reconnected mid-turn has no `turn.started`, and the passage the model is writing
  // right now is exactly what asking for one would refuse to stream.
  // A showcase is a still picture: nothing in it is arriving (`ui/showcase.ts`).
  const showcase = use(ShowcaseContext);
  const liveKey = showcase?.streamingText === false ? undefined : items.at(-1)?.key;

  const compactionFailures = new Map<number, FailedTurn>();
  const foldedFailures = new Set<number>();
  for (const item of items) {
    if (item.kind !== "turn-end" || item.outcome !== "failed") continue;
    if (item.compactionFailureKey === undefined) continue;
    compactionFailures.set(item.compactionFailureKey, item);
    foldedFailures.add(item.key);
  }

  const toggleGroup = (id: string) =>
    setOpenGroups((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const segments: { id: string; fold: string | undefined; content: ReactNode[] }[] = [];
  let previous: TimelineRow | undefined;
  for (const row of rows) {
    // A turn that finished draws nothing of its own — its fold says how long it took — and a
    // compaction's failure is drawn inside the compaction's row.
    const drawnElsewhere = row.kind === "item" && foldedFailures.has(row.item.key);
    if (drawnElsewhere || isFinished(row)) continue;
    const spacing = spacingBefore(row, previous);
    if (!quiet(row)) previous = row;
    let segment = segments.at(-1);
    if (segment === undefined || segment.fold !== row.foldContent) {
      segment = { id: row.id, fold: row.foldContent, content: [] };
      segments.push(segment);
    }
    segment.content.push(
      <div key={row.id} className={spacing}>
        <Row
          busy={running}
          // A card's click is a message, and one already on its way has not reached the log:
          // until it does the card still looks open, and a second click would send it twice.
          answering={running || pending}
          row={row}
          live={row.kind === "item" && row.item.key === liveKey}
          compactionFailure={row.kind === "item" ? compactionFailures.get(row.item.key) : undefined}
          onRetry={onRetry}
          onAnswer={onAnswer}
          planActions={planActions}
          onToggleFold={(id) =>
            setFolds((current) =>
              new Map(current).set(id, current.get(id) === "open" ? "closing" : "open"),
            )
          }
          onToggleGroup={toggleGroup}
        />
      </div>,
    );
  }

  return (
    <ProjectFiles value={projectFiles}>
      <div
        ref={transcript}
        // A `log`, not a `list`: additions are announced, which is the point of a transcript that
        // grows while you watch it. Its children are deliberately plain elements — `listitem`
        // under a `log` is an orphaned role, and the rows are heterogeneous blocks rather than
        // peers in a list.
        role="log"
        aria-label="Transcript"
        data-chat-lane=""
        className={`${CHAT_LANE} flex flex-col py-6`}
      >
        {segments.flatMap(({ id, fold, content }) => {
          if (fold === undefined) return content;
          const open = openFolds.has(fold);
          return (
            <div
              key={`fold-content:${id}`}
              className="chat-fold-content"
              data-fold={fold}
              data-open={open}
              inert={!open}
            >
              <div>{content}</div>
            </div>
          );
        })}
      </div>
    </ProjectFiles>
  );
}

function isFinished(row: TimelineRow): boolean {
  return row.kind === "item" && row.item.kind === "turn-end" && row.item.outcome === "completed";
}

/** Rows of the work log, which sit flush against one another the way T3 draws them. */
function isWorkRow(row: TimelineRow): boolean {
  return row.kind !== "item" && row.kind !== "changed-files";
}

/**
 * Rows with nothing visible on them: announced to a screen reader, drawn as nothing. They take no
 * space and do not count as what came before, or every turn would open with a gap.
 */
function quiet(row: TimelineRow): boolean {
  if (row.kind !== "item") return false;
  const { item } = row;
  return (
    item.kind === "preview" ||
    item.kind === "turn-start" ||
    (item.kind === "preview-stopped" && item.superseded) ||
    (item.kind === "turn-end" && item.outcome === "completed")
  );
}

function spacingBefore(row: TimelineRow, previous: TimelineRow | undefined): string {
  if (previous === undefined || quiet(row)) return "";
  if (isWorkRow(row) && isWorkRow(previous)) return "";
  // A fold or working row hangs off the prompt above it.
  if (row.kind === "turn-fold" || row.kind === "working") return "mt-2";
  return isWorkRow(row) && previous.kind === "turn-fold" ? "mt-2" : "mt-5";
}

function Row({
  busy,
  answering,
  row,
  live,
  compactionFailure,
  onRetry,
  onAnswer,
  planActions,
  onToggleFold,
  onToggleGroup,
}: {
  busy: boolean;
  /** Whether a message is in flight or running, so a card must not send another. */
  answering: boolean;
  row: TimelineRow;
  live: boolean;
  compactionFailure: FailedTurn | undefined;
  onRetry?: RetryHandler | undefined;
  onAnswer?: ((text: string) => void) | undefined;
  planActions?: PlanActions | undefined;
  onToggleFold: (id: string) => void;
  onToggleGroup: (id: string) => void;
}) {
  switch (row.kind) {
    case "item":
      return (
        <Item
          busy={busy}
          answering={answering}
          item={row.item}
          live={live}
          compactionFailure={compactionFailure}
          onRetry={onRetry}
          onAnswer={onAnswer}
          planActions={planActions}
        />
      );
    case "work-entry":
      return <WorkEntryRow entry={row.entry} displayLabel={row.displayLabel} />;
    case "work-toggle":
      return <WorkToggleRow row={row} onToggle={() => onToggleGroup(row.groupId)} />;
    case "work-group":
      return <WorkGroupList entries={row.entries} />;
    case "work-live":
      return (
        <LiveWorkRow
          row={row}
          onToggle={() => row.groupId !== undefined && onToggleGroup(row.groupId)}
        />
      );
    case "working":
      return <WorkingRow startedAt={row.startedAt} />;
    case "turn-fold":
      return <TurnFoldRow row={row} onToggle={() => onToggleFold(row.foldId)} />;
    case "changed-files":
      return <ChangedFilesCard files={row.files} />;
  }
}

function Item({
  busy,
  answering,
  item,
  live,
  onRetry,
  onAnswer,
  planActions,
  compactionFailure,
}: {
  busy: boolean;
  answering: boolean;
  item: PassThroughItem;
  compactionFailure?: FailedTurn | undefined;
  /** Whether this item can still be added to. Only ever true of the last one, mid-turn. */
  live: boolean;
  onRetry?: RetryHandler | undefined;
  onAnswer?: ((text: string) => void) | undefined;
  planActions?: PlanActions | undefined;
}) {
  switch (item.kind) {
    case "app-test":
      return (
        <AppTestResult
          test={item.test}
          running={busy}
          onFix={
            onRetry === undefined
              ? undefined
              : (message, testTurnId) => onRetry(message, undefined, undefined, testTurnId)
          }
        />
      );
    case "compaction":
      return (
        <CompactionRow
          item={item}
          recovery={
            compactionFailure !== undefined ? (
              <TurnFailure item={compactionFailure} onRetry={onRetry} insideCompaction />
            ) : undefined
          }
        />
      );
    case "message":
      // A prompt the verifier wrote is neither of the two voices below, and drawing it as
      // either is the specific thing this treatment exists to prevent: in a user bubble it
      // reads as the app talking to itself, and as agent prose it reads as the model narrating
      // its own failure. It is the system quoting a check back at the model, so it is labelled
      // as such and set in the machine's face. See `docs/adr/0006`.
      if (item.from === "verifier") return <RepairPrompt text={item.text} />;

      // The user's words in a bubble on the right, the agent's as prose across the pane. The
      // asymmetry is deliberate and it is the oldest convention in the medium: what you said is
      // a short thing you can find again by its shape, and what the agent said is something to
      // read. Making both bubbles gives a paragraph of explanation the shape of a text message.
      return item.from === "user" ? (
        <div className="flex justify-end pt-1">
          <div className="chat-user-message" data-turn-prompt={item.key}>
            {item.attachments?.map((attachment) => (
              <div key={attachment.name} className="mb-3">
                <div className={attachment.kind === "video" ? "grid grid-cols-3 gap-2" : "flex"}>
                  {attachment.frames.map((frame) => (
                    <figure key={frame.timestamp}>
                      {/* biome-ignore lint/performance/noImgElement: prepared attachments are inline image data. */}
                      <img
                        src={`data:${frame.mediaType};base64,${frame.data}`}
                        alt={
                          attachment.kind === "video"
                            ? `${attachment.name} at ${frame.timestamp.toFixed(1)}s`
                            : attachment.name
                        }
                        className="max-h-40 max-w-full rounded-lg object-contain"
                      />
                      {attachment.kind === "video" && (
                        <figcaption className="mt-1 text-xs text-muted">
                          {frame.timestamp.toFixed(1)}s
                        </figcaption>
                      )}
                    </figure>
                  ))}
                </div>
                <p className="mt-1 truncate text-xs text-muted" title={attachment.name}>
                  {attachment.name}
                </p>
              </div>
            ))}
            {item.plan !== undefined && (
              <p className="mb-1 font-medium text-[11px] text-accent-ink uppercase tracking-wide">
                {item.plan.intent === "propose" ? "Plan mode" : "Approved plan"}
              </p>
            )}
            <p className="whitespace-pre-wrap">
              {/*
              Read aloud but not drawn: the two speakers are told apart visually by position and
              shape, which is nothing at all to someone listening to the page.
            */}
              <span className="sr-only">You: </span>
              {item.text}
            </p>
          </div>
        </div>
      ) : (
        // `flow-root` holds the copy button's float, so a one-line reply is never shorter than it.
        // The button comes before "Agent:", which a screen reader then reads straight into the
        // words it labels.
        <div className="group/reply flow-root">
          <CopyButton text={item.text} />
          <span className="sr-only">Agent: </span>
          <ChatMarkdown text={item.text} streaming={live} />
        </div>
      );

    case "preview":
      /*
       * **Announced, not drawn.** This used to be a visible meta row reading "Preview ready ·
       * 5173-i59080byuko8pdezzh7u6.e2b.app", and on screen it is pure noise: the bar above
       * already shows the host, the bar already has a link to open it, and the Preview tab is
       * showing the running app. A restarting dev server emits another one, so a long session
       * silts up with thirty-character subdomains nobody reads.
       *
       * It survives for somebody who cannot see any of that. "The app is running, and here is
       * where" is real information, and the log is the only place it reaches them — so the text
       * and the link stay in the accessibility tree while nothing appears in the transcript.
       */
      return (
        <p className="sr-only">
          Preview ready ·{" "}
          <a
            href={item.url}
            target="_blank"
            // The preview is the user's own app served from another origin; `noopener` keeps
            // it from reaching back into this tab.
            rel="noopener noreferrer"
          >
            {new URL(item.url).host}
          </a>
        </p>
      );

    case "preview-stopped":
      // The one that still describes the project gets a line; the ones a later restart already
      // answered stay in the log for anybody listening to it, and stay out of the way for
      // everybody reading it. Five identical "put away" lines in a transcript read as five
      // failures rather than as an afternoon of ordinary opening and closing.
      return item.superseded ? (
        <p className="sr-only">Preview stopped · the project was put away</p>
      ) : (
        <Meta>Preview stopped · the project was put away</Meta>
      );

    case "computer-recording":
      return <ComputerRecordingRow item={item} />;

    case "notice":
      // Labelled in words rather than by colour, so it survives being read aloud and being read
      // by someone who cannot tell the two colours apart.
      return (
        <p
          className={`font-mono text-[11.5px] leading-relaxed ${
            item.level === "warning" ? "text-danger" : "text-muted"
          }`}
        >
          <span className="uppercase tracking-wide">
            {item.level === "warning" ? "Warning" : "Note"}
          </span>{" "}
          · {item.text}
        </p>
      );

    case "turn-start":
      // **Words, not a line.** A turn boundary is real information to somebody listening, and the
      // bubble above it already says to everybody else that a turn began — the timeline's own
      // rows ("Working for", "Worked for") carry the boundary on screen. No `role="separator"`:
      // that role is for a widget dividing two panes.
      //
      // A repair turn differs here only in what it is called: "turn started" would tell somebody
      // listening that the user said something, which for a repair is the one thing that is not
      // true.
      return (
        <p className="sr-only">
          {item.source === "verification" ? "Repair turn started" : "Turn started"}
        </p>
      );

    case "turn-end":
      return item.outcome === "completed" ? null : <TurnFailure item={item} onRetry={onRetry} />;

    case "steer":
      return <SteerMessage item={item} onRetry={onRetry} />;

    case "plan":
      return <PlanCard items={item.items} />;

    case "proposed-plan":
      return (
        <ProposedPlanCard
          turnId={item.turnId}
          title={item.title}
          plan={item.plan}
          status={item.status}
          busy={answering}
          actions={planActions}
        />
      );

    case "question":
      return (
        <QuestionCard
          question={item.question}
          options={item.options}
          multiSelect={item.multiSelect}
          answer={item.answer}
          busy={answering}
          // A plan mode turn's question is answered in plan mode: the person asked for nothing
          // to be built, and an option clicked instead of typed must not quietly change that.
          onAnswer={item.planning ? planActions?.propose : onAnswer}
        />
      );
  }
}
