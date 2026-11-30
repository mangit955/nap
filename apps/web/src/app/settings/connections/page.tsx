import { LiveConnectionsOverview } from "../../../github/live-connections.tsx";

/**
 * Its own title, because a client-side switch is announced to a screen reader only when
 * `document.title` changes — the pages share their frame, so nothing else on screen says so.
 */
export const metadata = { title: "Connections · Settings · nap" };

export default function Page() {
  return <LiveConnectionsOverview />;
}
