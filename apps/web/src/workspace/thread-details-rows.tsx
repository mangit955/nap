"use client";

/**
 * The thread details card's rows: T3 Code's section, select, split and plain rows, the menu a
 * row opens and the project scripts dialog. `thread-details.tsx` decides which rows a card
 * has; these draw them.
 *
 * Adapted from T3 Code's `ThreadDetailsSection.tsx`, `ThreadDetailsControl.tsx` and
 * `threadDetailsPanelStyles.ts` (MIT — see apps/web/THIRD_PARTY_NOTICES.md).
 */

import type { RepositoryEnvironment } from "@nap/shared/github-protocol";
import {
  Check,
  ChevronDown,
  Cloud,
  Copy,
  FileDiff,
  Folder,
  GitBranch,
  GitCompareArrows,
  GitPullRequest,
  Globe,
  LoaderCircle,
} from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { EnvironmentSettings } from "../github/environment-settings.tsx";
import { CloseIcon, GithubIcon } from "../ui/icons.tsx";
import { moveMenuFocus } from "../ui/menu-keys.ts";
import { formatDiffCount, type quickAction } from "./thread-details-logic.ts";

/** Locked, as T3 Code locks a thread's workspace once it has started: nap has only the one. */
export function SandboxRow({ state }: { state: string }) {
  return (
    <p className="t3-td-row" data-locked="" title={`Cloud sandbox · ${state}`}>
      <span className="t3-td-icons">
        <Cloud aria-hidden="true" />
        <Folder aria-hidden="true" />
      </span>
      <span className="t3-td-label">Cloud sandbox</span>
      <span className="sr-only">, {state}</span>
    </p>
  );
}

export function ChangesRow({
  totals,
  partial = false,
  onOpen,
}: {
  totals: { additions: number; deletions: number } | undefined;
  partial?: boolean | undefined;
  onOpen?: (() => void) | undefined;
}) {
  return (
    <button
      type="button"
      className="t3-td-row"
      aria-label={`Changes, ${countsLabel(totals)}${partial ? ", partial totals" : ""}`}
      disabled={onOpen === undefined}
      onClick={onOpen}
    >
      <FileDiff aria-hidden="true" />
      <span className="t3-td-label">Changes</span>
      <span className="t3-td-counts" aria-hidden="true">
        {totals ? (
          <>
            {partial && <span>Partial</span>}
            <span className="t3-additions">+{formatDiffCount(totals.additions)}</span>
            <span className="t3-deletions">-{formatDiffCount(totals.deletions)}</span>
          </>
        ) : (
          <span>Not counted yet</span>
        )}
      </span>
    </button>
  );
}

function countsLabel(totals: { additions: number; deletions: number } | undefined): string {
  if (totals === undefined) return "not counted yet";
  const { additions, deletions } = totals;
  return `${formatDiffCount(additions)} lines added, ${formatDiffCount(deletions)} removed`;
}

/** T3 Code's section: a padded block, ruled off from the one above it. */
export function DetailsSection({
  title,
  separated = false,
  children,
}: {
  title: string;
  separated?: boolean;
  children: ReactNode;
}) {
  return (
    <section aria-label={title} className="t3-td-section" data-separated={separated || undefined}>
      {children}
    </section>
  );
}

type OpenInTarget = { id: "browser" | "github"; label: string; url: string | null };
const OPEN_IN_KEY = "nap:open-in";

/**
 * T3 Code's "Open in" split: the primary half opens the preferred target, the chevron chooses
 * which target is preferred. Choosing does not open anything, as in T3 Code.
 */
