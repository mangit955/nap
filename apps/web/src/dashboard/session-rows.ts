/**
 * What the session sidebar draws, decided without drawing it.
 *
 * The sidebar is T3 Code's: one inbox rather than a set of headed sections. Pinned rows sit at
 * the top, the active inbox under them, and Snoozed and Settled are shelves at the bottom. A
 * row's status slot speaks only when there is something to do about it, and a session that
 * needs nothing from the reader *recedes* instead of wearing an unread dot. Every one of those
 * rules lives here, as plain functions, because a rule that only exists inside a component is
 * checkable only by mounting it.
 *
 * Adapted from T3 Code (MIT, Copyright (c) 2026 T3 Tools Inc.): `Sidebar.tsx`'s partition,
 * `Sidebar.logic.ts`'s status and recede rules, and `threadSort.ts`'s shelf orders.
 */

import {
  type NavigationChange,
  type SessionSummary,
  sessionSection,
} from "@nap/shared/session-navigation";
import { relativeTime } from "./relative-time.ts";

/** Where a row sits. *Settled* is the API's `done`; an archived session is on no shelf. */
export type Shelf = "pinned" | "active" | "snoozed" | "settled";

export type Shelves = {
  pinned: SessionSummary[];
  active: SessionSummary[];
  snoozed: SessionSummary[];
  settled: SessionSummary[];
};

/** How many settled rows show when the shelf opens, and how many each "Show more" adds. */
export const SETTLED_START = 10;
export const SETTLED_PAGE = 25;

/**
 * Every visible session on exactly one shelf.
 *
 * The shelf itself is `sessionSection`'s answer, so the server's reorder check and this list
 * cannot disagree about where a row is: *done* is drawn as Settled, and an archived session is
 * on no shelf at all — it lives on Settings → Archived, as T3's archive does.
 */
export function shelveSessions(sessions: readonly SessionSummary[], now: number): Shelves {
  const shelves: Shelves = { pinned: [], active: [], snoozed: [], settled: [] };
  for (const session of sessions) {
    const section = sessionSection(session, now);
    if (section === "archived") continue;
    shelves[section === "done" ? "settled" : section].push(session);
  }
  shelves.pinned.sort(byPlacementThenRecency);
  shelves.active.sort(byPlacementThenRecency);
  // Manual placement wins; otherwise the next one to wake comes first.
  shelves.snoozed.sort(
    (left, right) =>
      byPlacement(left, right) ||
      time(left.navigation.snoozedUntil) - time(right.navigation.snoozedUntil) ||
      left.projectId.localeCompare(right.projectId),
  );
  // Unplaced rows fall back to the latest settled first.
  shelves.settled.sort(
    (left, right) =>
      byPlacement(left, right) ||
      time(right.navigation.doneAt) - time(left.navigation.doneAt) ||
      left.projectId.localeCompare(right.projectId),
  );
  return shelves;
}

/**
 * A row somebody dragged into place keeps its place; the rest follow the newest request, which
 * is T3's inbox order. A session that has never run sorts by when it was made, so a new one
 * arrives at the top rather than below everything that ever ran.
 */
function byPlacementThenRecency(left: SessionSummary, right: SessionSummary): number {
  return (
    byPlacement(left, right) ||
    time(right.requestedAt ?? right.createdAt) - time(left.requestedAt ?? left.createdAt) ||
    left.projectId.localeCompare(right.projectId)
  );
}

function byPlacement(left: SessionSummary, right: SessionSummary): number {
  return (
    (left.navigation.position ?? Number.MAX_SAFE_INTEGER) -
    (right.navigation.position ?? Number.MAX_SAFE_INTEGER)
  );
}

