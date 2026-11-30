"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect } from "react";
import { ConnectionsOverview } from "../settings/connections-overview.tsx";
import { useSettingsDraft } from "../settings/settings-frame.tsx";
import { BUTTON } from "../settings/settings-ui.tsx";
import { GithubIcon } from "../ui/icons.tsx";
import { GitHubConnections } from "./connections.tsx";
import { GuestSignIn } from "./guest-sign-in.tsx";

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

/** What a guest sees in place of any Connections page: connections need a permanent account. */
export function ConnectGitHub() {
  return (
    <main className="flex min-h-dvh items-center justify-center bg-surface px-4 py-16 text-ink">
      <section
        aria-labelledby="connect-github-title"
        className="nap-pop w-full max-w-md rounded-2xl border border-edge bg-panel shadow-raised"
      >
        <div className="flex items-start gap-4 px-6 pt-6 pb-5">
          <span
            aria-hidden="true"
            className="grid size-10 shrink-0 place-items-center rounded-full border border-edge bg-field text-ink"
          >
            <GithubIcon className="size-5" />
          </span>
          <div className="min-w-0 flex-1 pt-0.5">
            <h1 id="connect-github-title" className="text-[15px] font-medium text-ink">
              Connect GitHub
            </h1>
            <p className="mt-0.5 text-[13px] text-muted">
              Open pull requests, and answer review comments and CI failures.
            </p>
          </div>
        </div>
        <GuestSignIn
          dismiss={
            <Link href="/dashboard" className={BUTTON}>
              Back to workspace
            </Link>
          }
        />
      </section>
    </main>
  );
}
