import { render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const replace = vi.fn();
let query = new URLSearchParams();
const connections = vi.fn();
const overview = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace }),
  useSearchParams: () => query,
}));
vi.mock("./connections.tsx", () => ({
  GitHubConnections: (props: { callbackStatus?: string; draftId?: string }) => {
    connections(props);
    return <p>Connected account</p>;
  },
}));
vi.mock("../settings/connections-overview.tsx", () => ({
  ConnectionsOverview: (props: { draftId?: string }) => {
    overview(props);
    return <p>Every connection</p>;
  },
}));
const { LiveConnectionsOverview, LiveGitHubConnections } = await import("./live-connections.tsx");

const draftId = "4f1c5a0e-9b5d-4a63-9f2a-3d6c1b2e8a70";
beforeEach(() => {
  vi.clearAllMocks();
  query = new URLSearchParams();
});

describe("Connections pages", () => {
  it("hands GitHub's page the callback result and the draft from the address", () => {
    query = new URLSearchParams({ github: "connected", draft: draftId });
    render(<LiveGitHubConnections />);
    expect(connections).toHaveBeenCalledWith({ callbackStatus: "connected", draftId });
  });

  it("drops a draft that is not one", () => {
    query = new URLSearchParams({ draft: "../dashboard" });
    render(<LiveConnectionsOverview />);
    expect(overview).toHaveBeenCalledWith({ draftId: undefined });
    expect(replace).not.toHaveBeenCalled();
  });

  it("passes a callback that landed on the overview along to GitHub's page, draft and all", () => {
    query = new URLSearchParams({ github: "error", draft: draftId });
    render(<LiveConnectionsOverview />);
    expect(replace).toHaveBeenCalledWith(
      `/settings/connections/github?github=error&draft=${draftId}`,
    );
    expect(overview).not.toHaveBeenCalled();
  });
});
