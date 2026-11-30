"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { useEffect } from "react";
import { ConnectionsOverview } from "../settings/connections-overview.tsx";
import { useSettingsDraft } from "../settings/settings-draft.ts";
import { GitHubConnections } from "./connections.tsx";

/** Settings → Connections → GitHub. The settings frame has already checked for an account. */
export function LiveGitHubConnections() {
  const github = useSearchParams().get("github");
  return <GitHubConnections callbackStatus={github ?? undefined} draftId={useSettingsDraft()} />;
}

/** Settings → Connections. The settings frame has already checked for an account. */
export function LiveConnectionsOverview() {
  const router = useRouter();
  const draftId = useSettingsDraft();
  const github = useSearchParams().get("github");
  // GitHub's callback result belongs to the GitHub page. An API deployed before that page
  // existed still returns here, so its result is passed along rather than dropped. Done in the
  // browser because the page is prerendered and never sees the query on the server.
  useEffect(() => {
    if (github !== null)
      router.replace(
        `/settings/connections/github?github=${encodeURIComponent(github)}${draftId ? `&draft=${draftId}` : ""}`,
      );
  }, [github, draftId, router]);
  if (github !== null) return null;
  return <ConnectionsOverview draftId={draftId} />;
}
