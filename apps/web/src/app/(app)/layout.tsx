import type { ReactNode } from "react";
import { AppFrame } from "../../frame/app-frame.tsx";

/**
 * The frame and sidebar the dashboard and every project's page share. A layout of the `(app)`
 * route group, which leaves the addresses alone, so that moving between `/dashboard` and `/p/*`
 * keeps it mounted — see `AppFrame`. Settings is outside the group: it has its own chrome.
 */
export default function Layout({ children }: { children: ReactNode }) {
  return <AppFrame>{children}</AppFrame>;
}
