/**
 * The real S3 client against a local server that misbehaves on purpose.
 *
 * The stubbed client in `r2-object-store.test.ts` cannot say anything about timeouts: they live
 * in the SDK's request handler, so only a real socket shows whether a silent server ends a put
 * or leaves it pending for good. Limits here are milliseconds so the suite stays fast; what each
 * one means, and the production values, are on `R2Timeouts`.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  createR2Client,
  R2_TIMEOUTS,
  R2ObjectStore,
  type R2Timeouts,
  requestTimeoutFor,
} from "./r2-object-store.ts";

const CONFIG = {
  accountId: "test-account",
  bucket: "nap-test",
  accessKeyId: "test-key",
  secretAccessKey: "test-secret",
};
const KEY = "projects/p1/1735689600000-abc.bundle";

let server: Server | undefined;

afterEach(async () => {
  const s = server;
  server = undefined;
  if (s === undefined) return;
  // A server that never answers keeps its connections open; close them or `close` waits on them.
  s.closeAllConnections();
  await new Promise((resolve) => s.close(resolve));
});

/** Starts a server on a free port and returns the endpoint to hand the client. */
async function serve(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<string> {
  const s = createServer(handler);
  server = s;
  await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

/** Reads a request body one chunk per tick, then calls `done`: an upload that is slow but moving. */
function readSlowly(
  req: IncomingMessage,
  chunkBytes: number,
  everyMs: number,
  done: (received: number) => void,
) {
  let received = 0;
  const timer = setInterval(() => {
    const chunk: Buffer | null = req.read(chunkBytes);
    if (chunk !== null) received += chunk.length;
  }, everyMs);
  req.on("end", () => {
    clearInterval(timer);
    done(received);
  });
  req.on("close", () => clearInterval(timer));
}

function store(endpoint: string, timeouts: R2Timeouts): R2ObjectStore {
  return new R2ObjectStore(createR2Client(CONFIG, { endpoint, timeouts }));
}

describe("an R2 server that never answers", () => {
  it("fails the put as unavailable once the socket goes quiet, instead of hanging", async () => {
    // Accepts the request, reads every byte of it, and says nothing. Before the client had
    // timeouts this put was still pending after 150 seconds.
    const seen: string[] = [];
    const endpoint = await serve((req) => {
      seen.push(`${req.method} ${req.url}`);
      req.resume();
    });
    const startedAt = Date.now();

    const result = await store(endpoint, {
      connectMs: 1_000,
      idleMs: 200,
      requestBaseMs: 60_000,
      minBytesPerSecond: 1,
    }).put(KEY, new TextEncoder().encode("PACK-bundle-bytes"));

    // Every attempt the SDK makes, retries included, ends on the idle limit.
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(result).toMatchObject({ ok: false, error: { code: "unavailable" } });
    if (result.ok) return;
    expect(result.error.message).toContain("inactivity");
    // It reached the server and hung there; this is not a refused connection.
    expect(seen[0]).toMatch(/^PUT \/nap-test\/projects\/p1\//);
  }, 15_000);

  it("fails an upload that trickles in under the whole-request ceiling", async () => {
    // Bytes keep moving, so the socket is never idle; the ceiling is what ends it.
    const endpoint = await serve((req, res) => readSlowly(req, 16 * 1024, 50, () => res.end()));
    const startedAt = Date.now();

    const result = await store(endpoint, {
      connectMs: 1_000,
      idleMs: 5_000,
      requestBaseMs: 300,
      minBytesPerSecond: Number.MAX_SAFE_INTEGER,
    }).put(KEY, new Uint8Array(16 * 1024 * 1024));

    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(result).toMatchObject({ ok: false, error: { code: "unavailable" } });
    if (result.ok) return;
    expect(result.error.message).toContain("requestTimeout");
  }, 15_000);
});

describe("an R2 server that is slow but moving", () => {
  it("completes an upload that outlasts both the idle limit and the base ceiling", async () => {
    // A large bundle on a slow link: no gap of the idle limit, but many of them end to end, and
    // longer than the ceiling an empty body would get. Its own ceiling grows with its size.
    const body = new Uint8Array(24 * 1024 * 1024).fill(7);
    let received = 0;
    const endpoint = await serve((req, res) =>
      readSlowly(req, 256 * 1024, 20, (bytes) => {
        received = bytes;
        res.setHeader("ETag", '"etag"');
        res.end();
      }),
    );
    const timeouts = {
      connectMs: 1_000,
      idleMs: 1_000,
      requestBaseMs: 500,
      // About 6.5 seconds for this body, against the 2 or so it takes to read.
      minBytesPerSecond: 4 * 1024 * 1024,
    };
    const startedAt = Date.now();

    const result = await store(endpoint, timeouts).put(KEY, body);

    expect(result).toEqual({ ok: true, value: undefined });
    expect(received).toBe(body.byteLength);
    const elapsed = Date.now() - startedAt;
    expect(elapsed).toBeGreaterThan(timeouts.idleMs);
    expect(elapsed).toBeGreaterThan(timeouts.requestBaseMs);
  }, 30_000);
});

describe("the whole-request ceiling", () => {
  it("grows with the body so a large bundle on a healthy link is never cut off", () => {
    expect(requestTimeoutFor(0)).toBe(R2_TIMEOUTS.requestBaseMs);
    // 100 MiB at the slowest rate still counted as working.
    expect(requestTimeoutFor(100 * 1024 * 1024)).toBe(R2_TIMEOUTS.requestBaseMs + 400_000);
  });
});
