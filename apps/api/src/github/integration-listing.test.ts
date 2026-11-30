import { generateKeyPairSync, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { InMemoryEventBus } from "@nap/db/testing/in-memory-event-bus";
import { InMemoryEventStore } from "@nap/db/testing/in-memory-event-store";
import { InMemoryGitHubStore } from "@nap/db/testing/in-memory-github-store";
import { InMemorySessionStore } from "@nap/db/testing/in-memory-session-store";
import { InMemorySnapshotStore } from "@nap/db/testing/in-memory-snapshot-store";
import { InMemorySandboxManager } from "@nap/sandbox/testing/in-memory-sandbox-manager";
import { InMemoryObjectStore } from "@nap/storage/testing/in-memory-object-store";
import { describe, expect, it, vi } from "vitest";
import { GitHubApp } from "./app.ts";
import type { GitBroker } from "./git-broker.ts";
import { GitHubIntegration, REPOSITORY_LIST_TTL_MS } from "./integration.ts";

const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();
const config = {
  appId: 42,
  slug: "nap-test",
  clientId: "client",
  clientSecret: "server-client-secret",
  privateKey,
  webhookSecret: "server-webhook-secret",
  apiUrl: "https://nap.example",
  webOrigin: "https://web.example",
};
const json = (body: unknown, status = 200) => Response.json(body, { status });

/** One installation, 99, selecting `org/app` and `count` more, as GitHub would list it. */
async function fixture(count: number) {
  let now = 1_000_000;
  const github = {
    permission: "write",
    permissionStatus: 200,
    calls: [] as string[],
    /** When set, permission checks wait on it. */
    gate: undefined as Promise<void> | undefined,
  };
  const fetcher = async (url: string) => {
    const path = new URL(url).pathname;
    github.calls.push(path);
    if (path === "/app/installations/99")
      return json({
        id: 99,
        app_id: 42,
        account: { id: 88, login: "org", type: "Organization" },
        suspended_at: null,
      });
    if (path.endsWith("/access_tokens"))
      return json({ token: "t", expires_at: new Date(now + 3_600_000).toISOString() });
    if (path === "/installation/repositories")
      return json({
        repositories: ["org/app", ...Array.from({ length: count }, (_, i) => `org/repo-${i}`)].map(
          (fullName, i) => ({
            id: 100 + i,
            full_name: fullName,
            default_branch: "main",
            private: true,
          }),
        ),
      });
    if (path.endsWith("/permission")) {
      await github.gate;
      return json(
        { permission: github.permission, user: { id: 7, login: "owner" } },
        github.permissionStatus,
      );
    }
    return json({ message: "Not Found" }, 404);
  };
  const store = new InMemoryGitHubStore();
  const userId = randomUUID();
  await store.bindInstallation({
    installationId: 99,
    userId,
    githubUserId: 7,
    githubLogin: "owner",
    accountLogin: "org",
    accountType: "Organization",
    status: "active",
  });
  const service = new GitHubIntegration({
    store,
    app: new GitHubApp(config, fetcher),
    broker: {} as GitBroker,
    sandbox: new InMemorySandboxManager(),
    sessions: new InMemorySessionStore([]),
    objects: new InMemoryObjectStore(),
    snapshots: new InMemorySnapshotStore(),
    events: new InMemoryEventStore(),
    bus: new InMemoryEventBus(),
    now: () => now,
  });
  return {
    store,
    userId,
    service,
    github,
    permissionChecks: () => github.calls.filter((path) => path.endsWith("/permission")).length,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("the remembered repository listing", () => {
  it("serves a repeat listing from memory, and checks GitHub again once it is stale", async () => {
    // One GitHub call per repository is what made the picker slow to open; a second open within
    // the window must not pay for them again.
    const f = await fixture(10);
    const first = await f.service.repositories(f.userId, 99);
    expect(f.permissionChecks()).toBe(11);
    f.advance(REPOSITORY_LIST_TTL_MS - 1);
    expect(await f.service.repositories(f.userId, 99)).toEqual(first);
    expect(f.permissionChecks()).toBe(11);
    f.github.permission = "read";
    f.advance(2);
    expect(await f.service.repositories(f.userId, 99)).toEqual({ ok: true, value: [] });
    expect(f.permissionChecks()).toBe(22);
  });

  it("never serves a remembered listing once the installation is disconnected or another user asks", async () => {
    const f = await fixture(0);
    expect(await f.service.repositories(f.userId, 99)).toMatchObject({ ok: true });
    expect(await f.service.repositories(randomUUID(), 99)).toMatchObject({
      ok: false,
      error: { code: "access_denied" },
    });
    await f.store.setInstallationStatus(99, "disconnected");
    expect(await f.service.repositories(f.userId, 99)).toMatchObject({
      ok: false,
      error: { code: "access_denied" },
    });
  });

  it("does not remember a failed listing", async () => {
    const f = await fixture(0);
    f.github.permissionStatus = 502;
    expect(await f.service.repositories(f.userId, 99)).toMatchObject({ ok: false });
    f.github.permissionStatus = 200;
    expect(await f.service.repositories(f.userId, 99)).toMatchObject({
      ok: true,
      value: [{ id: 100 }],
    });
  });

  it("forgets an installation's listing when told its access changed", async () => {
    const f = await fixture(0);
    await f.service.repositories(f.userId, 99);
    f.service.invalidate(99);
    await f.service.repositories(f.userId, 99);
    expect(f.permissionChecks()).toBe(2);
  });

  it("does not remember a listing that was in flight when its access changed", async () => {
    const f = await fixture(0);
    let open = () => {};
    f.github.gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const listing = f.service.repositories(f.userId, 99);
    await vi.waitFor(() => expect(f.permissionChecks()).toBe(1));
    f.service.invalidate(99);
    open();
    await listing;
    f.github.gate = undefined;
    await f.service.repositories(f.userId, 99);
    expect(f.permissionChecks()).toBe(2);
  });

  it("is the only caller of the app's own invalidate, so no change of access skips the listings", () => {
    // Calling `GitHubApp.invalidate` directly drops the tokens and keeps a repository listing that
    // no longer matches the installation.
    const root = join(import.meta.dirname, "..");
    const callers = readdirSync(root, { recursive: true, encoding: "utf8" })
      .filter((path) => path.endsWith(".ts") && !path.endsWith(".test.ts"))
      .filter((path) => /\bapp\??\.invalidate\(/.test(readFileSync(join(root, path), "utf8")));
    expect(callers).toEqual([join("github", "integration.ts")]);
  });
});
