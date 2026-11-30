"use client";

/**
 * What every settings page shares, mounted once by `app/settings/layout.tsx`: the sign-in gate
 * and the shell. A layout stays mounted while its pages change, so moving between settings pages
 * is a client-side transition that redraws only the page beneath the header — the rail, its
 * search and the breadcrumb keep their elements, and the session is not asked for again.
 *
 * The shell's highlight and breadcrumb are worked out here from the address rather than passed
 * up by each page, because a page cannot hand props to the layout above it.
 */

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { type ReactNode, useEffect } from "react";
import { z } from "zod";
import { authClient } from "../auth/client.ts";
import { ConnectGitHub } from "../github/live-connections.tsx";
import { type Crumb, SettingsShell } from "./settings-shell.tsx";

type Place = {
  activePage: "connections" | "archived" | "sidebar";
  nested?: boolean;
  crumbs: (draft: string) => Crumb[];
};

const SETTINGS: Crumb = { label: "Settings" };
const PLACES: Record<string, Place> = {
  "/settings/connections": {
    activePage: "connections",
    crumbs: () => [SETTINGS, { label: "Connections" }],
  },
  "/settings/connections/github": {
    activePage: "connections",
    nested: true,
    crumbs: (draft) => [
      SETTINGS,
      { label: "Connections", href: `/settings/connections${draft}` },
      { label: "GitHub" },
    ],
  },
  "/settings/archived": {
    activePage: "archived",
    crumbs: () => [SETTINGS, { label: "Archived sessions" }],
  },
  "/settings/sidebar": {
    activePage: "sidebar",
    crumbs: () => [SETTINGS, { label: "Sidebar" }],
  },
};

/** The composer draft settings was opened from, so every way back returns to it. */
export function useSettingsDraft(): string | undefined {
  return z.uuid().safeParse(useSearchParams().get("draft")).data;
}

export function SettingsFrame({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const draftId = useSettingsDraft();
  const router = useRouter();
  const { data: session, isPending } = authClient.useSession();
  useEffect(() => {
    if (!isPending && !session) router.replace("/sign-in");
  }, [isPending, session, router]);

  // Connections belong to a permanent account. A guest is told why in place of the whole page,
  // and nothing beneath asks the API about installations it cannot have.
  if (session?.user.isAnonymous && pathname.startsWith("/settings/connections"))
    return <ConnectGitHub />;

  const place = PLACES[pathname];
  const draft = draftId ? `?draft=${draftId}` : "";
  return (
    <SettingsShell
      crumbs={place ? place.crumbs(draft) : [SETTINGS]}
      activePage={place?.activePage}
      nested={place?.nested}
      draftId={draftId}
    >
      {session ? (
        children
      ) : (
        <p role="status" className="text-sm text-muted">
          Loading settings…
        </p>
      )}
    </SettingsShell>
  );
}
