"use client";

import type { ComputerStream } from "@nap/shared/computer-access";
import type { StoredEvent } from "@nap/shared/ports/event-store";
import { ArrowLeft, ArrowRight, ExternalLink, Maximize2 } from "lucide-react";
import {
  type CSSProperties,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import type { FetchJson } from "../files/use-project-files.ts";
import { LitBox } from "../glow/lit-box.tsx";
import { RimGlow } from "../glow/rim-glow.tsx";
import { useAiPulse } from "../glow/use-pulse.ts";
import { useRimMask } from "../glow/use-rim-mask.ts";
import { useElapsed } from "../ui/use-elapsed.ts";
import { computerActionLabel, computerActions } from "./action-labels.ts";
import { ComputerInputSurface } from "./computer-input-surface.tsx";
import {
  type DesktopConnectionStatus,
  LiveDesktopFrame,
  type RfbFactory,
} from "./live-desktop-frame.tsx";
import { useComputerControl } from "./use-computer-control.ts";
import { useDesktopStream } from "./use-desktop-stream.ts";
import { useLingering } from "./use-lingering.ts";

/** How long the live connection outlasts leaving the Computer tab. */
export const LIVE_LINGER_MS = 60_000;

const BASE_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:3001";
export function computerScreenshotUrl(sessionId: string, seq: number): string {
  return `${BASE_URL}/sessions/${encodeURIComponent(sessionId)}/computer/screenshots/${seq}`;
}

/** One line, short enough for a caption a screen reader repeats on every timeline step. */
function brief(text: string): string {
  const line = text.trim().split("\n")[0] ?? "";
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}

function computerStep(input: Record<string, unknown>): string {
  const [first, ...rest] = computerActions(input).map(computerActionLabel);
  if (!first) return "Used the computer";
  return rest.length ? `${first} and ${rest.length} more` : first;
}

/** The prompt or computer action at or before `seq`, timed in the viewer's own zone. */
function momentAt(events: readonly StoredEvent[], seq: number) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (!event || event.seq > seq) continue;
    const label =
      event.type === "user.message"
        ? brief(event.payload.text)
        : event.type === "tool.call" && event.payload.toolName === "computer"
          ? computerStep(event.payload.input)
          : null;
    if (label !== null)
      return {
        label,
        time: new Date(event.createdAt).toLocaleString([], {
          dateStyle: "medium",
          timeStyle: "medium",
        }),
      };
  }
  return null;
}

