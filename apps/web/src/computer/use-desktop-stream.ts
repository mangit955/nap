"use client";

import { type ComputerStream, ComputerStreamSchema } from "@nap/shared/computer-access";
import { useEffect, useRef, useState } from "react";
import { credentialedFetch } from "../api/credentialed-fetch.ts";
import type { FetchJson } from "../files/use-project-files.ts";

type StreamState =
  | { status: "idle" | "loading" | "error" }
  | { status: "ready"; credentials: ComputerStream };
const BASE_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:3001";

/**
 * How long a pane reuses credentials it already fetched. The stream route starts the desktop
 * before it answers, so a fetch per tab switch is a wait per tab switch; the password and the
 * address stay the same for a machine's life. A failed connection drops them (`retry`).
 */
export const STREAM_CREDENTIALS_REUSE_MS = 10 * 60_000;

type CredentialCache = Map<string, { credentials: ComputerStream; at: number }>;
function remembered(cache: CredentialCache, key: string | null): ComputerStream | undefined {
  const entry = key === null ? undefined : cache.get(key);
  return entry && Date.now() - entry.at < STREAM_CREDENTIALS_REUSE_MS
    ? entry.credentials
    : undefined;
}

/**
 * Credentials live only in this pane's memory, never in the session log or browser storage.
 */
export function useDesktopStream({
  sessionId,
  sandboxId,
  active,
  fetchJson = credentialedFetch,
}: {
  sessionId: string | undefined;
  sandboxId: string | undefined;
  active: boolean;
  fetchJson?: FetchJson | undefined;
}) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ identity: string; state: StreamState } | null>(null);
  const cache = useRef<CredentialCache>(new Map());
  const machine = sessionId && sandboxId ? JSON.stringify([sessionId, sandboxId]) : null;
  const identity = active && machine ? JSON.stringify([machine, attempt]) : null;
  useEffect(() => {
    if (!identity || !sessionId || !machine) {
      setResult(null);
      return;
    }
    const known = remembered(cache.current, machine);
    if (known) {
      setResult({ identity, state: { status: "ready", credentials: known } });
      return;
    }
    const controller = new AbortController();
    let current = true;
    setResult({ identity, state: { status: "loading" } });
    void (async () => {
      try {
        const response = await fetchJson(
          `${BASE_URL}/sessions/${encodeURIComponent(sessionId)}/computer/stream`,
          { credentials: "include", cache: "no-store", signal: controller.signal },
        );
        if (!response.ok) throw new Error("Stream unavailable");
        const credentials = ComputerStreamSchema.parse(await response.json());
        if (credentials.width !== 1024 || credentials.height !== 768)
          throw new Error("Unexpected screen size");
        if (!current) return;
        cache.current.set(machine, { credentials, at: Date.now() });
        setResult({ identity, state: { status: "ready", credentials } });
      } catch {
        if (current) setResult({ identity, state: { status: "error" } });
      }
    })();
    return () => {
      current = false;
      controller.abort();
    };
  }, [identity, sessionId, machine, fetchJson]);
  const known = identity === null ? undefined : remembered(cache.current, machine);
  const state: StreamState =
    identity === null
      ? { status: "idle" }
      : result?.identity === identity
        ? result.state
        : known
          ? { status: "ready", credentials: known }
          : { status: "loading" };
  return {
    state,
    generation: identity,
    retry: () => {
      // A retry is for a connection that failed, so what it was given may be what failed.
      if (machine) cache.current.delete(machine);
      setAttempt((value) => value + 1);
    },
  };
}
