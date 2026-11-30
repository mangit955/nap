"use client";

import { usePathname, useRouter } from "next/navigation";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiKeyPanel } from "../account/api-key-panel.tsx";
import { useApiKey } from "../account/use-api-key.ts";
import { authClient } from "../auth/client.ts";
import { CHAT_LANE } from "../chat/chat-lane.ts";
import { TranscriptBlocks } from "../chat/transcript-skeleton.tsx";
import { Dashboard } from "../dashboard/dashboard.tsx";
import type { FetchJson } from "../files/use-project-files.ts";
import { prefetchProject } from "../projects/project-prefetch.ts";
import { SpinnerIcon } from "../ui/icons.tsx";
import { projectIdOf } from "../workspace/open-project.ts";
import { SessionSidebar } from "../workspace/session-sidebar.tsx";
import { AppFrameContext, type AppFrameValue, type FrameUser } from "./app-frame-context.ts";

/**
 * Everything on the dashboard and on a project's page that is not the page itself: the sign-in
 * gate, the frame, the sidebar and the API-key panel.
 *
 * Rendered by the `(app)` layout rather than by either page, so that it stays mounted when the
 * page changes. Next keeps a layout across a navigation between the segments below it, and
 * remounts a page whose segment changed — so a sidebar inside a page was rebuilt, its list
 * fetched again and its scroll lost, on every move between the dashboard and a project and on
 * every switch between projects; and the row a double-click's first click opened was gone before
 * its second. The project comes from the pathname, since a layout is not handed the params of
 * the segments below it, and a sidebar switch changes no params at all — see `open-project.ts`.
 */
export function AppFrame({
  children,
  fetchJson,
}: {
  children: ReactNode;
  /** How the early project request goes out. Production passes nothing; see `AppShell`. */
  fetchJson?: FetchJson | undefined;
}) {
  const { data, isPending } = authClient.useSession();
  const router = useRouter();
  const pathname = usePathname();
  const projectId = projectIdOf(pathname);
  useEffect(() => {
    if (!isPending && !data) router.replace("/sign-in");
  }, [isPending, data, router]);
  // The project, asked for while the session is still being checked rather than after: the two
  // are independent round trips, and the workspace reads this answer once it mounts. Only while
  // the check is pending — once a session is known the workspace mounts at once and asks itself.
  // See `projects/project-prefetch.ts`.
  // biome-ignore lint/correctness/useExhaustiveDependencies: an inline `fetchJson` is not a new project
  useEffect(() => {
    if (isPending && projectId !== undefined)
      prefetchProject(projectId, fetchJson === undefined ? {} : { fetchJson });
  }, [isPending, projectId]);

  // **Nothing below is mounted until there is somebody to draw it for**, and that is about
  // requests rather than looks: the session list answers 401 to a caller it does not recognise,
  // and a 401 sends the browser to `/sign-in?expired=1` — telling a visitor who has never signed
  // in that their session ran out. Drawing the frame and ignoring the answer would still ask.
  if (!data) {
    if (pathname === "/dashboard")
      return isPending ? (
        <main
          aria-label="Loading dashboard"
          aria-live="polite"
          className="flex min-h-dvh flex-col items-center justify-center gap-4 bg-surface text-ink-2"
          role="status"
        >
          <SpinnerIcon className="size-5 text-muted" />
          <p className="text-sm">Getting your workspace ready…</p>
        </main>
      ) : (
        <div className="min-h-dvh bg-surface" />
      );
    return (
      <main role="status" aria-label="Loading session…" className="flex min-h-dvh bg-surface">
        <span className="sr-only">Loading session…</span>
        {/* The workspace's shape rather than a line of text, so the real thing lands where this
            was instead of replacing a blank page. */}
        <div className={`${CHAT_LANE} flex flex-col pt-16`}>
          <TranscriptBlocks />
        </div>
      </main>
    );
  }
  return (
    <SignedInFrame user={data.user} projectId={projectId}>
      {children}
    </SignedInFrame>
  );
}

/** The frame proper. Everything here may assume there is a session behind it. */
function SignedInFrame({
  user,
  projectId,
  children,
}: {
  user: FrameUser;
  projectId: string | undefined;
  children: ReactNode;
}) {
  const router = useRouter();
  // One key state for the panel and the sidebar's label, so the two cannot disagree.
  const key = useApiKey();
  const [keyPanelOpen, setKeyPanelOpen] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [overlay, setOverlay] = useState<HTMLElement | null>(null);
  const [content, setContent] = useState<HTMLElement | null>(null);
  const [detailsCard, setDetailsCard] = useState<"inline" | "popover" | undefined>();
  const newSession = useRef<(() => void) | undefined>(undefined);
  const claimNewSession = useCallback((handler: () => void) => {
    newSession.current = handler;
    return () => {
      if (newSession.current === handler) newSession.current = undefined;
    };
  }, []);
  const openKeyPanel = useCallback(() => setKeyPanelOpen(true), []);
  const frame = useMemo<AppFrameValue>(
    () => ({ user, openKeyPanel, overlay, content, setDetailsCard, claimNewSession }),
    [user, openKeyPanel, overlay, content, claimNewSession],
  );

  return (
    <AppFrameContext.Provider value={frame}>
      <ApiKeyPanel open={keyPanelOpen} onClose={() => setKeyPanelOpen(false)} keyState={key} />
      <Dashboard
        fading={signingOut}
        // The pages draw their own landmark: the dashboard a `main` around its composer, the
        // workspace its panes. A frame-wide one would nest the workspace's inside it.
        contentLandmark={false}
        contentRef={setContent}
        detailsCard={detailsCard}
        details={<div ref={setOverlay} className="contents" />}
        sidebar={({ closeNavigation }) => (
          <SessionSidebar
            user={user}
            projectId={projectId}
            onNavigate={closeNavigation}
            onApiKey={openKeyPanel}
            keyHint={key.state?.configured === true ? key.state.hint : undefined}
            onNewProject={() => {
              if (newSession.current) newSession.current();
              else router.push("/dashboard");
            }}
            signingOut={signingOut}
            onSigningOut={setSigningOut}
          />
        )}
        hero={children}
      />
    </AppFrameContext.Provider>
  );
}