export function ComputerPane({
  events,
  selectedSeq,
  onSeek,
  sessionId,
  sandboxId,
  projectId,
  active = true,
  busy = false,
  eventStreamReady = true,
  fetchJson,
  createRfb,
}: {
  events: readonly StoredEvent[];
  selectedSeq: number | null;
  onSeek: (seq: number | null) => void;
  sessionId?: string | undefined;
  sandboxId?: string | undefined;
  projectId?: string | undefined;
  active?: boolean;
  busy?: boolean;
  eventStreamReady?: boolean;
  fetchJson?: FetchJson | undefined;
  createRfb?: RfbFactory | Promise<RfbFactory>;
}) {
  const root = useRef<HTMLElement>(null);
  const reasonId = useId();
  const frameRef = useRef<HTMLDivElement>(null);
  const liveRef = useRef<HTMLButtonElement>(null);
  useAiPulse({ ref: liveRef, paletteRef: liveRef, pulseMs: 1600, gapMs: 3400 });
  // Kept with the log: the pane re-renders every second while a desktop starts, and on every
  // move of the pointer along the timeline, neither of which changes what is in it.
  const frames = useMemo(
    () => events.filter((event) => event.type === "computer.screenshot"),
    [events],
  );
  const max = events.at(-1)?.seq ?? 0;
  const cursor = selectedSeq ?? max;
  const frame = frames.findLast((event) => event.seq <= cursor);
  const previous = frames.findLast((event) => event.seq < cursor);
  const next = frames.find((event) => event.seq > cursor);
  const [loaded, setLoaded] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [fullscreenError, setFullscreenError] = useState(false);
  const [quality, setQuality] = useState<"auto" | "sharp" | "data-saver">("auto");
  // Where the pointer sits along the timeline, so a growing log moves what it points at.
  const [hover, setHover] = useState<number | null>(null);
  // Kept for a minute after the tab is left, so coming back finds the desktop already drawn.
  const shown = useLingering(active, LIVE_LINGER_MS);
  const liveWanted = shown && selectedSeq === null && !!sessionId && !!sandboxId;
  const stream = useDesktopStream({ sessionId, sandboxId, active: liveWanted, fetchJson });
  const liveFrame = stream.state.status === "ready";
  const [connection, setConnection] = useState<{
    credentials: ComputerStream;
    status: DesktopConnectionStatus;
  } | null>(null);
  const current =
    stream.state.status === "ready" && connection?.credentials === stream.state.credentials
      ? connection.status
      : "connecting";
  const connected = current === "connected";
  const failedLive =
    liveWanted &&
    (stream.state.status === "error" || current === "failed" || current === "disconnected");
  // Until the live view has drawn, and when it could not connect, the newest screenshot stands in
  // for it under "Connecting…" or "Failed to connect", so the pane is never blank.
  const latest = frames.at(-1);
  const covering = liveWanted && !!latest && (failedLive || current === "connecting");
  const control = useComputerControl({
    sessionId: sessionId ?? null,
    active: active && liveWanted && eventStreamReady,
    connected,
    busy,
    sourceKey: stream.generation ?? "inactive",
    ...(fetchJson ? { fetch: fetchJson } : {}),
  });
  const still = liveWanted ? (covering ? latest : undefined) : frame;
  const source = still
    ? `${computerScreenshotUrl(still.sessionId, still.seq)}?attempt=${attempt}`
    : null;
  const imageRef = useCallback(
    (image: HTMLImageElement | null) => {
      if (!image?.complete) return;
      if (image.naturalWidth > 0) setLoaded(source);
      else setFailed(source);
    },
    [source],
  );
  const status = useMemo(
    () => events.findLast((event) => event.type === "computer.status"),
    [events],
  );
  // A desktop that has just said it is ready is worth another try at the live view that failed
  // while it was coming up, without anyone pressing Retry.
  const readySeq =
    status?.type === "computer.status" && status.payload.state === "ready" ? status.seq : null;
  const retryLive = stream.retry;
  // One retry per ready report, whichever came first: the report or the failure it answers. A
  // retry that fails again waits for the next report, so a dead desktop is not asked in a loop.
  const answered = useRef<number | null>(null);
  useEffect(() => {
    if (readySeq === null || !failedLive || answered.current === readySeq) return;
    answered.current = readySeq;
    retryLive();
  }, [readySeq, failedLive, retryLive]);
  // A connection's state belongs to that connection. Left set, a live view shown again on the
  // same credentials would read as connected before its new transport had said anything.
  useEffect(() => {
    if (!liveWanted) setConnection(null);
  }, [liveWanted]);
  const starting =
    selectedSeq === null &&
    status?.type === "computer.status" &&
    status.payload.state === "starting";
  const elapsed = useElapsed({ startedAt: status?.createdAt, precision: 0 });
  const screenshotMessage = starting
    ? `Waiting for desktop to be ready (${elapsed})`
    : !frame
      ? selectedSeq === null
        ? "Waiting for Nap's computer…"
        : "No screenshot is available at this point in history."
      : failed === source
        ? "Failed to connect to Nap's computer"
        : loaded !== source
          ? "Connecting to Nap's computer…"
          : null;
  // The last picture that finished loading stays up while the next one loads, so moving along
  // the timeline swaps one frame for the next instead of flashing an empty card between them.
  const backdrop = loaded !== null && loaded !== source && failed !== source ? loaded : null;
  const message = liveWanted
    ? failedLive
      ? "Failed to connect to Nap's computer"
      : liveFrame && !covering
        ? null
        : "Connecting to Nap's computer…"
    : backdrop && screenshotMessage === "Connecting to Nap's computer…"
      ? null
      : screenshotMessage;
  const progress: CSSProperties & { "--computer-progress": string } = {
    "--computer-progress": `${max ? (cursor / max) * 100 : 0}%`,
  };
  const moment = momentAt(events, cursor);
  const hovered = hover === null ? null : momentAt(events, Math.round(hover * max));
  const caption = liveWanted
    ? "Live desktop"
    : moment
      ? `${moment.label} · ${moment.time}`
      : "Screenshot history";
  const retry = () => {
    if (liveWanted) {
      stream.retry();
      return;
    }
    setAttempt((value) => value + 1);
    setFailed(null);
  };
  return (
    <section ref={root} className="computer-pane" aria-label="Computer">
      <div className="computer-stage">
        <div
          ref={frameRef}
          className={`computer-frame${control.driving ? " ai-lights" : ""}`}
          data-driving={control.driving || undefined}
        >
          {control.driving && <DrivingGlow frameRef={frameRef} />}
          {stream.state.status === "ready" && (
            <LiveDesktopFrame
              credentials={stream.state.credentials}
              quality={quality}
              {...(createRfb ? { createRfb } : {})}
              onRetry={stream.retry}
              covered={covering && failedLive}
              onConnectionChange={(status) => {
                if (stream.state.status === "ready")
                  setConnection({ credentials: stream.state.credentials, status });
              }}
            >
              <div className="computer-input-overlay">
                <ComputerInputSurface
                  driving={control.driving}
                  available={control.available}
                  sourceKey={stream.generation ?? "inactive"}
                  sendActions={control.sendActions}
                  takeControl={control.takeControl}
                  release={control.release}
                />
              </div>
            </LiveDesktopFrame>
          )}
          {(!liveFrame || covering) && (
            <div
              className="computer-still"
              // Over a live view still connecting, it is a picture: the live view says its own
              // state. Over one that failed, it says the state, and the live view is hidden.
              {...(liveFrame && !failedLive
                ? { "aria-hidden": true, "data-covering": true }
                : liveFrame
                  ? { role: "application", "aria-label": "Remote computer", "data-covering": true }
                  : { role: "application", "aria-label": "Remote computer" })}
            >
              {backdrop && (
                // biome-ignore lint/performance/noImgElement: The image optimizer has no owner session cookie.
                <img
                  // The same key it had as the frame being shown, so the decoded picture stays
                  // mounted rather than being fetched again as a new element.
                  key={backdrop}
                  src={backdrop}
                  crossOrigin="use-credentials"
                  alt=""
                  className="computer-still-backdrop"
                  draggable={false}
                />
              )}
              {source && (
                // biome-ignore lint/performance/noImgElement: The image optimizer has no owner session cookie.
                <img
                  key={source}
                  ref={imageRef}
                  src={source}
                  crossOrigin="use-credentials"
                  alt="Computer screenshot"
                  draggable={false}
                  onLoad={() => setLoaded(source)}
                  onError={() => setFailed(source)}
                />
              )}
              {message && (
                <div
                  className="computer-state"
                  role="status"
                  data-over-frame={(liveWanted && !!source && loaded === source) || undefined}
                >
                  {(liveWanted && !failedLive) ||
                  (!liveWanted && source && loaded !== source && failed !== source) ? (
                    <LitBox paletteRef={frameRef} faceClassName="computer-state-card">
                      <p>{message}</p>
                    </LitBox>
                  ) : (
                    <div className="computer-state-card">
                      <p>{message}</p>
                      {((liveWanted && failedLive) || (failed === source && source)) && (
                        <button type="button" onClick={retry}>
                          Retry
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
      <div className="computer-controls">
        <div className="computer-timeline">
          <input
            type="range"
            min={0}
            max={max}
            value={Math.min(cursor, max)}
            aria-label="Session timeline"
            aria-valuetext={caption}
            disabled={frames.length === 0}
            onChange={(event) => onSeek(Number(event.currentTarget.value))}
            onMouseMove={(event) => {
              const box = event.currentTarget.getBoundingClientRect();
              if (!box.width) return;
              setHover(Math.min(Math.max((event.clientX - box.left) / box.width, 0), 1));
            }}
            onMouseLeave={() => setHover(null)}
            style={progress}
          />
          {hover !== null && hovered && (
            <div
              className="computer-timeline-hint"
              role="tooltip"
              // Half the card's widest, so it stays inside the pane at either end.
              style={{ left: `clamp(140px, ${hover * 100}%, calc(100% - 140px))` }}
            >
              <time>{hovered.time}</time>
              <p>{hovered.label}</p>
            </div>
          )}
        </div>
        <div className="computer-control-row">
          <button
            type="button"
            aria-label="Previous event"
            disabled={!previous}
            onClick={() => previous && onSeek(previous.seq)}
          >
            <ArrowLeft aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label="Next event"
            disabled={!next}
            onClick={() => next && onSeek(next.seq)}
          >
            <ArrowRight aria-hidden="true" />
          </button>
          <button
            ref={liveRef}
            type="button"
            className="computer-live"
            onClick={() => onSeek(null)}
            title="Follow the live desktop"
          >
            {selectedSeq === null && <span className="computer-live-dot" aria-hidden="true" />}
            {selectedSeq === null ? "Live" : "Go to live desktop"}
          </button>
          {control.driving ? (
            <button type="button" onClick={control.release}>
              Release control
            </button>
          ) : (
            <button
              type="button"
              disabled={!control.available}
              aria-describedby={reasonId}
              onClick={() => void control.takeControl()}
            >
              Take control of Nap's computer
            </button>
          )}
          <select
            aria-label="Stream quality"
            disabled={!liveFrame}
            value={quality}
            onChange={(event) => {
              const value = event.currentTarget.value;
              if (value === "auto" || value === "sharp" || value === "data-saver")
                setQuality(value);
            }}
          >
            <option value="auto">Auto</option>
            <option value="sharp">Sharp</option>
            <option value="data-saver">Data saver</option>
          </select>
          <button
            type="button"
            aria-label="Full screen"
            onClick={() => {
              if (document.fullscreenElement) void document.exitFullscreen();
              else if (root.current?.requestFullscreen)
                void root.current.requestFullscreen().catch(() => setFullscreenError(true));
              else setFullscreenError(true);
            }}
          >
            <Maximize2 aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label="Open computer in new window"
            disabled={!frame && !(liveWanted && projectId)}
            onClick={() => {
              const url =
                liveWanted && projectId
                  ? `/p/${encodeURIComponent(projectId)}?panel=computer`
                  : frame
                    ? computerScreenshotUrl(frame.sessionId, frame.seq)
                    : null;
              if (url) window.open(url, "_blank", "noopener,noreferrer");
            }}
          >
            <ExternalLink aria-hidden="true" />
          </button>
        </div>
        <p id={reasonId} className="computer-control-reason" aria-live="polite">
          {control.driving ? control.status : control.disabledReason}
        </p>
        {control.error && control.error !== control.disabledReason && (
          <p className="computer-control-reason" role="alert">
            {control.error}
          </p>
        )}
        <p className="computer-caption">{caption}</p>
        {fullscreenError && <p role="alert">Full screen is unavailable in this browser.</p>}
      </div>
    </section>
  );
}

function DrivingGlow({ frameRef }: { frameRef: RefObject<HTMLDivElement | null> }) {
  const layers = useRimMask(frameRef, 0);
  useAiPulse({ ref: frameRef, paletteRef: frameRef, pulseMs: 1600, gapMs: 3400 });
  return <RimGlow layers={layers} />;
}
