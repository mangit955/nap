import type { Crumb } from "./settings-shell.tsx";

type Place = {
  activePage: "connections" | "archived" | "sidebar";
  nested?: boolean;
  /** Connections belong to a permanent account; a guest is told why instead of shown the page. */
  memberOnly?: boolean;
  crumbs: (draft: string) => Crumb[];
};

export const SETTINGS: Crumb = { label: "Settings" };
/** Every settings page, by address. A page missing here gets no highlight and a bare breadcrumb. */
export const PLACES: Record<string, Place> = {
  "/settings/connections": {
    activePage: "connections",
    memberOnly: true,
    crumbs: () => [SETTINGS, { label: "Connections" }],
  },
  "/settings/connections/github": {
    activePage: "connections",
    nested: true,
    memberOnly: true,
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
