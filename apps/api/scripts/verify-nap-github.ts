/**
 * A GitHub for the verify-nap fixture: one installation, one repository and one open pull request
 * with a review comment waiting, all answered in memory. It lets the workspace's Pull requests
 * panel, and the feedback follow-up it starts, be driven through the real API and worker without
 * reaching GitHub.
 *
 * The pull request's head is the sha the fake sandbox reports for `git rev-parse HEAD`, so the
 * follow-up turn finds the workspace where the pull request left it and runs.
 */
import { generateKeyPairSync, randomUUID } from "node:crypto";
import type { InMemorySandboxManager } from "@nap/sandbox/testing/in-memory-sandbox-manager";
import { FAKE_BUNDLE } from "@nap/sandbox/testing/script-git";
import type { GitHubStore } from "@nap/shared/ports/github-store";
import { GitHubApp } from "../src/github/app.ts";
import type { GitBroker } from "../src/github/git-broker.ts";
import type { GitHubIntegration } from "../src/github/integration.ts";
import { GitHubEventProcessor } from "../src/github/webhook.ts";

/** What the fake sandbox answers for HEAD; see `fakeSandbox` in `fake-turn.ts`. */
const HEAD = "0".repeat(40);
const INSTALLATION_ID = 99;
const REPOSITORY = { id: 123, fullName: "verify/linked-app", defaultBranch: "main", private: true };
const PULL_REQUEST = 10;
const HEAD_BRANCH = "nap/linked";
export const LINKED_PROJECT = "Linked PR app";
export const REVIEW_COMMENT = "/nap Rename the notes heading to Fixture notes";

/**
 * Answers HEAD the way the pull request left it: its commit, on its branch. The integration reads
 * these through `git -c core.hooksPath=/dev/null …`, which `fakeSandbox`'s own scripts do not match.
 */
export function answerLinkedGit(sandbox: InMemorySandboxManager): InMemorySandboxManager {
  return sandbox
    .script(/rev-parse HEAD/, { exitCode: 0, stdout: `${HEAD}\n` })
    .script(/symbolic-ref --short HEAD/, { exitCode: 0, stdout: `${HEAD_BRANCH}\n` });
}

export function fakeGitHub(webOrigin: string): { app: GitHubApp; broker: GitBroker } {
  const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 })
    .privateKey.export({ type: "pkcs8", format: "pem" })
    .toString();
  const installation = {
    id: INSTALLATION_ID,
    app_id: 42,
    account: { id: 7, login: "verify", type: "User" },
    suspended_at: null,
  };
  const repository = {
    id: REPOSITORY.id,
    full_name: REPOSITORY.fullName,
    default_branch: REPOSITORY.defaultBranch,
    private: REPOSITORY.private,
  };
  const base = `/repos/${REPOSITORY.fullName}`;
  const app = new GitHubApp(
    {
      appId: 42,
      slug: "nap-verify",
      clientId: "verify-client",
      clientSecret: "verify-client-secret",
      privateKey,
      webhookSecret: "verify-nap-webhook-secret-long-enough",
      apiUrl: "https://api.github.invalid",
      webOrigin,
    },
    async (url) => {
      const path = new URL(url).pathname;
      if (path === `/app/installations/${INSTALLATION_ID}`) return Response.json(installation);
      if (path.endsWith("/access_tokens"))
        return Response.json({
          token: "verify-installation-token",
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        });
      if (path === "/installation/repositories")
        return Response.json({ repositories: [repository] });
      if (path.endsWith("/permission"))
        return Response.json({ permission: "write", user: { id: 7, login: "verify" } });
      if (path === base) return Response.json(repository);
      if (path.startsWith(`${base}/git/ref/heads/`))
        return Response.json({ object: { sha: HEAD } });
      if (path === `${base}/pulls/${PULL_REQUEST}`)
        return Response.json({
          number: PULL_REQUEST,
          title: "Build the notes app",
          body: "Opened by Nap.",
          draft: true,
          user: { id: 7, login: "verify" },
          html_url: `https://github.com/${REPOSITORY.fullName}/pull/${PULL_REQUEST}`,
          state: "open",
          merged_at: null,
          head: { sha: HEAD, ref: HEAD_BRANCH, repo: { id: REPOSITORY.id } },
          base: { ref: "main", sha: "b".repeat(40), repo: { id: REPOSITORY.id } },
        });
      if (path === `${base}/issues/${PULL_REQUEST}/comments`)
        return Response.json([
          {
            id: 500,
            body: REVIEW_COMMENT,
            user: { id: 7, login: "verify" },
            updated_at: "2026-12-15T12:00:00Z",
          },
        ]);
      if (path.endsWith("/check-runs")) return Response.json({ check_runs: [] });
      if (path.endsWith("/status")) return Response.json({ state: "success", statuses: [] });
      if (path.endsWith("/files") || path.endsWith("/reviews") || path.endsWith("/comments"))
        return Response.json([]);
      return Response.json({ message: "Not Found" }, { status: 404 });
    },
  );
  return {
    app,
    broker: {
      fetch: async () => ({ ok: true, value: FAKE_BUNDLE }),
      push: async () => ({ ok: true, value: undefined }),
    },
  };
}

/** The linked project, its published pull request, and the comment's pending feedback. */
export async function seedLinkedProject(
  store: GitHubStore,
  integration: GitHubIntegration,
  userId: string,
): Promise<void> {
  await store.bindInstallation({
    installationId: INSTALLATION_ID,
    userId,
    githubUserId: 7,
    githubLogin: "verify",
    accountLogin: "verify",
    accountType: "User",
    status: "active",
  });
  const binding = await store.importRepository({
    userId,
    installationId: INSTALLATION_ID,
    repository: REPOSITORY,
    name: LINKED_PROJECT,
    baseBranch: "main",
    environment: { setupCommand: null, devCommand: null, previewPort: null },
    autoPublish: true,
  });
  if (binding === null) throw new Error("The linked project could not be imported.");
  const job = await store.createJob({
    jobId: randomUUID(),
    projectId: binding.projectId,
    sessionId: binding.sessionId,
    baseBranch: "main",
    headBranch: HEAD_BRANCH,
    baseSha: "b".repeat(40),
    headSha: HEAD,
    pushedSha: HEAD,
    pullRequestNumber: PULL_REQUEST,
    pullRequestUrl: `https://github.com/${REPOSITORY.fullName}/pull/${PULL_REQUEST}`,
    pullRequestState: "open",
    publishState: "published",
    checkState: "unknown",
    reviewState: "unknown",
    error: null,
    updatedAt: new Date().toISOString(),
  });
  const refreshed = await new GitHubEventProcessor(integration).refreshPullRequest(binding, job);
  if (!refreshed.ok)
    throw new Error(`Seeding the review comment failed: ${refreshed.error.message}`);
}
