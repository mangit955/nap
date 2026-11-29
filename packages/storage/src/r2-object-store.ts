/**
 * `ObjectStore` over Cloudflare R2.
 *
 * R2 speaks the S3 API, so this is the AWS S3 client pointed at an R2 endpoint with the region
 * fixed to `auto` — R2 has no regions, and the signature requires one anyway. Nothing about the
 * bucket is special: the port's whole surface is put, get and delete by key.
 *
 * **The SDK is injected as a narrow three-method client**, the same shape `E2BSandboxManager`
 * uses. What is worth testing here is the error mapping, and the mapping is the part a network
 * cannot be asked about on demand — a stub that throws exactly the failure under discussion
 * makes each case a two-line test instead of an unreproducible one.
 *
 * The distinction the mapping exists to preserve: **an object that is not there and a store
 * that cannot be reached are different answers.** Restoring a project falls back to a fresh
 * template for the first and refuses to open for the second, because a fresh template handed
 * out during an outage invites the next teardown to overwrite a good snapshot with nothing.
 */

import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import type { ObjectStore, ObjectStoreError } from "@nap/shared/ports/object-store";
import type { Result, VoidResult } from "@nap/shared/result";

/** Exactly what this adapter asks of an object store, and nothing the SDK adds around it. */
export type R2Client = {
  put(key: string, bytes: Uint8Array): Promise<void>;
  /** Throws when the key is absent; the store below is what turns that into a value. */
  get(key: string): Promise<Uint8Array>;
  delete(key: string): Promise<void>;
};

export type R2Config = {
  accountId: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
};

/** R2 gives every account one endpoint; the bucket is a path within it, not a hostname. */
export function r2Endpoint(accountId: string): string {
  return `https://${accountId}.r2.cloudflarestorage.com`;
}

/**
 * How long a request to R2 may go without an answer before it fails as `unavailable`.
 *
 * The SDK's default is no limit at all: a server that accepts an upload and never answers kept a
 * put pending for good, holding the turn that took the snapshot (and the session's next message
 * behind it) or a thumbnail's place in its lane (ADR-0022). Three limits, because a snapshot
 * bundle is the whole repository's history and can be large, and one number cannot both catch a
 * dead server quickly and let a slow but moving upload finish:
 *
 * - `connectMs` bounds opening the TCP connection. A TLS handshake that stalls after it is left to
 *   the ceiling below.
 * - `idleMs` is the socket going quiet before the response's headers: no byte sent or received
 *   for that long, as this process's own socket sees it. An upload still being read never trips
 *   it while writes keep going out; the quiet stretch it can trip on is the end, while the
 *   kernel's send buffer drains to the server, which is why the limit is long.
 *   This is the one that catches the server that read the request and went silent.
 * - The whole request, up to the response's headers, gets `requestBaseMs` plus the time the body
 *   takes at `minBytesPerSecond`. That is the ceiling for an upload that trickles: bytes keep
 *   moving, so it is never idle, but at that rate it is broken. Scaling it by the body keeps a
 *   thumbnail's ceiling short and never cuts off a large bundle on a healthy link. A download's
 *   body, which arrives after the headers, gets the same ceiling for its size from `get`.
 *
 * Those are the handler's limits, and they end at the response's headers, except an idle limit
 * already armed by then (never on Bun 1.3.13). Whatever follows (a download's body, or an
 * error's body, which the SDK reads before its retries see the error) is bounded by each
 * operation's own deadline instead: `R2_ATTEMPTS` ceilings plus one base for the backoff between
 * them, for the request, and the ceiling for its size again for a download's body. That deadline
 * is what a caller can wait at most, whatever the runtime does.
 *
 * **On Bun 1.3.13, which production pins, the idle limit never fires**: that version ignores the
 * socket timeout the handler sets, over HTTP and HTTPS alike (Bun 1.4.2 and Node honour it). A
 * silent server is ended there by the whole-request ceiling instead, which is why the floor on
 * throughput is set high enough to keep that ceiling short.
 */
export type R2Timeouts = {
  connectMs: number;
  idleMs: number;
  requestBaseMs: number;
  minBytesPerSecond: number;
};

export const R2_TIMEOUTS: R2Timeouts = {
  // A TCP and TLS handshake to Cloudflare's edge takes milliseconds; ten seconds is an outage.
  connectMs: 10_000,
  // Long beside any pause a healthy upload has: the end of a put, where the kernel's send
  // buffer drains and R2 stores the object before answering, is the longest quiet stretch.
  idleMs: 60_000,
  requestBaseMs: 60_000,
  // 8 Mbit/s, far below any link between a datacenter and Cloudflare: a 100 MiB bundle gets
  // under three minutes, a 50 KB thumbnail one.
  minBytesPerSecond: 1024 * 1024,
};

/** The whole-request ceiling for a body of `bytes`; see `R2Timeouts`. */
export function requestTimeoutFor(bytes: number, timeouts: R2Timeouts = R2_TIMEOUTS): number {
  return timeouts.requestBaseMs + Math.ceil((bytes / timeouts.minBytesPerSecond) * 1000);
}

/** The SDK's own default, set explicitly because each operation's deadline counts on it. */
const R2_ATTEMPTS = 3;

/** How long one operation, retries included, may take for a body of `bytes`; see `R2Timeouts`. */
function operationTimeoutFor(bytes: number, timeouts: R2Timeouts): number {
  return R2_ATTEMPTS * requestTimeoutFor(bytes, timeouts) + timeouts.requestBaseMs;
}

