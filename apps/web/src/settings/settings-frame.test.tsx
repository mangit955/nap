import { act, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const useSession = vi.fn();
const replace = vi.fn();
let pathname = "/settings/connections";
let query = new URLSearchParams();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace }),
  usePathname: () => pathname,
  useSearchParams: () => query,
}));
vi.mock("../auth/client.ts", () => ({ authClient: { useSession: () => useSession() } }));
const { SettingsFrame } = await import("./settings-frame.tsx");
const { useSettingsOwner } = await import("./settings-owner.tsx");

const draftId = "4f1c5a0e-9b5d-4a63-9f2a-3d6c1b2e8a70";
const MEMBER = { data: { user: { isAnonymous: false } }, isPending: false };
const GUEST = { data: { user: { isAnonymous: true } }, isPending: false };
const page = <p>Page body</p>;

beforeEach(() => {
  vi.clearAllMocks();
  pathname = "/settings/connections";
  query = new URLSearchParams();
});

describe("Settings frame", () => {
  it("draws the rail while the session is unknown, and nothing beneath it asks the API", () => {
    useSession.mockReturnValue({ data: undefined, isPending: true });
    render(<SettingsFrame>{page}</SettingsFrame>);
    expect(screen.getByRole("navigation", { name: "Settings" })).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent("Loading settings");
    expect(screen.queryByText("Page body")).toBeNull();
    expect(replace).not.toHaveBeenCalled();
  });

  it("sends a signed-out visitor to sign in", async () => {
    useSession.mockReturnValue({ data: null, isPending: false });
    render(<SettingsFrame>{page}</SettingsFrame>);
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/sign-in"));
    expect(screen.queryByText("Page body")).toBeNull();
  });

  it("shows a guest why Connections needs an account, in place of the page", () => {
    useSession.mockReturnValue(GUEST);
    for (const path of ["/settings/connections", "/settings/connections/github"]) {
      pathname = path;
      const view = render(<SettingsFrame>{page}</SettingsFrame>);
      expect(screen.getByRole("heading", { level: 1, name: "Connect GitHub" })).toBeVisible();
      expect(screen.queryByText("Page body")).toBeNull();
      view.unmount();
    }
  });

  it("lets a guest into the settings that are theirs", () => {
    useSession.mockReturnValue(GUEST);
    pathname = "/settings/archived";
    render(<SettingsFrame>{page}</SettingsFrame>);
    expect(screen.getByText("Page body")).toBeVisible();
  });

  it.each([
    ["/settings/connections", "Connections", "page", ["Settings", "Connections"]],
    ["/settings/connections/github", "Connections", "true", ["Settings", "Connections", "GitHub"]],
    ["/settings/archived", "Archived sessions", "page", ["Settings", "Archived sessions"]],
    ["/settings/sidebar", "Sidebar", "page", ["Settings", "Sidebar"]],
  ])(
    "marks where %s sits, and keeps the draft on every way out",
    (path, entry, current, crumbs) => {
      useSession.mockReturnValue(MEMBER);
      pathname = path;
      query = new URLSearchParams({ draft: draftId });
      render(<SettingsFrame>{page}</SettingsFrame>);

      const rail = screen.getByRole("navigation", { name: "Settings" });
      expect(within(rail).getByRole("link", { name: entry })).toHaveAttribute(
        "aria-current",
        current,
      );
      for (const [name, href] of [
        ["Connections", "/settings/connections"],
        ["Archived sessions", "/settings/archived"],
        ["Sidebar", "/settings/sidebar"],
      ] as const)
        expect(within(rail).getByRole("link", { name })).toHaveAttribute(
          "href",
          `${href}?draft=${draftId}`,
        );
      expect(screen.getByRole("link", { name: "Back to app" })).toHaveAttribute(
        "href",
        `/dashboard?draft=${draftId}&repositories=1`,
      );

      const trail = screen.getByRole("navigation", { name: "Breadcrumb" });
      expect(
        within(trail)
          .getAllByRole("listitem")
          .map((item) => item.textContent),
      ).toEqual(crumbs.map((label, index) => (index ? `/${label}` : label)));
      if (path === "/settings/connections/github")
        expect(within(trail).getByRole("link", { name: "Connections" })).toHaveAttribute(
          "href",
          `/settings/connections?draft=${draftId}`,
        );
      expect(screen.getByText("Page body")).toBeVisible();
    },
  );

  it("ignores a draft that is not one", () => {
    useSession.mockReturnValue(MEMBER);
    query = new URLSearchParams({ draft: "x&repositories=1" });
    render(<SettingsFrame>{page}</SettingsFrame>);
    expect(screen.getByRole("link", { name: "Back to app" })).toHaveAttribute("href", "/dashboard");
  });

  it("tells its page whose settings these are, and starts the page over for somebody else", () => {
    const signedIn = (id: string) => ({
      data: { user: { id, isAnonymous: false } },
      isPending: false,
    });
    // A session that changes under the mounted frame, as Better Auth's hook publishes one.
    let change: (next: ReturnType<typeof signedIn>) => void = () => {};
    useSession.mockImplementation(() => {
      const [session, set] = useState(() => signedIn("owner-a"));
      change = set;
      return session;
    });
    const mounts: (string | undefined)[] = [];
    function Page() {
      const owner = useSettingsOwner();
      // One entry per mount, with whose page it was mounted for.
      useState(() => mounts.push(owner));
      return <p>Page body</p>;
    }
    render(
      <SettingsFrame>
        <Page />
      </SettingsFrame>,
    );
    act(() => change(signedIn("owner-b")));
    expect(mounts).toEqual(["owner-a", "owner-b"]);
  });
});
