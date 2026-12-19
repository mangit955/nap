"use client";

/**
 * The thread details card: the workspace a thread runs in and the branch its work is on, one row
 * each, floating at the top right of the conversation.
 *
 * A clone of T3 Code's thread details panel — the card, its two sections, and the select, split
 * and plain rows — with each row answering for what nap has rather than what a desktop app has.
 * The workspace is always a cloud sandbox, so its row is locked; "Open in" opens the running app
 * or the branch on GitHub rather than a local editor; a project's scripts are the repository's
 * setup and development commands; and the git row publishes the branch nap verified rather than
 * committing a working tree, because nap has already committed every turn.
 *
 * Adapted from T3 Code's `ThreadDetailsPanel.tsx`, `ThreadDetailsCard.tsx`,
 * `ThreadDetailsSection.tsx`, `ThreadDetailsControl.tsx` and `threadDetailsPanelStyles.ts` (MIT —
 * see apps/web/THIRD_PARTY_NOTICES.md).
 */

import { GitPullRequest, Plus, SquareMenu, Wrench } from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { z } from "zod";
import { credentialedFetch } from "../api/credentialed-fetch.ts";
import type { FetchJson } from "../files/use-project-files.ts";
import { GITHUB_API_URL, githubRequest } from "../github/request.ts";
import type { ProjectPhase } from "../projects/project-phase.ts";
import { Tooltip } from "../ui/tooltip.tsx";
import { useBranchComparison, useProjectGitHub } from "./thread-details-git.ts";
import {
  branchUrl,
  canPublish,
  currentJob,
  detailsPresentation,
  quickAction,
} from "./thread-details-logic.ts";
import {
  BranchRow,
  ChangesRow,
  DetailsSection,
  GitActionsRow,
  OpenInRow,
  SandboxRow,
  ScriptsDialog,
} from "./thread-details-rows.tsx";
import { usePublicationAdmission } from "./use-publication-admission.ts";

/** The chat header's height: the card is placed in the canvas below it. */
const HEADER_HEIGHT = 52;
const environmentSavedSchema = z.object({ saved: z.literal(true) });

export type DetailsPresentation = "inline" | "popover";

/**
 * Whether the card shows, and how. Inline it stays open until its toggle closes it, and that
 * choice is remembered per project; as a popover it opens only when asked and closes on any
 * press outside it, the way T3 Code's does.
 */