function time(iso: string | null): number {
  if (iso === null) return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** What the right end of a row's first line says, when it says anything but a time. */
export type RowStatus =
  | { kind: "queued" }
  | { kind: "working"; since: string | null }
  | { kind: "failed" }
  | { kind: "woke" }
  | { kind: "done" };

/**
 * Whether the reader has seen the newest finished turn here. An explicit "mark unread" wins over
 * the watermark, exactly as T3's rewound visit time does. Compared with when the turn finished,
 * not `activityAt`: pull request feedback moves that without anything having finished, and has a
 * count of its own on the card.
 */
export function isUnread(session: SessionSummary): boolean {
  const { unread, readAt } = session.navigation;
  if (unread) return true;
  if (session.turnFinishedAt === null) return false;
  return readAt === null || time(session.turnFinishedAt) > time(readAt);
}

/** Each session's newest finish as of the last list on which it was idle, by project id. */
export type SettledFinishes = ReadonlyMap<string, string | null>;

/**
 * What `finishedInBackground` compares the next list against. An idle row's finish is taken as
 * it stands. A busy row keeps the finish it had when last idle: `job.completed` is written while
 * the job still holds its lease — publishing the pull request and photographing the app come
 * after it — so a list read in between shows the job's final finish on a row that still says
 * Working, and taking it then would leave nothing to announce once the row goes idle. A row with
 * nothing to keep — the first list, or a session new since — is taken as it stands.
 */
export function settledFinishes(
  previous: SettledFinishes | undefined,
  next: readonly SessionSummary[],
): Map<string, string | null> {
  const settled = new Map<string, string | null>();
  for (const row of next) {
    const busy = row.activity === "working" || row.activity === "queued";
    const kept = busy && previous?.has(row.projectId);
    settled.set(row.projectId, kept ? (previous?.get(row.projectId) ?? null) : row.turnFinishedAt);
  }
  return settled;
}

/**
 * The sessions whose job finished since the reader last saw them idle, for the "Session finished"
 * toast. `before` is `settledFinishes` of the lists so far.
 *
 * A row counts when it has stopped working — the end of the whole job, not of a turn inside it:
 * a job finishes a turn, verifies, and may run repair turns, and each moves `turnFinishedAt`
 * while the row still says Working — and its finish is later than the one it had when last idle.
 * A row that stops working with no new finish, as a publication does, is not news. It must be in
 * `before` — the first list after a load, and a session first seen already finished, are not
 * news — and still be unread, so a turn read in another tab raises nothing. A failed job is not
 * named: its row says Failed, and a green check would contradict it. Nor is an archived session,
 * or any in `viewed`, the sessions the reader was looking at.
 */
export function finishedInBackground(
  before: SettledFinishes | undefined,
  next: readonly SessionSummary[],
  viewed: ReadonlySet<string>,
  now: number,
): SessionSummary[] {
  if (before === undefined) return [];
  return next.filter((row) => {
    if (!before.has(row.projectId) || viewed.has(row.projectId)) return false;
    if (row.turnFinishedAt === null) return false;
    if (row.activity !== "ready" && row.activity !== "completed") return false;
    if (sessionSection(row, now) === "archived") return false;
    return time(row.turnFinishedAt) > time(before.get(row.projectId) ?? null) && isUnread(row);
  });
}

/**
 * A snooze that ran out, on a session nobody has looked at since — T3's *Woke*. Only a row back
 * in the inbox can be Woke: one settled or archived after its snooze ended has been dealt with.
 * Looking at it moves the read watermark past the wake (`seenChange`), which is what ends it.
 */
export function isWoke(session: SessionSummary, now: number): boolean {
  const { snoozedUntil, readAt } = session.navigation;
  if (snoozedUntil === null || time(snoozedUntil) > now) return false;
  const section = sessionSection(session, now);
  if (section !== "pinned" && section !== "active") return false;
  return readAt === null || time(readAt) < time(snoozedUntil);
}

/**
 * T3's status slot. Queued says so and carries no clock: nothing has started, and a timer counting
 * from the request would be counting the queue. Working counts from the claim. Woke outranks Done,
 * as in T3, because it is the reader's own reminder. `Done` is a finished turn nobody has looked
 * at yet; once read, the slot goes back to a plain time, because a row that says Done forever says
 * nothing.
 */
export function rowStatus(session: SessionSummary, now: number): RowStatus | null {
  if (session.activity === "queued") return { kind: "queued" };
  if (session.activity === "working") return { kind: "working", since: session.runStartedAt };
  if (session.activity === "attention") return { kind: "failed" };
  if (isWoke(session, now)) return { kind: "woke" };
  return isUnread(session) ? { kind: "done" } : null;
}

/**
 * What to tell the server once somebody has looked at a session, or nothing when there is
 * nothing new. The watermark moves to the newest thing they saw — the latest activity, or the
 * wake itself for a Woke row, whose snooze ended after anything else happened.
 */
export function seenChange(
  session: SessionSummary,
  now: number,
): Extract<NavigationChange["change"], { kind: "read" }> | null {
  const woke = isWoke(session, now);
  if (!woke && !isUnread(session)) return null;
  const candidates = [
    session.activityAt,
    session.turnFinishedAt,
    woke ? session.navigation.snoozedUntil : null,
  ].filter((value): value is string => value !== null);
  const at = candidates.reduce<string | null>(
    (latest, value) => (latest === null || time(value) > time(latest) ? value : latest),
    null,
  );
  return { kind: "read", at, unread: false };
}

/**
 * The model at the end of the card's third line: the name without its vendor or its `:free` tier,
 * since the line has room for a dozen characters and the vendor is the least of them.
 */
export function modelLabel(model: string | null): string | null {
  if (model === null) return null;
  return model.slice(model.lastIndexOf("/") + 1).replace(/:free$/, "");
}

/** `+412` and `−88`, with thousands shortened — T3's diff badge. The minus is U+2212. */
export function diffLabel(diff: SessionSummary["diff"]): { added: string; removed: string } | null {
  if (diff === null) return null;
  const short = (count: number) =>
    count >= 1000 ? `${(count / 1000).toFixed(1).replace(/\.0$/, "")}k` : String(count);
  return { added: `+${short(diff.added)}`, removed: `\u2212${short(diff.removed)}` };
}

/** Every id from `anchor` to `target` inclusive, in list order — a Shift-click's selection. */
export function rangeBetween(order: readonly string[], anchor: string, target: string): string[] {
  const from = order.indexOf(anchor);
  const to = order.indexOf(target);
  if (to < 0) return [];
  if (from < 0) return [target];
  return order.slice(Math.min(from, to), Math.max(from, to) + 1);
}

/**
 * Whether a row steps back — normal weight, secondary colour. T3's `shouldRecedeSidebarThread`
 * without the states Nap has no word for: anything idle and read recedes, and so does work in
 * progress, which needs watching rather than acting on. The open session never does.
 */
export function recedes(status: RowStatus | null, isOpen: boolean): boolean {
  if (isOpen) return false;
  return status === null || status.kind === "working" || status.kind === "queued";
}

export type SessionSource = { key: string; label: string; owner: string | null };

/** The key the source filter uses for every session that came from no repository. */
export const SCRATCH = "scratch";

/**
 * A row's first line: the repository a session was imported from, or Scratch. T3 calls this
 * the thread's project; Nap's glossary already uses *Project* for the row itself, so here it is
 * the session's **source**.
 */
export function sessionSource(repository: string | null): SessionSource {
  if (repository === null) return { key: SCRATCH, label: "Scratch", owner: null };
  const slash = repository.indexOf("/");
  return slash < 0
    ? { key: repository, label: repository, owner: null }
    : { key: repository, label: repository.slice(slash + 1), owner: repository.slice(0, slash) };
}

/**
 * Two letters for a source's mark, by T3 Code's monogram rule: the first word's first letter, then
 * the first digit in the rest of that word, else the last word's first letter, else the word's last
 * letter. `tab-split` is TS, `nap2-web` is N2, `storefront` is ST.
 */
export function sourceMonogram(label: string): string {
  const words = label.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const [first] = words;
  if (first === undefined) return label.slice(0, 1).toUpperCase();
  const second =
    first.slice(1).match(/\p{N}/u)?.[0] ??
    (words.length > 1 ? words[words.length - 1]?.slice(0, 1) : first.slice(1).slice(-1));
  return `${first.slice(0, 1)}${second ?? ""}`.toUpperCase();
}

/** `5m`, `3h`, `now` — T3's sidebar trims the suffix the rest of the app keeps. */
export function compactTime(iso: string, now: number): string {
  const label = relativeTime(iso, now);
  if (label === "just now") return "now";
  return label.endsWith(" ago") ? label.slice(0, -4) : label;
}

/** T3's live timer beside *Working*: seconds, then minutes, then hours and minutes. */
export function workingDuration(elapsedMs: number): string {
  const seconds = Number.isFinite(elapsedMs) ? Math.max(0, Math.floor(elapsedMs / 1000)) : 0;
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export type SnoozePreset = {
  id: "hour" | "three-hours" | "evening" | "tomorrow" | "next-week";
  label: string;
  /** When it wakes, in the reader's own clock — "6:00 PM", or "Mon 9:00 AM" a week out. */
  whenLabel: string;
  snoozedUntil: string;
};

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const EVENING_HOUR = 18;
const MORNING_HOUR = 9;

/**
 * T3's snooze menu. Evening and morning are calendar times where the reader is, and a day is a
 * calendar day rather than 24 hours — across a clock change a fixed offset lands on the wrong
 * morning. "This evening" goes once it is under an hour away, and "Next week" goes on a Sunday,
 * when it would be the same moment as "Tomorrow".
 */
export function snoozePresets(now: Date): SnoozePreset[] {
  const atHour = (base: Date, hour: number) => {
    const next = new Date(base);
    next.setHours(hour, 0, 0, 0);
    return next;
  };
  const addDays = (base: Date, days: number) => {
    const next = new Date(base);
    next.setDate(next.getDate() + days);
    return next;
  };
  const clock = (date: Date) =>
    date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const preset = (id: SnoozePreset["id"], label: string, wake: Date, whenLabel = clock(wake)) => ({
    id,
    label,
    whenLabel,
    snoozedUntil: wake.toISOString(),
  });

  const presets = [
    preset("hour", "In 1 hour", new Date(now.getTime() + HOUR_MS)),
    preset("three-hours", "In 3 hours", new Date(now.getTime() + 3 * HOUR_MS)),
  ];
  const evening = atHour(now, EVENING_HOUR);
  if (evening.getTime() - now.getTime() > HOUR_MS)
    presets.push(preset("evening", "This evening", evening));
  const tomorrow = atHour(addDays(now, 1), MORNING_HOUR);
  presets.push(preset("tomorrow", "Tomorrow", tomorrow));
  const nextWeek = atHour(addDays(now, (1 - now.getDay() + 7) % 7 || 7), MORNING_HOUR);
  if (nextWeek.getTime() !== tomorrow.getTime())
    presets.push(
      preset(
        "next-week",
        "Next week",
        nextWeek,
        `${nextWeek.toLocaleDateString(undefined, { weekday: "short" })} ${clock(nextWeek)}`,
      ),
    );
  return presets;
}

/** How long until a snoozed row wakes, rounded up — `12m`, `3h`, `2d`, or `now` once it has. */
export function snoozeWakeLabel(snoozedUntil: string, now: number): string {
  const remaining = time(snoozedUntil) - now;
  if (remaining <= 0) return "now";
  if (remaining < HOUR_MS) return `${Math.max(1, Math.ceil(remaining / 60_000))}m`;
  if (remaining < DAY_MS) return `${Math.ceil(remaining / HOUR_MS)}h`;
  return `${Math.ceil(remaining / DAY_MS)}d`;
}