export function OpenInRow({ targets }: { targets: OpenInTarget[] }) {
  const [preferred, setPreferred] = useState<OpenInTarget["id"]>("browser");
  useEffect(() => {
    try {
      const stored = globalThis.localStorage?.getItem(OPEN_IN_KEY);
      if (stored === "browser" || stored === "github") setPreferred(stored);
    } catch {
      // Unreadable storage leaves the default.
    }
  }, []);
  const target = targets.find((item) => item.id === preferred) ?? targets[0];
  const choose = (id: OpenInTarget["id"]) => {
    setPreferred(id);
    try {
      globalThis.localStorage?.setItem(OPEN_IN_KEY, id);
    } catch {
      // As above.
    }
  };
  if (target === undefined) return null;
  return (
    <SplitRow
      label="Open in"
      primary={
        <button
          type="button"
          className="t3-td-split-primary"
          disabled={target.url === null}
          title={target.url === null ? "Nothing is serving yet" : target.url}
          onClick={() => {
            if (target.url) window.open(target.url, "_blank", "noopener,noreferrer");
          }}
        >
          <TargetIcon id={target.id} />
          <span className="t3-td-label">Open in {target.label}</span>
        </button>
      }
      menuLabel="Choose where to open"
      menu={(close) =>
        targets.map((item) => (
          <button
            key={item.id}
            type="button"
            role="menuitemradio"
            aria-checked={item.id === target.id}
            onClick={() => {
              choose(item.id);
              close();
            }}
          >
            <TargetIcon id={item.id} />
            <span className="t3-td-menu-label">{item.label}</span>
            {item.id === target.id && <Check aria-hidden="true" className="t3-td-menu-check" />}
          </button>
        ))
      }
    />
  );
}

function TargetIcon({ id }: { id: OpenInTarget["id"] }) {
  return id === "github" ? <GithubIcon className="t3-td-brand" /> : <Globe aria-hidden="true" />;
}

