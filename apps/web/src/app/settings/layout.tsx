import { type ReactNode, Suspense } from "react";
import { SettingsFrame } from "../../settings/settings-frame.tsx";

/**
 * One frame for every settings page, so moving between them keeps the rail and header mounted
 * and redraws only the page — see `SettingsFrame`.
 *
 * The frame reads `?draft=` with `useSearchParams`, which has no value while a page is
 * prerendered; the Suspense boundary is what lets the pages stay static, with the frame drawn
 * in the browser instead of making every settings page render per request.
 */
export default function Layout({ children }: { children: ReactNode }) {
  return (
    <Suspense fallback={<div className="h-dvh bg-surface" />}>
      <SettingsFrame>{children}</SettingsFrame>
    </Suspense>
  );
}