/**
 * `work`, unless `ms` pass first: then the request under it is aborted and this rejects.
 *
 * Raced rather than only aborted, because on Bun 1.3.13 an abort does not reach a response that
 * is already streaming, and `work` would go on waiting.
 */
async function withinDeadline<T>(
  work: Promise<T>,
  ms: number,
  abort: AbortController,
  what: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      abort.abort();
      reject(new Error(`R2 did not finish ${what} within ${ms} ms`));
    }, ms);
  });
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `endpoint` replaces R2's own, so a test can point the real SDK at a local server that
 * misbehaves on purpose; `timeouts` lets that test fail in milliseconds rather than minutes.
 */
export type R2Transport = {
  endpoint?: string;
  timeouts?: R2Timeouts;
};

export function createR2Client(config: R2Config, transport: R2Transport = {}): R2Client {
  const timeouts = transport.timeouts ?? R2_TIMEOUTS;
  const client = new S3Client({
    // R2 has no regions, but SigV4 signs one in, and `auto` is what Cloudflare documents.
    region: "auto",
    endpoint: transport.endpoint ?? r2Endpoint(config.accountId),
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
    maxAttempts: R2_ATTEMPTS,
    // R2 never answers `100 Continue`. Asked for one, as the SDK does for any body of 2 MiB or
    // more, the handler holds the body back for as long as the request's ceiling, so the attempt
    // times out before any of the body is sent: no large snapshot would ever be stored.
    expectContinueHeader: false,
    requestHandler: {
      connectionTimeout: timeouts.connectMs,
      socketTimeout: timeouts.idleMs,
      // The default, given here so each request's own ceiling below has something to fall
      // back to; a request without one would otherwise have only the idle limit.
      requestTimeout: requestTimeoutFor(0, timeouts),
      // Without this a breached `requestTimeout` is only logged, and the request goes on.
      throwOnRequestTimeout: true,
    },
  });

  return {
    async put(key, bytes) {
      const abort = new AbortController();
      await withinDeadline(
        client.send(new PutObjectCommand({ Bucket: config.bucket, Key: key, Body: bytes }), {
          abortSignal: abort.signal,
          requestTimeout: requestTimeoutFor(bytes.byteLength, timeouts),
        }),
        operationTimeoutFor(bytes.byteLength, timeouts),
        abort,
        `putting ${key}`,
      );
    },
    async get(key) {
      const abort = new AbortController();
      const response = await withinDeadline(
        client.send(new GetObjectCommand({ Bucket: config.bucket, Key: key }), {
          abortSignal: abort.signal,
        }),
        operationTimeoutFor(0, timeouts),
        abort,
        `answering for ${key}`,
      );
      if (response.Body === undefined) {
        throw new Error(`R2 returned no body for ${key}`);
      }
      // The body arrives after the headers, so it gets a deadline of its own, the ceiling an
      // upload of the same size would get. Without a length, the base alone.
      return await withinDeadline(
        response.Body.transformToByteArray(),
        requestTimeoutFor(response.ContentLength ?? 0, timeouts),
        abort,
        `sending ${key}`,
      );
    },
    async delete(key) {
      const abort = new AbortController();
      await withinDeadline(
        client.send(new DeleteObjectCommand({ Bucket: config.bucket, Key: key }), {
          abortSignal: abort.signal,
        }),
        operationTimeoutFor(0, timeouts),
        abort,
        `deleting ${key}`,
      );
    },
  };
}

export class R2ObjectStore implements ObjectStore {
  readonly #client: R2Client;

  constructor(client: R2Client) {
    this.#client = client;
  }

  async put(key: string, bytes: Uint8Array): Promise<VoidResult<ObjectStoreError>> {
    try {
      await this.#client.put(key, bytes);
      return { ok: true, value: undefined };
    } catch (cause) {
      return { ok: false, error: toObjectStoreError(cause) };
    }
  }

  async get(key: string): Promise<Result<Uint8Array, ObjectStoreError>> {
    try {
      return { ok: true, value: await this.#client.get(key) };
    } catch (cause) {
      return { ok: false, error: toObjectStoreError(cause) };
    }
  }

  async delete(key: string): Promise<VoidResult<ObjectStoreError>> {
    try {
      await this.#client.delete(key);
      return { ok: true, value: undefined };
    } catch (cause) {
      // Already gone is the outcome the caller wanted. Reporting it as a failure would make
      // deleting a project fail on the one snapshot that had already been cleaned up.
      if (toObjectStoreError(cause).code === "not_found") return { ok: true, value: undefined };
      return { ok: false, error: toObjectStoreError(cause) };
    }
  }
}

/**
 * Matched on `name` and HTTP status rather than `instanceof`.
 *
 * The SDK raises `NoSuchKey` for a missing object and `NotFound` for a missing head — two
 * classes with one meaning — and both carry a 404. Reading the status as well as the name means
 * a third class with the same meaning does not need this function edited to be understood.
 */
function toObjectStoreError(cause: unknown): ObjectStoreError {
  const message = cause instanceof Error ? cause.message : String(cause);
  const name = cause instanceof Error ? cause.name : "";
  const status =
    typeof cause === "object" && cause !== null && "$metadata" in cause
      ? (cause.$metadata as { httpStatusCode?: number }).httpStatusCode
      : undefined;

  if (name === "NoSuchKey" || name === "NotFound" || status === 404) {
    return { code: "not_found", message };
  }

  return { code: "unavailable", message };
}