export function useThreadDetails(key: string) {
  const id = useId();
  const [element, setElement] = useState<HTMLElement | null>(null);
  const [presentation, setPresentation] = useState<DetailsPresentation>("popover");
  const [inlineOpen, setInlineOpen] = useState(true);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const storageKey = `nap:thread-details:${key}`;

  useLayoutEffect(() => {
    setInlineOpen(readStoredOpen(storageKey));
    setPopoverOpen(false);
  }, [storageKey]);

  useLayoutEffect(() => {
    if (!element) return;
    const measure = () =>
      setPresentation(
        detailsPresentation({
          width: element.clientWidth,
          height: element.clientHeight - HEADER_HEIGHT,
        }),
      );
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);

  useEffect(() => {
    if (presentation === "inline") setPopoverOpen(false);
  }, [presentation]);

  const toggle = useCallback(() => {
    if (presentation === "popover") {
      setPopoverOpen((open) => !open);
      return;
    }
    setInlineOpen((open) => {
      writeStoredOpen(storageKey, !open);
      return !open;
    });
  }, [presentation, storageKey]);
  const dismiss = useCallback(() => setPopoverOpen(false), []);

  return {
    id,
    ref: setElement,
    presentation,
    open: presentation === "inline" ? inlineOpen : popoverOpen,
    toggle,
    dismiss,
  };
}

function readStoredOpen(key: string): boolean {
  try {
    return globalThis.localStorage?.getItem(key) !== "closed";
  } catch {
    return true;
  }
}

function writeStoredOpen(key: string, open: boolean) {
  try {
    if (open) globalThis.localStorage?.removeItem(key);
    else globalThis.localStorage?.setItem(key, "closed");
  } catch {
    // A browser refusing storage costs the remembered choice, nothing more.
  }
}

export function ThreadDetailsPanel({
  projectId,
  sessionId,
  phase,
  previewUrl,
  revision,
  replayed = true,
  sandboxId,
  id,
  presentation,
  onDismiss,
  onOpenChanges,
  onOpenPullRequests,
  onOpenRecordings,
  fetchJson = credentialedFetch,
  baseUrl = GITHUB_API_URL,
}: {
  projectId: string;
  sessionId: string | undefined;
  phase: ProjectPhase;
  previewUrl: string | undefined;
  /** Bumped by every event that may have moved the branch or a pull request. */
  revision: number;
  replayed?: boolean;
  sandboxId?: string | null | undefined;
  id?: string;
  presentation: DetailsPresentation;
  onDismiss: () => void;
  onOpenChanges: () => void;
  onOpenPullRequests: () => void;
  onOpenRecordings?: (() => void) | undefined;
  fetchJson?: FetchJson | undefined;
  baseUrl?: string;
}) {
  const github = useProjectGitHub(projectId, revision, fetchJson, baseUrl, replayed);
  const repository = github.state?.repository ?? null;
  const job = currentJob(github.state?.jobs ?? []);
  const comparison = useBranchComparison(
    replayed && github.state !== undefined ? sessionId : undefined,
    repository?.baseBranch,
    revision,
    fetchJson,
    baseUrl,
    sandboxId,
  );
  const branch = comparison?.branch || job?.headBranch || repository?.baseBranch;
  const publication = usePublicationAdmission({
    baseUrl,
    projectId,
    sessionId: job?.sessionId,
    userId: repository?.userId,
    jobId: job?.projectId === projectId && job.sessionId === sessionId ? job.jobId : undefined,
    fetchJson,
    reload: github.reload,
  });
  const [scriptsOpen, setScriptsOpen] = useState(false);
  const action = quickAction(job, publication.pending);
  const publicationError =
    publication.error ??
    (!publication.pending && job?.publishState === "failed" ? job.error : undefined);
  const clearPublicationError = publication.clearError;
  useEffect(() => {
    void job?.jobId;
    void job?.updatedAt;
    void revision;
    clearPublicationError();
  }, [job?.jobId, job?.updatedAt, revision, clearPublicationError]);

  const publish = () => {
    if (job && action.kind !== "progress" && canPublish(job)) void publication.publish();
  };

  const leave = (then: () => void) => () => {
    then();
    if (presentation === "popover") onDismiss();
  };

  const body = (
    <>
      <div className="t3-thread-details-card composer-surface nap-scroll">
        <DetailsSection title="Workspace">
          <SandboxRow state={sandboxState(phase)} />
          <OpenInRow
            targets={[
              { id: "browser", label: "Browser", url: previewUrl ?? null },
              ...(repository && branch
                ? [
                    {
                      id: "github" as const,
                      label: "GitHub",
                      url: branchUrl(
                        repository.repository.fullName,
                        job?.pushedSha !== null && job?.headBranch === branch
                          ? branch
                          : repository.baseBranch,
                      ),
                    },
                  ]
                : []),
            ]}
          />
          {onOpenRecordings && (
            <button
              type="button"
              className="t3-td-row"
              disabled={!sessionId}
              onClick={leave(onOpenRecordings)}
            >
              <SquareMenu aria-hidden="true" />
              <span className="t3-td-label">Test recordings</span>
            </button>
          )}
          {repository && (
            <button type="button" className="t3-td-row" onClick={() => setScriptsOpen(true)}>
              {repository.environment.devCommand === null ? (
                <Plus aria-hidden="true" />
              ) : (
                <Wrench aria-hidden="true" />
              )}
              <span className="t3-td-label">
                {repository.environment.devCommand === null
                  ? "Add project script"
                  : "Project scripts"}
              </span>
            </button>
          )}
        </DetailsSection>

        {sessionId !== undefined && (
          <DetailsSection title="Version Control" separated>
            {branch && (
              <BranchRow
                branch={branch}
                baseLabel={comparison?.baseLabel ?? repository?.baseBranch}
                onCompare={leave(onOpenChanges)}
              />
            )}
            {job?.pullRequestUrl && job.pullRequestNumber !== null && (
              <a
                className="t3-td-row"
                href={job.pullRequestUrl}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={`Pull request #${job.pullRequestNumber}${job.pullRequestState === "none" ? "" : `, ${PULL_REQUEST_STATE[job.pullRequestState].toLowerCase()}`}`}
              >
                <GitPullRequest aria-hidden="true" />
                <span className="t3-td-label">#{job.pullRequestNumber}</span>
                <span className="t3-td-meta">{PULL_REQUEST_STATE[job.pullRequestState]}</span>
              </a>
            )}
            {repository && (
              <GitActionsRow
                action={action}
                publishLabel={
                  job === null || !canPublish(job)
                    ? null
                    : job.pullRequestState === "open"
                      ? "Commit & push"
                      : "Commit, push & PR"
                }
                pullRequestUrl={job?.pullRequestUrl ?? null}
                onPublish={publish}
                onCheckPublication={publication.checkPublication}
                onOpenPullRequests={leave(onOpenPullRequests)}
              />
            )}
            {action.kind === "progress" && (
              <p role="status" className="t3-td-note">
                {publication.queued
                  ? "Publication queued. "
                  : publication.pending
                    ? "Publication awaiting confirmation. "
                    : "Publication in progress. "}
                Use Git action options to check status or open Pull requests to retry if
                interrupted.
              </p>
            )}
            {publicationError && (
              <p role="alert" className="t3-td-error">
                {publicationError}
              </p>
            )}
            <ChangesRow
              totals={comparison?.totals}
              partial={comparison?.partial}
              onOpen={leave(onOpenChanges)}
            />
          </DetailsSection>
        )}
      </div>
      {repository && (
        <ScriptsDialog
          open={scriptsOpen}
          environment={repository.environment}
          onClose={() => setScriptsOpen(false)}
          onSave={async (environment) => {
            const result = await githubRequest(
              fetchJson,
              `${baseUrl}/projects/${projectId}/github/environment`,
              environmentSavedSchema,
              {
                method: "PATCH",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(environment),
              },
            );
            if (result.ok) await github.reload();
            return result;
          }}
        />
      )}
    </>
  );
  return (
    <DetailsFrame id={id} presentation={presentation} onDismiss={onDismiss}>
      {body}
    </DetailsFrame>
  );
}

export type DraftSource = {
  fullName: string;
  baseBranch: string;
  devCommand: string | null;
};

/**
 * The card before a session exists: what the first message will start, as T3 Code shows it on a
 * new thread. A cloud sandbox, nothing serving yet, and — with a repository chosen — the branch
 * the work will start from. Every repository setting is still the composer's, so the rows that
 * would edit one hand back to it rather than saving anything themselves.
 */
export function DraftThreadDetails({
  id,
  source,
  presentation,
  onDismiss,
  onEditSource,
}: {
  id?: string;
  source: DraftSource | null;
  presentation: DetailsPresentation;
  onDismiss: () => void;
  onEditSource: () => void;
}) {
  const edit = () => {
    onEditSource();
    if (presentation === "popover") onDismiss();
  };
  return (
    <DetailsFrame id={id} presentation={presentation} onDismiss={onDismiss}>
      <div className="t3-thread-details-card composer-surface nap-scroll">
        <DetailsSection title="Workspace">
          <SandboxRow state="starts with your first message" />
          <OpenInRow
            targets={[
              { id: "browser", label: "Browser", url: null },
              ...(source
                ? [
                    {
                      id: "github" as const,
                      label: "GitHub",
                      url: branchUrl(source.fullName, source.baseBranch),
                    },
                  ]
                : []),
            ]}
          />
          {source && (
            <button type="button" className="t3-td-row" onClick={edit}>
              {source.devCommand === null ? (
                <Plus aria-hidden="true" />
              ) : (
                <Wrench aria-hidden="true" />
              )}
              <span className="t3-td-label">
                {source.devCommand === null ? "Add project script" : "Project scripts"}
              </span>
            </button>
          )}
        </DetailsSection>
        {source && (
          <DetailsSection title="Version Control" separated>
            <BranchRow branch={source.baseBranch} baseLabel={undefined} onChangeBase={edit} />
            <GitActionsRow
              action={quickAction(null, false)}
              publishLabel={null}
              pullRequestUrl={null}
              onPublish={() => {}}
            />
            <ChangesRow totals={{ additions: 0, deletions: 0 }} />
          </DetailsSection>
        )}
      </div>
    </DetailsFrame>
  );
}

/**
 * The card's outer box. A non-modal dialog when it opens over the conversation, which closes on
 * Escape from inside it or a press anywhere but itself, its toggle, or a menu it opened; beside
 * the conversation, a complementary landmark that stays until its toggle closes it.
 */
function DetailsFrame({
  id,
  presentation,
  onDismiss,
  children,
}: {
  id?: string | undefined;
  presentation: DetailsPresentation;
  onDismiss: () => void;
  children: ReactNode;
}) {
  const card = useRef<HTMLElement | null>(null);
  const setCard = useCallback((element: HTMLElement | null) => {
    card.current = element;
  }, []);
  useLayoutEffect(() => {
    if (presentation !== "popover") return;
    const element = card.current;
    const trigger = element?.parentElement?.querySelector<HTMLElement>(
      "[data-thread-details-toggle]",
    );
    element?.focus();
    return () => {
      if (element?.contains(document.activeElement) || document.activeElement === document.body)
        trigger?.focus();
    };
  }, [presentation]);
  useEffect(() => {
    if (presentation !== "popover") return;
    const press = (event: PointerEvent) => {
      if (!(event.target instanceof Element)) return;
      if (card.current?.contains(event.target)) return;
      if (event.target.closest("[data-thread-details-toggle], [data-thread-details-menu]")) return;
      onDismiss();
    };
    const escapeKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (!(event.target instanceof Element) || event.target.closest("dialog") !== card.current)
        return;
      event.preventDefault();
      onDismiss();
      card.current?.parentElement
        ?.querySelector<HTMLElement>("[data-thread-details-toggle]")
        ?.focus();
    };
    document.addEventListener("pointerdown", press);
    document.addEventListener("keydown", escapeKey);
    return () => {
      document.removeEventListener("pointerdown", press);
      document.removeEventListener("keydown", escapeKey);
    };
  }, [presentation, onDismiss]);
  return presentation === "popover" ? (
    <dialog
      id={id}
      ref={setCard}
      tabIndex={-1}
      open
      aria-label="Thread details"
      className="t3-thread-details"
      data-presentation={presentation}
    >
      {children}
    </dialog>
  ) : (
    <aside
      id={id}
      ref={setCard}
      aria-label="Thread details"
      className="t3-thread-details"
      data-presentation={presentation}
    >
      {children}
    </aside>
  );
}

