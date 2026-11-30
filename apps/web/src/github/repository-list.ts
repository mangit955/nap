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
 * meanwhile. Keyed by the fetcher first, so each test's fake has a store of its own.
 */
type Entry = { list: RepositoryList | undefined; pending: Promise<RepositoryList> | undefined };
const remembered = new WeakMap<FetchJson, Map<string, Entry>>();

function entry(fetchJson: FetchJson, key: string): Entry {
  let byKey = remembered.get(fetchJson);
  if (byKey === undefined) {
    byKey = new Map();
    remembered.set(fetchJson, byKey);
  }
  let found = byKey.get(key);
  if (found === undefined) {
    found = { list: undefined, pending: undefined };
    byKey.set(key, found);
  }
  return found;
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
  key: string,
  baseUrl: string,
): Promise<RepositoryList> {
  const found = entry(fetchJson, key);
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

/** What the last fetch for this user returned, if one has finished on this page. */
export function rememberedRepositoryList(
  fetchJson: FetchJson,
  key: string,
): RepositoryList | undefined {
  return remembered.get(fetchJson)?.get(key)?.list;
}

/**
 * The list for one picker: what was remembered at once, then a fresh fetch in its place. `list` is
 * undefined only while nothing has ever come back. `retry` fetches again.
 */
export function useRepositoryList(fetchJson: FetchJson, key: string, baseUrl: string) {
  const [list, setList] = useState(() => rememberedRepositoryList(fetchJson, key));
  const [refreshing, setRefreshing] = useState(true);
  const [attempt, setAttempt] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt explicitly retries the same load.
  useEffect(() => {
    let cancelled = false;
    setRefreshing(true);
    void loadRepositoryList(fetchJson, key, baseUrl).then(
      (next) => {
        if (cancelled) return;
        setList(next);
        setRefreshing(false);
      },
      () => {
        if (!cancelled) setRefreshing(false);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [fetchJson, key, baseUrl, attempt]);
  const retry = useCallback(() => {
    setList(undefined);
    setAttempt((value) => value + 1);
  }, []);
  return { list, refreshing, retry };
}
