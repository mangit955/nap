import { type SessionSummary, sessionSection } from "@nap/shared/session-navigation";
import type { ApplyOptions, NavigationStep } from "../projects/use-session-navigation.ts";
import { showToast } from "../ui/toasts.ts";
import { seenChange } from "./session-rows.ts";

/** A row that is working or queued, which settle, snooze, archive and bulk delete leave alone. */
export const working = (row: SessionSummary) =>
  row.activity === "working" || row.activity === "queued";

/**
 * What the session list (`session-list.tsx`) does to rows: every change ends as `NavigationStep`s
 * handed to `onApply`. Built afresh on each render of the list, from that render's values.
 */
export function sessionActions({
  onApply,
  byId,
  now,
  onDelete,
}: {
  onApply: ((steps: NavigationStep[], options?: ApplyOptions) => Promise<boolean>) | undefined;
  byId: ReadonlyMap<string, SessionSummary>;
  now: number;
  onDelete: ((id: string) => void) | undefined;
}) {
  const apply = (steps: NavigationStep[], options?: ApplyOptions) => {
    if (!onApply || steps.length === 0) return;
    void (options ? onApply(steps, options) : onApply(steps));
  };
  const rowsFor = (ids: readonly string[]) =>
    ids.flatMap((id) => {
      const row = byId.get(id);
      return row ? [row] : [];
    });
  const counted = (verb: string, count: number) => (count > 1 ? `${verb} ${count} sessions` : verb);
  const changeEach = (
    rows: readonly SessionSummary[],
    change: (row: SessionSummary) => NavigationStep | null,
    verb: string | undefined,
  ) => {
    const steps = rows.flatMap((row) => {
      const step = change(row);
      return step ? [step] : [];
    });
    apply(steps, { label: verb === undefined ? undefined : counted(verb, steps.length) });
  };
  const actions = {
    pin(row: SessionSummary, pinned: boolean) {
      changeEach(
        [row],
        () => ({ kind: "change", projectId: row.projectId, change: { kind: "pin", pinned } }),
        pinned ? "Pinned" : "Unpinned",
      );
    },
    settle(ids: readonly string[], value: boolean) {
      changeEach(
        rowsFor(ids),
        (row) =>
          (sessionSection(row, now) === "done") === value || (value && working(row))
            ? null
            : { kind: "change", projectId: row.projectId, change: { kind: "done", value } },
        value ? undefined : "Un-settled",
      );
    },
    snooze(ids: readonly string[], until: string | null) {
      changeEach(
        rowsFor(ids),
        (row) =>
          until !== null && working(row)
            ? null
            : { kind: "change", projectId: row.projectId, change: { kind: "snooze", until } },
        until === null ? "Woken" : "Snoozed",
      );
    },
    archive(ids: readonly string[]) {
      changeEach(
        rowsFor(ids),
        (row) =>
          working(row)
            ? null
            : {
                kind: "change",
                projectId: row.projectId,
                change: { kind: "archive", value: true },
              },
        "Archived",
      );
    },
    markUnread(row: SessionSummary, unread: boolean) {
      apply([
        {
          kind: "change",
          projectId: row.projectId,
          // The later of the two, so marking read covers the finished turn that made it Done.
          change: {
            kind: "read",
            at:
              row.turnFinishedAt !== null &&
              (row.activityAt === null || row.turnFinishedAt > row.activityAt)
                ? row.turnFinishedAt
                : row.activityAt,
            unread,
          },
        },
      ]);
    },
    seen(row: SessionSummary, quiet: boolean) {
      const change = seenChange(row, Date.now());
      if (change) apply([{ kind: "change", projectId: row.projectId, change }], { quiet });
    },
    remove(ids: readonly string[]) {
      for (const id of ids) onDelete?.(id);
    },
    async copy(text: string, what: string) {
      try {
        await navigator.clipboard.writeText(text);
        showToast({ title: `${what} copied`, description: text });
      } catch {
        showToast({
          title: "Could not copy",
          description: "Check clipboard access and try again.",
          tone: "error",
        });
      }
    },
  };
  return { apply, rowsFor, actions };
}
