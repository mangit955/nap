"use client";

/**
 * Two pieces of the session list (`session-list.tsx`) that hold no state of the list's own:
 * a row's plain shell before the drag layer loads, and the bar a multi-selection shows.
 */

import { X } from "lucide-react";
import type { ReactNode } from "react";

export type ShellProps = {
  id: string;
  marker?: boolean;
  disabled?: boolean;
  as?: "li" | "div";
  className?: string;
  children?: ReactNode;
};

/** A row's `<li>` before the drag layer has loaded, or where nothing can be dragged. */
export function PlainShell({ id, marker, as: Element = "li", className, children }: ShellProps) {
  return (
    <Element data-row-id={marker ? undefined : id} className={className}>
      {children}
    </Element>
  );
}

/** What a multi-selection can do, in a bar over the list while there is one. */
export function BulkBar({
  count,
  canSettle,
  canPark,
  canDelete,
  onSettle,
  onArchive,
  onDelete,
  onClear,
}: {
  count: number;
  canSettle: boolean;
  canPark: boolean;
  canDelete: boolean;
  onSettle: () => void;
  onArchive: () => void;
  onDelete: () => void;
  onClear: () => void;
}) {
  const button =
    "rounded-md px-2 py-1 text-ink-2 hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-accent";
  return (
    <div
      role="toolbar"
      aria-label="Selected sessions"
      className="sticky top-0 z-10 mb-1 flex items-center gap-0.5 rounded-md border border-edge bg-field px-2 py-1 text-xs shadow-card-drop"
    >
      <span className="flex-1 text-ink-2" aria-live="polite">
        {count} selected
      </span>
      {canSettle && (
        <button type="button" className={button} onClick={onSettle}>
          Settle
        </button>
      )}
      {canPark && (
        <button type="button" className={button} onClick={onArchive}>
          Archive
        </button>
      )}
      {canDelete && (
        <button
          type="button"
          className={`${button} text-danger hover:text-danger`}
          onClick={onDelete}
        >
          Delete
        </button>
      )}
      <button type="button" aria-label="Clear selection" className={button} onClick={onClear}>
        <X aria-hidden className="size-3.5" />
      </button>
    </div>
  );
}