/** The header button that shows and hides the card: T3 Code's thread panel toggle. */
export function ThreadDetailsToggle({
  open,
  onToggle,
  className = "t3-icon-button",
  presentation = "inline",
  controls,
}: {
  open: boolean;
  onToggle: () => void;
  className?: string;
  presentation?: DetailsPresentation | undefined;
  controls?: string | undefined;
}) {
  return (
    // To the left, since the card it opens hangs below it.
    <Tooltip label="Thread details" side="left">
      <button
        type="button"
        className={className}
        aria-label="Toggle thread details panel"
        aria-pressed={open}
        aria-expanded={open}
        aria-haspopup={presentation === "popover" ? "dialog" : undefined}
        aria-controls={open ? controls : undefined}
        data-thread-details-toggle=""
        onClick={onToggle}
      >
        <SquareMenu />
      </button>
    </Tooltip>
  );
}

const PULL_REQUEST_STATE = { none: "", open: "Open", closed: "Closed", merged: "Merged" };

function sandboxState(phase: ProjectPhase): string {
  switch (phase.kind) {
    case "running":
    case "no-preview":
      return "running";
    case "starting":
    case "opening":
      return "starting";
    case "put-away":
      return "put away";
    case "failed":
      return "failed to start";
    case "idle":
      return "not started";
  }
}