/** The branch as T3 Code's select row; nap does not switch branches, so its menu does not offer to. */
export function BranchRow({
  branch,
  baseLabel,
  onCompare,
  onChangeBase,
}: {
  branch: string;
  baseLabel: string | undefined;
  /** Absent before there is a sandbox to compare in. */
  onCompare?: (() => void) | undefined;
  /** Present before a session starts, while its base branch is still the composer's to choose. */
  onChangeBase?: (() => void) | undefined;
}) {
  const anchor = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const [copyError, setCopyError] = useState<string>();
  return (
    <div ref={anchor} className="t3-td-anchor">
      <button
        type="button"
        className="t3-td-row"
        data-select=""
        aria-label={`Branch ${branch}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="t3-td-select-label">
          <GitBranch aria-hidden="true" />
          <span className="t3-td-label">{branch}</span>
        </span>
        <span className="t3-td-select-icon">
          <ChevronDown aria-hidden="true" />
        </span>
      </button>
      <DetailsMenu
        id={menuId}
        label="Branch"
        anchor={anchor}
        open={open}
        onClose={() => setOpen(false)}
      >
        <button
          type="button"
          role="menuitemradio"
          aria-checked="true"
          onClick={() => setOpen(false)}
        >
          <GitBranch aria-hidden="true" />
          <span className="t3-td-menu-label">{branch}</span>
          <Check aria-hidden="true" className="t3-td-menu-check" />
        </button>
        {onCompare && (
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onCompare();
            }}
          >
            <GitCompareArrows aria-hidden="true" />
            <span className="t3-td-menu-label">
              {baseLabel ? `Compare with ${baseLabel}` : "View changes"}
            </span>
          </button>
        )}
        {onChangeBase && (
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onChangeBase();
            }}
          >
            <GitBranch aria-hidden="true" />
            <span className="t3-td-menu-label">Change base branch</span>
          </button>
        )}
        <button
          type="button"
          role="menuitem"
          onClick={async () => {
            setOpen(false);
            setCopyError(undefined);
            const failure = "Could not copy the branch name. Copy it from the branch row.";
            if (!navigator.clipboard) {
              setCopyError(failure);
              return;
            }
            try {
              await navigator.clipboard.writeText(branch);
            } catch {
              setCopyError(failure);
            }
          }}
        >
          <Copy aria-hidden="true" />
          <span className="t3-td-menu-label">Copy branch name</span>
        </button>
      </DetailsMenu>
      {copyError && (
        <p role="alert" className="t3-td-error">
          {copyError}
        </p>
      )}
    </div>
  );
}

export function GitActionsRow({
  action,
  publishLabel,
  pullRequestUrl,
  onPublish,
  onOpenPullRequests,
  onCheckPublication,
}: {
  action: ReturnType<typeof quickAction>;
  publishLabel: string | null;
  pullRequestUrl: string | null;
  onPublish: () => void;
  /** Absent before a session starts: there is no project for the panel to list them for. */
  onOpenPullRequests?: (() => void) | undefined;
  onCheckPublication?: (() => void) | undefined;
}) {
  const [hintOpen, setHintOpen] = useState(false);
  const hintId = useId();
  const primary =
    action.kind === "progress" ? (
      <button type="button" className="t3-td-split-primary" disabled aria-busy="true">
        <LoaderCircle aria-hidden="true" className="t3-td-spin" />
        <span className="t3-td-label">{action.label}</span>
      </button>
    ) : (
      <button
        type="button"
        className="t3-td-split-primary"
        aria-disabled={action.kind === "hint" || undefined}
        title={action.kind === "hint" ? action.hint : undefined}
        aria-describedby={action.kind === "hint" && hintOpen ? hintId : undefined}
        onClick={() => {
          if (action.kind === "hint") setHintOpen(true);
          if (action.kind === "publish") onPublish();
          if (action.kind === "open") window.open(action.url, "_blank", "noopener,noreferrer");
        }}
      >
        <GithubIcon className="t3-td-brand" />
        <span className="t3-td-label">{action.label}</span>
      </button>
    );
  return (
    <>
      <SplitRow
        label="Git actions"
        busy={action.kind === "progress"}
        primary={primary}
        menuLabel="Git action options"
        menuEmpty={publishLabel === null && pullRequestUrl === null && !onOpenPullRequests}
        menu={(close) => (
          <>
            {publishLabel !== null && action.kind !== "progress" && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  close();
                  onPublish();
                }}
              >
                <GithubIcon className="t3-td-brand" />
                <span className="t3-td-menu-label">{publishLabel}</span>
              </button>
            )}
            {action.kind === "progress" && onCheckPublication && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  close();
                  onCheckPublication();
                }}
              >
                <GitCompareArrows aria-hidden="true" />
                <span className="t3-td-menu-label">Check publication status</span>
              </button>
            )}
            {pullRequestUrl !== null && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  close();
                  window.open(pullRequestUrl, "_blank", "noopener,noreferrer");
                }}
              >
                <GitPullRequest aria-hidden="true" />
                <span className="t3-td-menu-label">View PR</span>
              </button>
            )}
            {onOpenPullRequests && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  close();
                  onOpenPullRequests();
                }}
              >
                <GitCompareArrows aria-hidden="true" />
                <span className="t3-td-menu-label">Pull requests</span>
              </button>
            )}
          </>
        )}
      />
      {action.kind === "hint" && hintOpen && (
        <p id={hintId} role="status" className="t3-td-note">
          {action.hint}
        </p>
      )}
    </>
  );
}

/** T3 Code's split control: a primary action and a chevron, one rounded group with a rule between. */
function SplitRow({
  label,
  primary,
  menuLabel,
  menu,
  busy = false,
  menuEmpty = false,
}: {
  label: string;
  primary: ReactNode;
  menuLabel: string;
  menu: (close: () => void) => ReactNode;
  busy?: boolean;
  /** Keeps the chevron, as T3 Code does, but disabled rather than opening nothing. */
  menuEmpty?: boolean;
}) {
  const anchor = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const menuId = useId();
  return (
    // biome-ignore lint/a11y/useSemanticElements: one control split in two, not a form section; a fieldset brings its own border and form semantics
    <div
      ref={anchor}
      role="group"
      aria-label={label}
      className="t3-td-split t3-td-anchor"
      data-busy={busy || undefined}
      data-open={open || undefined}
    >
      {primary}
      <span aria-hidden="true" className="t3-td-split-rule" />
      <button
        type="button"
        className="t3-td-split-secondary"
        aria-label={menuLabel}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        disabled={menuEmpty}
        onClick={() => setOpen((value) => !value)}
      >
        <ChevronDown aria-hidden="true" />
      </button>
      <DetailsMenu
        id={menuId}
        label={menuLabel}
        anchor={anchor}
        open={open}
        onClose={() => setOpen(false)}
      >
        {menu(() => setOpen(false))}
      </DetailsMenu>
    </div>
  );
}

/**
 * A row's menu, as wide as the row and opening below it.
 *
 * Portalled to the body and placed against the row's box: the card scrolls and is glass, and
 * both an overflow and a backdrop filter would clip a menu drawn inside it.
 */
function DetailsMenu({
  id,
  label,
  anchor,
  open,
  onClose,
  children,
}: {
  id: string;
  label: string;
  anchor: RefObject<HTMLElement | null>;
  open: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ top: number; left: number; width: number }>();

  useLayoutEffect(() => {
    if (!open) return;
    const box = anchor.current?.getBoundingClientRect();
    if (box) setPlace({ top: box.bottom + 4, left: box.left, width: box.width });
    menu.current?.querySelector<HTMLButtonElement>("button:not([disabled])")?.focus();
  }, [open, anchor]);

  useEffect(() => {
    if (!open) return;
    const press = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return;
      if (menu.current?.contains(event.target) || anchor.current?.contains(event.target)) return;
      onClose();
    };
    // The row it hangs from moves with the card, so the menu closes rather than float away.
    const away = (event: Event) => {
      if (
        event.type === "scroll" &&
        (!(event.target instanceof Node) || !event.target.contains(anchor.current))
      )
        return;
      onClose();
    };
    document.addEventListener("pointerdown", press);
    window.addEventListener("resize", away);
    window.addEventListener("scroll", away, true);
    return () => {
      document.removeEventListener("pointerdown", press);
      window.removeEventListener("resize", away);
      window.removeEventListener("scroll", away, true);
    };
  }, [open, onClose, anchor]);

  if (!open || typeof document === "undefined") return null;
  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      onClose();
      anchor.current?.querySelector<HTMLElement>("[aria-haspopup]")?.focus();
      return;
    }
    if (event.key === "Tab") {
      anchor.current?.querySelector<HTMLElement>("[aria-haspopup]")?.focus();
      onClose();
    }
    moveMenuFocus(event);
  };
  return createPortal(
    <div
      ref={menu}
      id={id}
      role="menu"
      aria-label={label}
      data-open="true"
      data-thread-details-menu=""
      className="t3-td-menu composer-surface nap-float"
      style={place}
      onKeyDown={keys}
      onClickCapture={(event) => {
        if (event.target instanceof Element && event.target.closest("button:not([disabled])"))
          anchor.current?.querySelector<HTMLElement>("[aria-haspopup]")?.focus();
      }}
    >
      {children}
    </div>,
    document.body,
  );
}

export function ScriptsDialog({
  open,
  environment,
  onClose,
  onSave,
}: {
  open: boolean;
  environment: RepositoryEnvironment;
  onClose: () => void;
  onSave: (
    environment: RepositoryEnvironment,
  ) => Promise<{ ok: true } | { ok: false; error: string }>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ error: boolean; text: string }>();
  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (open && !element.open) {
      setMessage(undefined);
      element.showModal?.();
      element.focus();
    }
    if (!open && element.open) element.close?.();
  }, [open]);
  return (
    <dialog
      ref={dialog}
      aria-labelledby={titleId}
      tabIndex={-1}
      closedby="any"
      onClose={onClose}
      className="nap-dialog m-auto max-h-[85dvh] w-[calc(100%-2rem)] max-w-lg overflow-y-auto dialog-glass rounded-[14px] border p-0 text-ink outline-none"
    >
      {open && (
        <>
          <div className="flex items-start gap-4 px-6 pt-6 pb-2">
            <div className="min-w-0 flex-1 pt-0.5">
              <h2 id={titleId} className="text-[15px] font-medium text-ink">
                Project scripts
              </h2>
              <p className="mt-0.5 text-[13px] text-muted">
                The commands that set up this repository and serve its preview.
              </p>
            </div>
            <button
              type="button"
              aria-label="Close project scripts"
              onClick={onClose}
              className="-mt-1 -mr-2 flex size-8 shrink-0 items-center justify-center rounded-full text-muted transition-colors hover:bg-hover hover:text-ink"
            >
              <CloseIcon className="size-4" />
            </button>
          </div>
          <div className="px-6 pb-6">
            <EnvironmentSettings
              environment={environment}
              busy={busy}
              defaultExpanded
              onSave={async (next) => {
                setBusy(true);
                const result = await onSave(next);
                setBusy(false);
                setMessage(
                  result.ok
                    ? {
                        error: false,
                        text: "Saved. Put the project away and resume it to apply these scripts.",
                      }
                    : { error: true, text: result.error },
                );
                return result.ok;
              }}
            />
            {message && (
              <p
                role={message.error ? "alert" : "status"}
                className={`mt-4 text-xs ${message.error ? "text-danger" : "text-muted"}`}
              >
                {message.text}
              </p>
            )}
          </div>
        </>
      )}
    </dialog>
  );
}
