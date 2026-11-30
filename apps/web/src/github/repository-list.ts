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

function entry(key: string): Entry {
  let found = remembered.get(key);
  if (found === undefined) {
    found = { list: undefined, pending: undefined };
    remembered.set(key, found);
  }
  return found;
}

/**
 * Drops every remembered list and orphans any fetch in flight, so the next open asks the server
 * afresh: after a connection changes on this page, and between tests.
 */
export function forgetRepositoryLists(): void {
  remembered.clear();
}

async function fetchList(fetchJson: FetchJson, baseUrl: string): Promise<RepositoryList> {
  const connection = await githubRequest(
    fetchJson,
    `${baseUrl}/github/connections`,
    GitHubConnectionsSchema,
  );
  if (!connection.ok)
    return connection.code === SIGN_IN_REQUIRED
      ? { kind: "guest" }
      : { kind: "loaded", choices: [], errors: [connection.error] };
  const installations = connection.value.installations.filter((item) => item.status === "active");
  if (!installations.length) return { kind: "disconnected" };
  // The installation endpoint traverses GitHub pagination and checks the connected user's write
  // permission. Read every installation, including ones without any imported projects, all at once.
  const results = await Promise.all(
    installations.map(async (installation) => ({
      installation,
      result: await githubRequest(
        fetchJson,
        `${baseUrl}/github/installations/${installation.installationId}/repositories`,
        GitHubRepositoriesSchema,
      ),
    })),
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
    else errors.push(`${installation.accountLogin}: ${result.error}`);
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
  const found = entry(keyOf(ownerId, baseUrl));
  if (found.pending !== undefined) return found.pending;
  const pending = fetchList(fetchJson, baseUrl).then(
    (list) => {
      found.list = list;
      found.pending = undefined;
      return list;
    },
    (error: unknown) => {
      found.pending = undefined;
      throw error;
    },
  );
  found.pending = pending;
  return pending;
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
 * joining one in flight.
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
    remembered.delete(key);
    setShown({ key, list: undefined });
    setAttempt((value) => value + 1);
  }, [key]);
  // Another user's list never shows, even for the render before the effect catches up.
  const list = shown.key === key ? shown.list : rememberedRepositoryList(ownerId, baseUrl);
  return { list, retry };
}
