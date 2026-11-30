import { SIGN_IN_REQUIRED } from "@nap/shared/api-error";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  detachRepositoryFetch,
  loadRepositoryList,
  rememberedRepositoryList,
  warmRepositoryList,
} from "./repository-list.ts";
import { RepositoryPicker } from "./repository-picker.tsx";

const installation = {
  installationId: 1,
  userId: "00000000-0000-4000-8000-000000000001",
  githubUserId: 10,
  githubLogin: "river",
  accountLogin: "example",
  accountType: "Organization",
  status: "active",
};
const OWNER = installation.userId;
const repositories = [
  { id: 11, fullName: "example/storefront", defaultBranch: "main", private: true },
  { id: 12, fullName: "river/docs", defaultBranch: "main", private: false },
];

describe("repository autocomplete", () => {
  it("lists authorized repositories from every installation and selects with the keyboard", async () => {
    const fetchJson = vi.fn(async (url: string) =>
      Response.json(
        url.endsWith("/connections")
          ? {
              configured: true,
              installations: [installation, { ...installation, installationId: 2 }],
            }
          : { repositories: url.includes("/1/") ? [repositories[0]] : [repositories[1]] },
      ),
    );
    const onSelect = vi.fn();
    render(
      <RepositoryPicker
        ownerId={OWNER}
        fetchJson={fetchJson}
        onSelect={onSelect}
        onClose={vi.fn()}
        onConnect={vi.fn()}
      />,
    );
    await screen.findByRole("option", { name: "example/storefront" });
    expect(screen.getByRole("option", { name: "river/docs" })).toBeVisible();
    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "river/" } });
    expect(screen.queryByRole("option", { name: "example/storefront" })).toBeNull();
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith({ installationId: 2, repository: repositories[1] });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("opens again on the list it last showed, then swaps in what the server says now", async () => {
    let listed = [repositories[0]];
    const fetchJson = vi.fn(async (url: string) =>
      Response.json(
        url.endsWith("/connections")
          ? { configured: true, installations: [installation] }
          : { repositories: listed },
      ),
    );
    const picker = () => (
      <RepositoryPicker
        ownerId={OWNER}
        fetchJson={fetchJson}
        onSelect={vi.fn()}
        onClose={vi.fn()}
        onConnect={vi.fn()}
      />
    );
    const first = render(picker());
    expect(screen.getByText("Loading repositories…")).toBeVisible();
    await screen.findByRole("option", { name: "example/storefront" });
    first.unmount();
    listed = repositories;
    render(picker());
    // On the first render, before any effect or fetch has run.
    expect(screen.getByRole("option", { name: "example/storefront" })).toBeVisible();
    expect(screen.queryByText("Loading repositories…")).toBeNull();
    await screen.findByRole("option", { name: "river/docs" });
    expect(fetchJson).toHaveBeenCalledTimes(4);
  });

  it("keeps the highlight on the same repository when a refresh adds rows above it", async () => {
    let listed = repositories;
    let answer: (() => void) | undefined;
    const fetchJson = vi.fn(async (url: string) => {
      if (url.endsWith("/connections"))
        return Response.json({ configured: true, installations: [installation] });
      if (listed !== repositories) await new Promise<void>((resolve) => (answer = resolve));
      return Response.json({ repositories: listed });
    });
    await loadRepositoryList(fetchJson, OWNER, "");
    const onSelect = vi.fn();
    listed = [
      { id: 10, fullName: "example/api", defaultBranch: "main", private: true },
      ...repositories,
    ];
    render(
      <RepositoryPicker
        ownerId={OWNER}
        fetchJson={fetchJson}
        baseUrl=""
        onSelect={onSelect}
        onClose={vi.fn()}
        onConnect={vi.fn()}
      />,
    );
    const input = screen.getByRole("combobox");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(screen.getByRole("option", { name: "river/docs" })).toHaveAttribute(
      "data-highlighted",
      "true",
    );
    await waitFor(() => expect(answer).toBeDefined());
    answer?.();
    await screen.findByRole("option", { name: "example/api" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith({ installationId: 1, repository: repositories[1] });
  });

  it("keeps the rows it had through a passing failure, and drops them on a refusal", async () => {
    let connections = 200;
    let listing = 200;
    const fetchJson = vi.fn(async (url: string) =>
      url.endsWith("/connections")
        ? Response.json(
            connections === 200
              ? { configured: true, installations: [installation] }
              : { error: "The server is busy." },
            { status: connections },
          )
        : Response.json(listing === 200 ? { repositories } : { error: "Not now." }, {
            status: listing,
          }),
    );
    const rows = async () => {
      const list = await loadRepositoryList(fetchJson, OWNER, "");
      return list.kind === "loaded"
        ? { ids: list.choices.map((choice) => choice.repository.id), errors: list.errors.length }
        : list.kind;
    };
    expect(await rows()).toEqual({ ids: [11, 12], errors: 0 });
    connections = 503;
    expect(await rows()).toEqual({ ids: [11, 12], errors: 1 });
    connections = 200;
    listing = 503;
    expect(await rows()).toEqual({ ids: [11, 12], errors: 1 });
    listing = 403;
    expect(await rows()).toEqual({ ids: [], errors: 1 });
  });

  it("keeps the highlight the picker opened on when a refresh adds a row above it", async () => {
    let listed = [repositories[1]];
    let answer: (() => void) | undefined;
    const fetchJson = vi.fn(async (url: string) => {
      if (url.endsWith("/connections"))
        return Response.json({ configured: true, installations: [installation] });
      if (listed === repositories) await new Promise<void>((resolve) => (answer = resolve));
      return Response.json({ repositories: listed });
    });
    await loadRepositoryList(fetchJson, OWNER, "");
    listed = repositories;
    const onSelect = vi.fn();
    render(
      <RepositoryPicker
        ownerId={OWNER}
        fetchJson={fetchJson}
        baseUrl=""
        onSelect={onSelect}
        onClose={vi.fn()}
        onConnect={vi.fn()}
      />,
    );
    await waitFor(() => expect(answer).toBeDefined());
    answer?.();
    await screen.findByRole("option", { name: "example/storefront" });
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith({ installationId: 1, repository: repositories[1] });
  });

  it("keeps each user's list to that user", async () => {
    const fetchJson = vi.fn(async (url: string) =>
      Response.json(
        url.endsWith("/connections")
          ? { configured: true, installations: [installation] }
          : { repositories },
      ),
    );
    await loadRepositoryList(fetchJson, OWNER, "");
    render(
      <RepositoryPicker
        ownerId="someone-else"
        fetchJson={fetchJson}
        baseUrl=""
        onSelect={vi.fn()}
        onClose={vi.fn()}
        onConnect={vi.fn()}
      />,
    );
    expect(screen.getByText("Loading repositories…")).toBeVisible();
    expect(screen.queryByRole("option")).toBeNull();
    await screen.findByRole("option", { name: "river/docs" });
  });

  it("drops the list the moment the picker is handed another user", async () => {
    const fetchJson = vi.fn(async (url: string) =>
      Response.json(
        url.endsWith("/connections")
          ? { configured: true, installations: [installation] }
          : { repositories },
      ),
    );
    const picker = (ownerId: string) => (
      <RepositoryPicker
        ownerId={ownerId}
        fetchJson={fetchJson}
        baseUrl=""
        onSelect={vi.fn()}
        onClose={vi.fn()}
        onConnect={vi.fn()}
      />
    );
    const view = render(picker(OWNER));
    await screen.findByRole("option", { name: "river/docs" });
    view.rerender(picker("someone-else"));
    expect(screen.queryByRole("option")).toBeNull();
    expect(screen.getByText("Loading repositories…")).toBeVisible();
  });

  it("shares a warm-up already in flight instead of asking twice", async () => {
    const fetchJson = vi.fn(async (url: string) =>
      Response.json(
        url.endsWith("/connections")
          ? { configured: true, installations: [installation] }
          : { repositories },
      ),
    );
    const warming = loadRepositoryList(fetchJson, OWNER, "");
    render(
      <RepositoryPicker
        ownerId={OWNER}
        fetchJson={fetchJson}
        baseUrl=""
        onSelect={vi.fn()}
        onClose={vi.fn()}
        onConnect={vi.fn()}
      />,
    );
    await act(() => warming);
    await screen.findByRole("option", { name: "river/docs" });
    expect(fetchJson.mock.calls.map(([url]) => url)).toEqual([
      "/github/connections",
      "/github/installations/1/repositories",
    ]);
  });

  it("warms up only when nothing is remembered, since every open refreshes anyway", async () => {
    const fetchJson = vi.fn(async () => Response.json({ configured: true, installations: [] }));
    warmRepositoryList(fetchJson, OWNER, "");
    await waitFor(() => expect(rememberedRepositoryList(OWNER, "")).toBeDefined());
    warmRepositoryList(fetchJson, OWNER, "");
    expect(fetchJson).toHaveBeenCalledOnce();
  });

  it("retries with a new request rather than joining the one that failed", async () => {
    let fail = true;
    const answers: (() => void)[] = [];
    const fetchJson = vi.fn(async (url: string) => {
      if (url.endsWith("/connections"))
        return Response.json({ configured: true, installations: [installation] });
      if (fail) return Response.json({ error: "GitHub is unavailable." }, { status: 503 });
      await new Promise<void>((resolve) => answers.push(resolve));
      return Response.json({ repositories });
    });
    render(
      <RepositoryPicker
        ownerId={OWNER}
        fetchJson={fetchJson}
        baseUrl=""
        onSelect={vi.fn()}
        onClose={vi.fn()}
        onConnect={vi.fn()}
      />,
    );
    const retry = await screen.findByRole("button", { name: "Retry" });
    fail = false;
    // A fetch already in flight when Retry is pressed, such as the composer's warm-up.
    const inFlight = loadRepositoryList(fetchJson, OWNER, "");
    await waitFor(() => expect(answers).toHaveLength(1));
    fireEvent.click(retry);
    await waitFor(() => expect(answers).toHaveLength(2));
    for (const answer of answers) answer();
    await act(() => inFlight);
    await screen.findByRole("option", { name: "river/docs" });
  });

  it("asks for installations' repositories side by side, not one after another", async () => {
    const asked: string[] = [];
    const answers: (() => void)[] = [];
    const fetchJson = vi.fn(async (url: string) => {
      if (url.endsWith("/connections"))
        return Response.json({
          configured: true,
          installations: [installation, { ...installation, installationId: 2 }],
        });
      asked.push(url);
      await new Promise<void>((resolve) => answers.push(resolve));
      return Response.json({ repositories: url.includes("/1/") ? [repositories[0]] : [] });
    });
    const loading = loadRepositoryList(fetchJson, OWNER, "");
    await waitFor(() => expect(asked).toHaveLength(2));
    for (const answer of answers) answer();
    expect(await loading).toMatchObject({ kind: "loaded", errors: [] });
  });

  it("never lets a detached fetch that answers late overwrite the newer list", async () => {
    let listed = [repositories[0]];
    const answers: (() => void)[] = [];
    const fetchJson = vi.fn(async (url: string) => {
      if (url.endsWith("/connections"))
        return Response.json({ configured: true, installations: [installation] });
      const now = listed;
      await new Promise<void>((resolve) => answers.push(resolve));
      return Response.json({ repositories: now });
    });
    const stale = loadRepositoryList(fetchJson, OWNER, "");
    await waitFor(() => expect(answers).toHaveLength(1));
    detachRepositoryFetch(OWNER, "");
    listed = repositories;
    const fresh = loadRepositoryList(fetchJson, OWNER, "");
    await waitFor(() => expect(answers).toHaveLength(2));
    answers[1]?.();
    await fresh;
    answers[0]?.();
    await stale;
    const kept = rememberedRepositoryList(OWNER, "");
    expect(kept?.kind === "loaded" && kept.choices.map((choice) => choice.repository.id)).toEqual([
      11, 12,
    ]);
  });

  it("lists at most three installations at a time, so GitHub sees no burst", async () => {
    const asked: string[] = [];
    const answers: (() => void)[] = [];
    const fetchJson = vi.fn(async (url: string) => {
      if (url.endsWith("/connections"))
        return Response.json({
          configured: true,
          installations: [1, 2, 3, 4, 5].map((installationId) => ({
            ...installation,
            installationId,
          })),
        });
      asked.push(url);
      await new Promise<void>((resolve) => answers.push(resolve));
      return Response.json({ repositories: [] });
    });
    const loading = loadRepositoryList(fetchJson, OWNER, "");
    await waitFor(() => expect(asked).toHaveLength(3));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(asked).toHaveLength(3);
    answers.shift()?.();
    await waitFor(() => expect(asked).toHaveLength(4));
    while (asked.length < 5 || answers.length) {
      answers.shift()?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(await loading).toMatchObject({ kind: "loaded", errors: [] });
  });

  it("keeps disconnected state compact and delegates navigation to the saved-draft flow", async () => {
    const onConnect = vi.fn();
    render(
      <RepositoryPicker
        ownerId={OWNER}
        fetchJson={async () => Response.json({ configured: true, installations: [] })}
        onSelect={vi.fn()}
        onClose={vi.fn()}
        onConnect={onConnect}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Settings → Connections" }));
    expect(onConnect).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps the rows a passing failure kept through a Retry that fails the same way", async () => {
    let down = false;
    const fetchJson = vi.fn(async (url: string) =>
      url.endsWith("/connections")
        ? Response.json({
            configured: true,
            installations: [installation, { ...installation, installationId: 2 }],
          })
        : url.includes("/1/")
          ? Response.json({ repositories: [repositories[0]] })
          : down
            ? Response.json({ error: "GitHub is unavailable." }, { status: 503 })
            : Response.json({ repositories: [repositories[1]] }),
    );
    await loadRepositoryList(fetchJson, OWNER, "");
    down = true;
    render(
      <RepositoryPicker
        ownerId={OWNER}
        fetchJson={fetchJson}
        baseUrl=""
        onSelect={vi.fn()}
        onClose={vi.fn()}
        onConnect={vi.fn()}
      />,
    );
    await screen.findByText(/GitHub is unavailable/);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(screen.getByRole("option", { name: "river/docs" })).toBeVisible();
    await waitFor(() => expect(fetchJson).toHaveBeenCalledTimes(9));
    await act(() => Promise.resolve());
    expect(screen.getByRole("option", { name: "river/docs" })).toBeVisible();
    expect(screen.getByRole("option", { name: "example/storefront" })).toBeVisible();
  });

  it("moves Up to the last row when a refresh removed the highlighted one", async () => {
    let listed = repositories;
    const fetchJson = vi.fn(async (url: string) =>
      Response.json(
        url.endsWith("/connections")
          ? { configured: true, installations: [installation] }
          : { repositories: listed },
      ),
    );
    const site = { id: 13, fullName: "river/site", defaultBranch: "main", private: false };
    listed = [...repositories, site];
    await loadRepositoryList(fetchJson, OWNER, "");
    listed = [...repositories.filter((repository) => repository.id !== 12), site];
    const onSelect = vi.fn();
    render(
      <RepositoryPicker
        ownerId={OWNER}
        fetchJson={fetchJson}
        baseUrl=""
        onSelect={onSelect}
        onClose={vi.fn()}
        onConnect={vi.fn()}
      />,
    );
    const input = screen.getByRole("combobox");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    await waitFor(() => expect(screen.queryByRole("option", { name: "river/docs" })).toBeNull());
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSelect).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "ArrowUp" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith({ installationId: 1, repository: site });
  });

  it("retains successful installations when another is revoked and offers retry", async () => {
    const fetchJson = vi.fn(async (url: string) =>
      url.endsWith("/connections")
        ? Response.json({
            configured: true,
            installations: [installation, { ...installation, installationId: 2 }],
          })
        : url.includes("/1/")
          ? Response.json({ repositories })
          : Response.json({ error: "Access revoked." }, { status: 403 }),
    );
    const onClose = vi.fn();
    render(
      <RepositoryPicker
        ownerId={OWNER}
        fetchJson={fetchJson}
        onSelect={vi.fn()}
        onClose={onClose}
        onConnect={vi.fn()}
      />,
    );
    await screen.findByText(/Access revoked/);
    expect(screen.getAllByRole("option")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(fetchJson).toHaveBeenCalledTimes(6));
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("asks a guest to sign in instead of showing an error and a retry that cannot work", async () => {
    const onClose = vi.fn();
    render(
      <RepositoryPicker
        ownerId={OWNER}
        fetchJson={async () =>
          Response.json(
            {
              error: "Sign in to a permanent nap account to connect GitHub.",
              code: SIGN_IN_REQUIRED,
            },
            { status: 403 },
          )
        }
        onSelect={vi.fn()}
        onClose={onClose}
        onConnect={vi.fn()}
      />,
    );
    expect(await screen.findByRole("link", { name: "Sign in" })).toHaveAttribute(
      "href",
      "/sign-in?upgrade=1",
    );
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(screen.queryByText(/write access/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("announces the guest panel and lets the keyboard reach its way out", async () => {
    const onClose = vi.fn();
    render(
      <RepositoryPicker
        ownerId={OWNER}
        fetchJson={async () =>
          Response.json(
            { error: "Sign in to a permanent nap account.", code: SIGN_IN_REQUIRED },
            { status: 403 },
          )
        }
        onSelect={vi.fn()}
        onClose={onClose}
        onConnect={vi.fn()}
      />,
    );
    await screen.findByRole("link", { name: "Sign in" });
    expect(screen.getByRole("status")).toHaveTextContent(
      "Working on a repository needs a permanent account.",
    );
    // Tab from the filter would otherwise close the picker before focus reached Sign in.
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Tab" });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("link", { name: "Sign in" })).not.toHaveAttribute("tabindex");
    expect(screen.getByRole("button", { name: "Not now" })).not.toHaveAttribute("tabindex");
  });

  it("lets a keyboard guest leave the panel the way they came, or with Escape", async () => {
    const guest = async () =>
      Response.json(
        { error: "Sign in to a permanent nap account.", code: SIGN_IN_REQUIRED },
        { status: 403 },
      );
    const onClose = vi.fn();
    const view = render(
      <RepositoryPicker
        ownerId={OWNER}
        fetchJson={guest}
        onSelect={vi.fn()}
        onClose={onClose}
        onConnect={vi.fn()}
      />,
    );
    // Escape from the panel's own controls, not only from the filter.
    fireEvent.keyDown(await screen.findByRole("button", { name: "Not now" }), { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    // Back out of the filter with Shift+Tab, as before the panel became reachable.
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Tab", shiftKey: true });
    expect(onClose).toHaveBeenCalledTimes(2);
    // And Tab past Sign in leaves the picker rather than stranding it on screen.
    const outside = document.createElement("button");
    document.body.append(outside);
    fireEvent.blur(screen.getByRole("link", { name: "Sign in" }), { relatedTarget: outside });
    expect(onClose).toHaveBeenCalledTimes(3);
    outside.remove();
    view.unmount();
  });

  it("still closes on Tab once the list has loaded", async () => {
    const onClose = vi.fn();
    render(
      <RepositoryPicker
        ownerId={OWNER}
        fetchJson={async () => Response.json({ configured: true, installations: [] })}
        onSelect={vi.fn()}
        onClose={onClose}
        onConnect={vi.fn()}
      />,
    );
    await screen.findByText(/Connect GitHub in/);
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Tab" });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("shows a refusal without the guest code as an error, whatever its wording says", async () => {
    render(
      <RepositoryPicker
        ownerId={OWNER}
        fetchJson={async () =>
          Response.json({ error: "Sign in again to list repositories." }, { status: 403 })
        }
        onSelect={vi.fn()}
        onClose={vi.fn()}
        onConnect={vi.fn()}
      />,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Sign in again to list repositories.",
    );
    expect(screen.getByRole("button", { name: "Retry" })).toBeVisible();
    expect(screen.queryByRole("link", { name: "Sign in" })).toBeNull();
  });

  it("offers a retry and the settings link when the connections cannot be reached", async () => {
    render(
      <RepositoryPicker
        ownerId={OWNER}
        fetchJson={async () => {
          throw new TypeError("Failed to fetch");
        }}
        onSelect={vi.fn()}
        onClose={vi.fn()}
        onConnect={vi.fn()}
      />,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(/Could not reach the server/);
    expect(screen.getByRole("button", { name: "Retry" })).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Manage access in Settings → Connections" }),
    ).toBeVisible();
    // The alert already says why the list is empty.
    expect(screen.queryByText("No repositories available with write access.")).toBeNull();
  });
});
