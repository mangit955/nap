"use client";

/**
 * What every settings page shares, mounted once by `app/settings/layout.tsx`: the sign-in gate
 * and the shell. A layout stays mounted while its pages change, so moving between settings pages
 * is a client-side transition that redraws only the page beneath the header — the rail, its
 * search and the breadcrumb keep their elements, and the session is not asked for again.
 *
 * The shell's highlight and breadcrumb are worked out here from the address (`PLACES`) rather
 * than passed up by each page, because a page cannot hand props to the layout above it.
 */

import { usePathname, useRouter } from "next/navigation";
import { type ReactNode, useEffect } from "react";
import { authClient } from "../auth/client.ts";
import { ConnectGitHub } from "../github/connect-github.tsx";
import { useSettingsDraft } from "./settings-draft.ts";
import { PLACES, SETTINGS } from "./settings-places.ts";
import { SettingsShell } from "./settings-shell.tsx";

export function SettingsFrame({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const draftId = useSettingsDraft();
  const router = useRouter();
  const { data: session, isPending } = authClient.useSession();
  useEffect(() => {
    if (!isPending && !session) router.replace("/sign-in");
  }, [isPending, session, router]);

  const place = PLACES[pathname];
  // In place of the whole page, so nothing beneath asks the API about installations a guest
  // cannot have.
  if (session?.user.isAnonymous && place?.memberOnly) return <ConnectGitHub />;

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
