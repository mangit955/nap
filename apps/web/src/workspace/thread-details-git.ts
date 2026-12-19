/**
 * What the thread details card (`thread-details.tsx`) reads from the server: the project's
 * repository and jobs, and how far the sandbox's branch is from its base.
 */

import { GitComparisonSchema } from "@nap/shared/git-protocol";
import { type ProjectGitHub, ProjectGitHubSchema } from "@nap/shared/github-protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import type { FetchJson } from "../files/use-project-files.ts";
import { githubRequest } from "../github/request.ts";
import { diffTotals } from "./thread-details-logic.ts";

/**
 * The project's repository and jobs, for the card alone.
 *
 * Its own request rather than the pull requests panel's state: that panel is mounted only while
 * its tab is open, and the card is open far more often than the tab. A failure, or a guest the
 * server will not answer, reads as no repository — the card then shows what every project has.
 */
export function useProjectGitHub(
  projectId: string,
  revision: number,
  fetchJson: FetchJson,
  baseUrl: string,
  enabled: boolean,
) {
  const [state, setState] = useState<ProjectGitHub | null>();
  const latest = useRef(0);
  const reload = useCallback(async () => {
    const request = ++latest.current;
    const result = await githubRequest(
      fetchJson,
      `${baseUrl}/projects/${projectId}/github`,
      ProjectGitHubSchema,
    );
    if (request === latest.current)
      setState((current) => (result.ok ? result.value : (current ?? null)));
    return { ...result, applied: result.ok && request === latest.current };
  }, [projectId, fetchJson, baseUrl]);
  useEffect(() => {
    void revision;
    if (!enabled) return;
    void reload();
    return () => {
      latest.current += 1;
    };
  }, [reload, revision, enabled]);
  return { state, reload };
}

type BranchComparison = {
  branch: string;
  baseLabel: string;
  totals: { additions: number; deletions: number };
  partial: boolean;
};

/** The branch the sandbox has checked out, and how far it is from its base. */
export function useBranchComparison(
  sessionId: string | undefined,
  baseBranch: string | undefined,
  revision: number,
  fetchJson: FetchJson,
  baseUrl: string,
  sandboxId: string | null | undefined,
): BranchComparison | undefined {
  const [comparison, setComparison] = useState<BranchComparison>();
  useEffect(() => {
    void revision;
    void sandboxId;
    setComparison(undefined);
    if (sessionId === undefined) return;
    let cancelled = false;
    const query = new URLSearchParams({ scope: "branch" });
    if (baseBranch) query.set("base", baseBranch);
    void githubRequest(
      fetchJson,
      `${baseUrl}/sessions/${encodeURIComponent(sessionId)}/changes?${query}`,
      GitComparisonSchema,
    ).then((result) => {
      if (cancelled || !result.ok || !result.value.ready) return;
      setComparison({
        branch: result.value.branch,
        baseLabel: result.value.baseLabel,
        totals: diffTotals(result.value.files),
        partial: result.value.truncated || result.value.files.some((file) => file.truncated),
      });
    });
    return () => {
      cancelled = true;
    };
  }, [sessionId, baseBranch, revision, fetchJson, baseUrl, sandboxId]);
  return comparison;
}
