import { SIGN_IN_REQUIRED } from "@nap/shared/api-error";
import {
  GitHubConnectionsSchema,
  GitHubRepositoriesSchema,
  type GitHubRepository,
} from "@nap/shared/github-protocol";
import { useCallback, useEffect, useState } from "react";
import type { FetchJson } from "../files/use-project-files.ts";
import { githubRequest } from "./request.ts";

export type RepositoryChoice = { installationId: number; repository: GitHubRepository };
export type RepositoryList =
  /** A guest session, which the server refuses outright: nothing here can be retried. */
  | { kind: "guest" }
  | { kind: "disconnected" }
  | { kind: "loaded"; choices: RepositoryChoice[]; errors: string[] };

/**
 * The last list each signed-in user was shown, kept for the life of the page so the picker opens
 * with it on screen instead of behind a fetch that takes seconds (a GitHub permission check per
 * repository). Every open still fetches again and replaces it; this only decides what shows
 * meanwhile.
 */
type Entry = { list: RepositoryList | undefined; pending: Promise<RepositoryList> | undefined };
const remembered = new Map<string, Entry>();
const keyOf = (ownerId: string, baseUrl: string) => `${baseUrl} ${ownerId}`;

/**
 * Drops every remembered list and orphans any fetch in flight, so the next open asks the server
 * afresh: after a connection changes on this page, and between tests.
 */
export function forgetRepositoryLists(): void {
  remembered.clear();
}

/** Installations listed at once; each listing already checks several repositories at once. */
const INSTALLATION_CONCURRENCY = 3;

/**
 * A failure that says nothing about access — no answer, an unreadable one, or the server or GitHub
 * unavailable — as against a refusal, which means the rows are gone.
 */
const passing = (failure: { status?: number | undefined }) =>
  failure.status === undefined || failure.status >= 500;

/**
 * The list as the server gives it now. Where a passing failure leaves part of it unknown, the rows
 * `previous` had for that part stay, beside the error, so a blip does not empty a list that was
 * on screen a moment ago.
 */
async function fetchList(
  fetchJson: FetchJson,
  baseUrl: string,
  previous: RepositoryList | undefined,
): Promise<RepositoryList> {
  const kept = previous?.kind === "loaded" ? previous.choices : [];
  const connection = await githubRequest(
    fetchJson,
    `${baseUrl}/github/connections`,
    GitHubConnectionsSchema,
  );
  if (!connection.ok)
    return connection.code === SIGN_IN_REQUIRED
      ? { kind: "guest" }
      : {
          kind: "loaded",
          choices: passing(connection) ? kept : [],
          errors: [connection.error],
        };
  const installations = connection.value.installations.filter((item) => item.status === "active");
  if (!installations.length) return { kind: "disconnected" };
  // The installation endpoint traverses GitHub pagination and checks the connected user's write
  // permission. Read every installation, including ones without any imported projects, a few at a
  // time: each listing already runs several permission checks at once, and GitHub throttles a
  // burst of concurrent requests.
  const results: {
    installation: (typeof installations)[number];
    result: Awaited<ReturnType<typeof githubRequest<{ repositories: GitHubRepository[] }>>>;
  }[] = [];
  let next = 0;
  const worker = async () => {
    for (
      let installation = installations[next++];
      installation;
      installation = installations[next++]
    )
      results.push({
        installation,
        result: await githubRequest(
          fetchJson,
          `${baseUrl}/github/installations/${installation.installationId}/repositories`,
          GitHubRepositoriesSchema,
        ),
      });
  };
  await Promise.all(
    Array.from({ length: Math.min(INSTALLATION_CONCURRENCY, installations.length) }, worker),
  );
  const choices: RepositoryChoice[] = [];
  const errors: string[] = [];
  for (const { installation, result } of results) {
    if (result.ok)
      choices.push(
        ...result.value.repositories.map((repository) => ({
          installationId: installation.installationId,
          repository,
        })),
      );
    else {
      errors.push(`${installation.accountLogin}: ${result.error}`);
      if (passing(result))
        choices.push(
          ...kept.filter((choice) => choice.installationId === installation.installationId),
        );
    }
  }
  choices.sort((a, b) => a.repository.fullName.localeCompare(b.repository.fullName));
  return { kind: "loaded", choices, errors };
}

/**
 * Fetches the list, sharing one request between every caller that asks while it is in flight —
 * the composer's warm-up and a picker opened straight after it — and remembers the answer.
 */
export function loadRepositoryList(
  fetchJson: FetchJson,
  ownerId: string,
  baseUrl: string,
): Promise<RepositoryList> {
  const key = keyOf(ownerId, baseUrl);
  const found = remembered.get(key) ?? { list: undefined, pending: undefined };
  remembered.set(key, found);
  if (found.pending !== undefined) return found.pending;
  // A fetch that Retry or a forget has since replaced answers its own callers but writes nothing.
  const pending: Promise<RepositoryList> = fetchList(fetchJson, baseUrl, found.list).then(
    (list) => {
      if (found.pending === pending) {
        found.list = list;
        found.pending = undefined;
      }
      return list;
    },
    (error: unknown) => {
      if (found.pending === pending) found.pending = undefined;
      throw error;
    },
  );
  found.pending = pending;
  return pending;
}

/**
 * Makes the next load start its own fetch instead of joining the one in flight, whose answer then
 * reaches only the callers already waiting on it. The remembered list stays.
 */
export function detachRepositoryFetch(ownerId: string, baseUrl: string): void {
  const found = remembered.get(keyOf(ownerId, baseUrl));
  if (found !== undefined) found.pending = undefined;
}

/** Fetches the list ahead of an open, unless one is remembered: the open refreshes it anyway. */
export function warmRepositoryList(fetchJson: FetchJson, ownerId: string, baseUrl: string): void {
  if (rememberedRepositoryList(ownerId, baseUrl) === undefined)
    void loadRepositoryList(fetchJson, ownerId, baseUrl);
}

/** What the last fetch for this user returned, if one has finished on this page. */
export function rememberedRepositoryList(
  ownerId: string,
  baseUrl: string,
): RepositoryList | undefined {
  return remembered.get(keyOf(ownerId, baseUrl))?.list;
}

/**
 * The list for one picker: what was remembered at once, then a fresh fetch in its place. `list` is
 * undefined only while nothing has come back for this user. `retry` starts a new fetch rather than
 * joining one in flight, and keeps what is on screen until it answers: the rows a passing failure
 * kept stay through a retry that fails the same way.
 */
export function useRepositoryList(fetchJson: FetchJson, ownerId: string, baseUrl: string) {
  const key = keyOf(ownerId, baseUrl);
  const [shown, setShown] = useState(() => ({
    key,
    list: rememberedRepositoryList(ownerId, baseUrl),
  }));
  const [attempt, setAttempt] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt explicitly retries the same load.
  useEffect(() => {
    let cancelled = false;
    void loadRepositoryList(fetchJson, ownerId, baseUrl).then(
      (list) => {
        if (!cancelled) setShown({ key, list });
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [fetchJson, ownerId, baseUrl, key, attempt]);
  const retry = useCallback(() => {
    detachRepositoryFetch(ownerId, baseUrl);
    setAttempt((value) => value + 1);
  }, [ownerId, baseUrl]);
  // Another user's list never shows, even for the render before the effect catches up.
  const list = shown.key === key ? shown.list : rememberedRepositoryList(ownerId, baseUrl);
  return { list, retry };
}
