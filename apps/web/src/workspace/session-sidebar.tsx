"use client";

import { usePathname, useRouter } from "next/navigation";
import { useEffect, useRef } from "react";
import { authClient } from "../auth/client.ts";
import { forgetSignedOut } from "../auth/forget-signed-out.ts";
import { greetingName, recentProjects } from "../dashboard/filters.ts";
import { seenChange } from "../dashboard/session-rows.ts";
import { Sidebar } from "../dashboard/sidebar.tsx";
import { useFinishedToasts } from "../dashboard/use-finished-toasts.ts";
import type { FrameUser } from "../frame/app-frame-context.ts";
import { useSessionNavigation } from "../projects/use-session-navigation.ts";
import { openProject } from "./workspace-entry.ts";

/**
 * The sidebar of the dashboard and of every project. It lives in the `(app)` layout's frame, so
 * it outlives every move between those pages: the list is not fetched again, its scroll and open
 * sections stay, and the row just opened is still the one clicked.
 */
export function SessionSidebar({
  user,
  projectId,
  onNavigate,
  onApiKey,
  keyHint,
  onNewProject,
  signingOut,
  onSigningOut,
}: {
  user: FrameUser;
  /** The open project, if the route has one. */
  projectId: string | undefined;
  /** Called on every selection, so a mobile drawer can close: navigation here prevents the click. */
  onNavigate?: (() => void) | undefined;
  onApiKey: () => void;
  keyHint: string | undefined;
  onNewProject: () => void;
  /** Held by the frame, which fades while a sign-out is on its way. */
  signingOut: boolean;
  onSigningOut: (busy: boolean) => void;
}) {
  const router = useRouter();
  const inWorkspace = usePathname()?.startsWith("/p/") === true;
  const navigation = useSessionNavigation({ ownerId: user.id });
  const { projects, status, actionError, rename, remove, close } = navigation;
  const lastRead = useRef<string | undefined>(undefined);
  useEffect(() => {
    // A remembered row's revision may be behind the server's, and this write is quiet: sent on
    // it, a refusal would leave the session unread with nobody told. Wait for this mount's read.
    if (projectId === undefined || !navigation.fresh) return;
    const row = projects.find((item) => item.projectId === projectId);
    if (!row || document.hidden) return;
    const stamp = `${projectId}:${row.activityAt}:${row.navigation.snoozedUntil}`;
    if (lastRead.current === stamp) return;
    lastRead.current = stamp;
    // The open session is being looked at, which also ends a Woke.
    const seen = seenChange(row, Date.now());
    if (seen) void navigation.change(projectId, seen, { quiet: true });
  }, [projectId, projects, navigation]);
  // Inside the workspace, by the history API rather than the router, so a switch asks the server
  // for nothing: the router would fetch `/p/<id>` again on every click, since Next keeps a dynamic
  // page for 0 seconds, and that page holds nothing but the id. Next 16 folds a `pushState` into
  // its router — back, forward and `usePathname` follow it — and the workspace reads the project
  // from the pathname (`open-project.ts`), keyed so it starts over. A `pushState` renders no new
  // page, though, so from the dashboard a row goes through the router to the workspace's
  // prefetched entry (`workspace-entry.ts`). A row is still a link, so a modified click opens a
  // new tab and a deep link loads as before. The toast's Open takes the same road.
  const select = (id: string) => {
    if (!inWorkspace) openProject(router, id);
    else if (id !== projectId) window.history.pushState(null, "", `/p/${encodeURIComponent(id)}`);
    onNavigate?.();
  };
  useFinishedToasts(projects, status === "ready", projectId, select);
  return (
    <Sidebar
      navigation={navigation}
      ownerId={user.id}
      name={user.isAnonymous ? "Guest" : user.name || greetingName(user)}
      email={user.isAnonymous ? undefined : (user.email ?? undefined)}
      avatarUrl={user.image ?? undefined}
      recents={recentProjects(projects, projects.length)}
      activeProjectId={projectId}
      onNewProject={onNewProject}
      onSelectProject={select}
      onApiKey={onApiKey}
      keyHint={keyHint}
      signingOut={signingOut}
      loading={status === "loading"}
      error={actionError ?? (status === "error" ? "Could not load sessions." : undefined)}
      onRename={(id, name) => void rename(id, name)}
      onDelete={(id) =>
        void remove(id).then((removed) => {
          if (removed && id === projectId) router.replace("/dashboard");
        })
      }
      onClose={(id) => void close(id)}
      onSignOut={() => {
        onSigningOut(true);
        void authClient
          .signOut()
          .then(async () => {
            await forgetSignedOut(user.id);
            // The session hook and the project list both hold answers that are now wrong, and the
            // landing page is where a signed-out visitor belongs. The rail is left marked busy
            // through the redirect: releasing it first invites a second press on a page that is
            // already on its way out.
            router.replace("/");
          })
          // A sign-out that cannot reach the server has not happened, and the honest thing is to
          // hand the button back rather than spin forever on a session the person is still inside.
          .catch(() => onSigningOut(false));
      }}
    />
  );
}
