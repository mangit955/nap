import { SidebarSettings } from "../../../settings/sidebar-settings.tsx";

/**
 * Its own title, because a client-side switch is announced to a screen reader only when
 * `document.title` changes — the pages share their frame, so nothing else on screen says so.
 */
export const metadata = { title: "Sidebar · Settings · nap" };

export default function Page() {
  return (
    <>
      <h1 className="text-xl font-medium tracking-tight text-ink">Sidebar</h1>
      <SidebarSettings />
    </>
  );
}
