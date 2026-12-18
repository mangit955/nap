/**
 * `LocalDockerSandboxManager`: the `SandboxManager` port on local Docker containers, behind
 * `bun run computer:local`. Running host processes is `computer-local-process.ts`, opening the
 * image `computer-local-open.ts`, and the loopback bridge `computer-local-bridge.ts`.
 */

import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { listTreeViaExec } from "@nap/shared/list-tree";
import type {
  ExecOutputHandler,
  ExecResult,
  FileNode,
  ResumeOptions,
  Sandbox,
  SandboxError,
  SandboxManager,
} from "@nap/shared/ports/sandbox-manager";
import type { Result } from "@nap/shared/result";
import { z } from "zod";
import { type ContainerResource, closeBridge, openBridge } from "./computer-local-bridge.ts";
import {
  LABEL_IMAGE_DIGEST,
  LabelsSchema,
  type ManagerOptions,
  type OpenOptions,
  openLocalDocker,
} from "./computer-local-open.ts";
import {
  ADMIN_TIMEOUT_MS,
  delay,
  failure,
  MAX_ADMIN_STDERR_BYTES,
  MAX_ADMIN_STDOUT_BYTES,
  noSuchContainer,
  type ProcessOptions,
  type ProcessOutcome,
  parseJson,
  processMessage,
  runProcess,
  success,
} from "./computer-local-process.ts";

const EXEC_TIMEOUT_MS = 130_000;
const MAX_EXEC_STDOUT_BYTES = 24_000_000;
const MAX_EXEC_STDERR_BYTES = 4_000_000;
const MAX_COMMAND_BYTES = 256_000;
const PREVIEW_TIMEOUT_MS = 30_000;
const PREVIEW_PROBE_MS = 250;
const PREVIEW_PROBE_TIMEOUT_MS = 3_000;
const LOCAL_PORTS = new Set([5173, 6080]);
const CONTAINER_ID = /^[0-9a-f]{64}$/;
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const LABEL_RUN = "dev.nap.local.run";
const LABEL_PROJECT = "dev.nap.local.project";
const LABEL_SANDBOX = "dev.nap.local.sandbox";

const ContainerInspectSchema = z
  .array(
    z.object({
      Id: z.string().regex(CONTAINER_ID),
      State: z.object({ Running: z.boolean() }),
      Config: z.object({ Image: z.string().min(1), Labels: LabelsSchema }),
    }),
  )
  .length(1);
const HelperReplySchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), value: z.unknown() }),
  z.strictObject({
    ok: z.literal(false),
    code: z.enum(["exec_failed", "file_not_found", "unavailable"]),
  }),
]);
const FileNodesSchema = z.array(
  z.strictObject({ path: z.string().max(4_096), type: z.enum(["file", "directory"]) }),
);
const ExecStatusSchema = z.strictObject({ exitCode: z.int().min(0).max(255) });

/** What E2B accepts for a sandbox's lifetime, held to here so a local run fails the same way. */
function validTtl(ms: number): boolean {
  return Number.isInteger(ms) && ms >= 1 && ms <= 86_400_000;
}

function allowedSandboxPath(path: string): string | undefined {
  if (!path.startsWith("/")) return undefined;
  const normalized = posix.normalize(path);
  return normalized === "/home/user/app" || normalized.startsWith("/home/user/app/")
    ? normalized
    : undefined;
}

export class LocalDockerSandboxManager implements SandboxManager {
  readonly #runId: string;
  readonly #image: string;
  readonly #imageDigest: string;
  readonly #memoryMB: number;
  readonly #ttlMs: number;
  readonly #evidenceFile: string | undefined;
  readonly #resources = new Map<string, ContainerResource>();
  readonly #destroyed = new Set<string>();
  readonly #pendingCreates = new Set<Promise<Result<Sandbox, SandboxError>>>();
  #closing = false;
  #closePromise: Promise<Result<void, { message: string }>> | undefined;

  private constructor(options: ManagerOptions) {
    this.#runId = options.runId;
    this.#image = options.image;
    this.#imageDigest = options.imageDigest;
    this.#memoryMB = options.memoryMB;
    this.#ttlMs = options.ttlMs;
    this.#evidenceFile = options.evidenceFile;
  }

  static async open(
    options: OpenOptions,
  ): Promise<Result<LocalDockerSandboxManager, { message: string }>> {
    const opened = await openLocalDocker(options);
    return opened.ok ? { ok: true, value: new LocalDockerSandboxManager(opened.value) } : opened;
  }

  create(projectId: string): Promise<Result<Sandbox, SandboxError>> {
    if (this.#closing)
      return Promise.resolve(failure("destroyed", "Local Docker manager is closed."));
    if (!PROJECT_ID.test(projectId))
      return Promise.resolve(failure("exec_failed", "Project id is invalid for a Docker label."));
    const operation = this.#create(projectId);
    this.#pendingCreates.add(operation);
    operation.finally(() => this.#pendingCreates.delete(operation)).catch(() => undefined);
    return operation;
  }

  async #create(projectId: string): Promise<Result<Sandbox, SandboxError>> {
    const cidDirectory = mkdtempSync(join(tmpdir(), "nap-local-cid-"));
    const cidfile = join(cidDirectory, "container-id");
    const sandboxLabel = randomUUID();
    const name = `nap-local-${this.#runId.slice(0, 8)}-${sandboxLabel.slice(0, 8)}`;
    let containerId: string | undefined;
    try {
      const launched = await runProcess(
        "docker",
        [
          "container",
          "run",
          "--detach",
          "--rm",
          "--init",
          "--platform",
          "linux/amd64",
          "--cidfile",
          cidfile,
          "--name",
          name,
          "--network",
          "none",
          "--cpus",
          "2",
          "--memory",
          `${this.#memoryMB}m`,
          "--memory-swap",
          `${this.#memoryMB}m`,
          "--label",
          `${LABEL_RUN}=${this.#runId}`,
          "--label",
          `${LABEL_PROJECT}=${projectId}`,
          "--label",
          `${LABEL_SANDBOX}=${sandboxLabel}`,
          "--label",
          `${LABEL_IMAGE_DIGEST}=${this.#imageDigest}`,
          this.#image,
        ],
        { timeoutMs: ADMIN_TIMEOUT_MS, maxStdoutBytes: 4_096, maxStderrBytes: 65_536 },
      );
      const cidText = (() => {
        try {
          return readFileSync(cidfile, "utf8").trim();
        } catch {
          return "";
        }
      })();
      const stdoutId = launched.stdout.trim();
      const candidate = CONTAINER_ID.test(cidText) ? cidText : stdoutId;
      if (CONTAINER_ID.test(candidate)) {
        containerId = candidate;
        this.#register(containerId, projectId);
      }
      if (
        launched.status !== "completed" ||
        launched.exitCode !== 0 ||
        containerId === undefined ||
        (stdoutId !== "" && stdoutId !== containerId)
      ) {
        if (containerId !== undefined) await this.#remove(containerId);
        return failure(
          "unavailable",
          `Local Docker container startup failed: ${processMessage(launched)}`,
        );
      }
      const verified = await this.#inspect(containerId);
      const labels = verified?.Config.Labels;
      if (
        verified === undefined ||
        !verified.State.Running ||
        verified.Id !== containerId ||
        verified.Config.Image !== this.#image ||
        labels?.[LABEL_RUN] !== this.#runId ||
        labels?.[LABEL_PROJECT] !== projectId ||
        labels?.[LABEL_SANDBOX] !== sandboxLabel ||
        labels?.[LABEL_IMAGE_DIGEST] !== this.#imageDigest
      ) {
        await this.#remove(containerId);
        return failure("unavailable", "Local Docker rejected an unverified container.");
      }
      if (this.#closing) {
        await this.#remove(containerId);
        return failure("destroyed", "Local Docker manager is closed.");
      }
      const resource = this.#resources.get(containerId);
      if (resource === undefined)
        return failure("unavailable", "Local Docker lost its registered container.");
      this.#resetTimer(resource, this.#ttlMs);
      this.#evidence({ event: "created", containerId, projectId });
      return success({ id: containerId, projectId });
    } catch (cause) {
      if (containerId !== undefined) await this.#remove(containerId);
      return failure(
        "unavailable",
        `Local Docker container startup failed: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    } finally {
      rmSync(cidDirectory, { recursive: true, force: true });
    }
  }

  async resume(sandboxId: string, options?: ResumeOptions): Promise<Result<Sandbox, SandboxError>> {
    const keepAliveMs = options?.keepAliveMs;
    if (keepAliveMs !== undefined && !validTtl(keepAliveMs))
      return failure("exec_failed", "Sandbox TTL must be an integer from 1 to 86400000 ms.");
    const found = this.#find(sandboxId);
    if (!found.ok) return found;
    const resource = found.value;
    if (resource.state !== "live") return failure("destroyed", "Sandbox is being destroyed.");
    // Before asking Docker anything, so the timer cannot fire while Docker answers, and lengthened,
    // never shortened, as E2B's resume does. A resume that then fails leaves a sandbox nothing will
    // use living longer, which `destroy` and `close` still end.
    if (keepAliveMs !== undefined && Date.now() + keepAliveMs > resource.expiresAt)
      this.#resetTimer(resource, keepAliveMs);
    const inspected = await this.#inspect(resource.id);
    const labels = inspected?.Config.Labels;
    if (
      inspected === undefined ||
      !inspected.State.Running ||
      labels?.[LABEL_RUN] !== this.#runId ||
      labels?.[LABEL_PROJECT] !== resource.projectId ||
      labels?.[LABEL_IMAGE_DIGEST] !== this.#imageDigest
    ) {
      return failure("unavailable", "Local Docker sandbox identity could not be verified.");
    }
    return success({ id: resource.id, projectId: resource.projectId });
  }

  async destroy(sandboxId: string): Promise<Result<void, SandboxError>> {
    if (this.#destroyed.has(sandboxId)) return success(undefined);
    const found = this.#find(sandboxId);
    if (!found.ok) return found;
    return (await this.#remove(sandboxId))
      ? success(undefined)
      : failure("unavailable", "Local Docker could not verify sandbox removal.");
  }

  async extendTimeout(sandboxId: string, ms: number): Promise<Result<void, SandboxError>> {
    if (!validTtl(ms))
      return failure("exec_failed", "Sandbox TTL must be an integer from 1 to 86400000 ms.");
    const found = this.#find(sandboxId);
    if (!found.ok) return found;
    if (found.value.state !== "live") return failure("destroyed", "Sandbox is being destroyed.");
    this.#resetTimer(found.value, ms);
    return success(undefined);
  }

  async writeFile(
    sandboxId: string,
    path: string,
    contents: string,
  ): Promise<Result<void, SandboxError>> {
    return await this.writeFileBytes(sandboxId, path, Buffer.from(contents));
  }

  async readFile(sandboxId: string, path: string): Promise<Result<string, SandboxError>> {
    const read = await this.readFileBytes(sandboxId, path);
    return read.ok ? success(Buffer.from(read.value).toString("utf8")) : read;
  }

  async writeFileBytes(
    sandboxId: string,
    path: string,
    contents: Uint8Array,
  ): Promise<Result<void, SandboxError>> {
    const normalized = allowedSandboxPath(path);
    if (normalized === undefined)
      return failure("exec_failed", "Sandbox file path is outside the app.");
    const input = Buffer.from(contents);
    if (input.byteLength > 16_000_000)
      return failure("exec_failed", "Sandbox file exceeds the 16 MB limit.");
    const found = this.#find(sandboxId);
    if (!found.ok) return found;
    const reply = await this.#helper(
      found.value,
      "write",
      Buffer.from(normalized).toString("base64url"),
      input,
    );
    if (!reply.ok) return reply;
    return reply.value === null
      ? success(undefined)
      : failure("unavailable", "Local Docker file helper returned an invalid reply.");
  }

  async readFileBytes(sandboxId: string, path: string): Promise<Result<Uint8Array, SandboxError>> {
    const normalized = allowedSandboxPath(path);
    if (normalized === undefined)
      return failure("exec_failed", "Sandbox file path is outside the app.");
    const found = this.#find(sandboxId);
    if (!found.ok) return found;
    const reply = await this.#helper(
      found.value,
      "read",
      Buffer.from(normalized).toString("base64url"),
    );
    if (!reply.ok) return reply;
    const encoded = z.string().max(21_400_000).safeParse(reply.value);
    if (
      !encoded.success ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded.data)
    )
      return failure("unavailable", "Local Docker file helper returned invalid file bytes.");
    return success(new Uint8Array(Buffer.from(encoded.data, "base64")));
  }

  async listFiles(sandboxId: string, path: string): Promise<Result<FileNode[], SandboxError>> {
    const normalized = allowedSandboxPath(path);
    if (normalized === undefined)
      return failure("exec_failed", "Sandbox file path is outside the app.");
    const found = this.#find(sandboxId);
    if (!found.ok) return found;
    const reply = await this.#helper(
      found.value,
      "list",
      Buffer.from(normalized).toString("base64url"),
    );
    if (!reply.ok) return reply;
    const files = FileNodesSchema.safeParse(reply.value);
    if (!files.success || files.data.some((file) => allowedSandboxPath(file.path) === undefined))
      return failure("unavailable", "Local Docker file helper returned an invalid listing.");
    return success(files.data);
  }

  listTree(
    sandboxId: string,
    root: string,
    options: { exclude: readonly string[]; timeoutMs: number },
  ): Promise<Result<string[], SandboxError>> {
    return listTreeViaExec(this, sandboxId, root, options);
  }

  async exec(
    sandboxId: string,
    command: string,
    onOutput?: ExecOutputHandler,
    options?: { signal?: AbortSignal | undefined },
  ): Promise<Result<ExecResult, SandboxError>> {
    if (Buffer.byteLength(command) > MAX_COMMAND_BYTES)
      return failure("exec_failed", "Sandbox command exceeds the 256 KB limit.");
    const found = this.#find(sandboxId);
    if (!found.ok) return found;
    const resource = found.value;
    if (resource.state !== "live") return failure("destroyed", "Sandbox is being destroyed.");
    const operationId = randomUUID();
    const executed = await this.#containerProcess(
      resource,
      [
        "container",
        "exec",
        "-i",
        "--user",
        "user",
        "--workdir",
        "/home/user/app",
        resource.id,
        "node",
        "/usr/local/lib/nap-local/exec.mjs",
        operationId,
        Buffer.from(command).toString("base64url"),
      ],
      {
        timeoutMs: EXEC_TIMEOUT_MS,
        ...(options?.signal ? { signal: options.signal } : {}),
        maxStdoutBytes: MAX_EXEC_STDOUT_BYTES,
        maxStderrBytes: MAX_EXEC_STDERR_BYTES,
        ...(onOutput === undefined
          ? {}
          : {
              onStdout: (data: string) => onOutput({ stream: "stdout", data }),
              onStderr: (data: string) => onOutput({ stream: "stderr", data }),
            }),
      },
    );
    if (executed.status !== "completed" || executed.exitCode !== 0) {
      return failure(
        "unavailable",
        `Local Docker command transport failed: ${processMessage(executed)}`,
      );
    }
    const statusReply = await this.#helper(resource, "exec-result", operationId);
    if (!statusReply.ok) return statusReply;
    const status = ExecStatusSchema.safeParse(statusReply.value);
    if (!status.success) {
      return failure("unavailable", "Local Docker command status was unavailable.");
    }
    return success({
      exitCode: status.data.exitCode,
      stdout: executed.stdout,
      stderr: executed.stderr,
    });
  }

  async getPreviewUrl(sandboxId: string, port: number): Promise<Result<string, SandboxError>> {
    if (!LOCAL_PORTS.has(port))
      return failure("exec_failed", "Only the local Vite and VNC ports can be bridged.");
    const found = this.#find(sandboxId);
    if (!found.ok) return found;
    const resource = found.value;
    if (resource.state !== "live") return failure("destroyed", "Sandbox is being destroyed.");
    const existing = resource.bridges.get(port);
    if (existing !== undefined) {
      const address = existing.server.address();
      return typeof address === "object" && address !== null
        ? success(`http://127.0.0.1:${address.port}`)
        : failure("unavailable", "Local Docker bridge address is unavailable.");
    }
    return openBridge(resource, port);
  }

  async waitForPreview(
    sandboxId: string,
    port: number,
    opts?: { timeoutMs?: number },
  ): Promise<Result<string, SandboxError>> {
    const timeoutMs = opts?.timeoutMs ?? PREVIEW_TIMEOUT_MS;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000)
      return failure("exec_failed", "Preview timeout is invalid.");
    const url = await this.getPreviewUrl(sandboxId, port);
    if (!url.ok) return url;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), PREVIEW_PROBE_TIMEOUT_MS);
      try {
        await fetch(url.value, { signal: controller.signal });
        return url;
      } catch {
        await delay(Math.min(PREVIEW_PROBE_MS, Math.max(0, deadline - Date.now())));
      } finally {
        clearTimeout(timer);
      }
    }
    return failure("timeout", "Local Docker preview did not become ready before its deadline.");
  }

  close(): Promise<Result<void, { message: string }>> {
    if (this.#closePromise === undefined) {
      this.#closing = true;
      this.#closePromise = this.#close();
    }
    return this.#closePromise;
  }

  async #close(): Promise<Result<void, { message: string }>> {
    await Promise.allSettled([...this.#pendingCreates]);
    const failed: string[] = [];
    for (const id of [...this.#resources.keys()]) {
      if (!(await this.#remove(id))) failed.push(id);
    }
    this.#evidence({ event: "closed", failedContainers: failed.length });
    return failed.length === 0
      ? { ok: true, value: undefined }
      : {
          ok: false,
          error: { message: `Could not verify removal of ${failed.length} local container(s).` },
        };
  }

  #find(sandboxId: string): Result<ContainerResource, SandboxError> {
    if (this.#destroyed.has(sandboxId)) return failure("destroyed", "Sandbox was destroyed.");
    if (!CONTAINER_ID.test(sandboxId)) return failure("not_found", "Sandbox id is invalid.");
    const resource = this.#resources.get(sandboxId);
    return resource === undefined
      ? failure("not_found", "Sandbox was not created by this local manager.")
      : success(resource);
  }

  #register(id: string, projectId: string): void {
    const startupTtl = Math.max(this.#ttlMs, ADMIN_TIMEOUT_MS);
    const resource: ContainerResource = {
      id,
      projectId,
      state: "live",
      generation: 1,
      expiresAt: Date.now() + startupTtl,
      timer: setTimeout(() => this.#expire(id, 1), startupTtl),
      bridges: new Map(),
      children: new Set(),
    };
    resource.timer.unref();
    this.#resources.set(id, resource);
  }

  #resetTimer(resource: ContainerResource, ms: number): void {
    clearTimeout(resource.timer);
    resource.generation += 1;
    resource.expiresAt = Date.now() + ms;
    const generation = resource.generation;
    resource.timer = setTimeout(() => this.#expire(resource.id, generation), ms);
    resource.timer.unref();
  }

  #expire(id: string, generation: number): void {
    const resource = this.#resources.get(id);
    if (resource === undefined || resource.generation !== generation || resource.state !== "live")
      return;
    this.#remove(id).catch(() => undefined);
  }

  async #inspect(id: string): Promise<z.infer<typeof ContainerInspectSchema>[number] | undefined> {
    const inspected = await runProcess("docker", ["container", "inspect", id], {
      timeoutMs: ADMIN_TIMEOUT_MS,
      maxStdoutBytes: 1_000_000,
      maxStderrBytes: 65_536,
    });
    if (inspected.status !== "completed" || inspected.exitCode !== 0) return undefined;
    const parsed = ContainerInspectSchema.safeParse(parseJson(inspected.stdout));
    return parsed.success ? parsed.data[0] : undefined;
  }

  async #helper(
    resource: ContainerResource,
    operation: "exec-result" | "list" | "read" | "write",
    argument: string,
    input?: Buffer,
  ): Promise<Result<unknown, SandboxError>> {
    if (resource.state !== "live") return failure("destroyed", "Sandbox is being destroyed.");
    const outcome = await this.#containerProcess(
      resource,
      [
        "container",
        "exec",
        "-i",
        "--user",
        "user",
        "--workdir",
        "/home/user/app",
        resource.id,
        "node",
        "/usr/local/lib/nap-local/file-helper.mjs",
        operation,
        argument,
      ],
      {
        timeoutMs: ADMIN_TIMEOUT_MS,
        maxStdoutBytes: MAX_ADMIN_STDOUT_BYTES,
        maxStderrBytes: MAX_ADMIN_STDERR_BYTES,
        ...(input === undefined ? {} : { input }),
      },
    );
    if (outcome.status !== "completed" || outcome.exitCode !== 0) {
      return failure(
        "unavailable",
        `Local Docker file transport failed: ${processMessage(outcome)}`,
      );
    }
    const reply = HelperReplySchema.safeParse(parseJson(outcome.stdout));
    if (!reply.success)
      return failure("unavailable", "Local Docker file helper returned malformed output.");
    if (!reply.data.ok) return failure(reply.data.code, "Local Docker file operation failed.");
    return success(reply.data.value);
  }

  async #containerProcess(
    resource: ContainerResource,
    args: readonly string[],
    options: ProcessOptions,
  ): Promise<ProcessOutcome> {
    let child: ChildProcessWithoutNullStreams | undefined;
    try {
      return await runProcess("docker", args, {
        ...options,
        onSpawn: (spawned) => {
          child = spawned;
          resource.children.add(spawned);
        },
      });
    } finally {
      if (child !== undefined) resource.children.delete(child);
    }
  }

  #remove(id: string): Promise<boolean> {
    const resource = this.#resources.get(id);
    if (resource === undefined) return Promise.resolve(this.#destroyed.has(id));
    if (resource.removal !== undefined) return resource.removal;
    const removal = this.#removeResource(resource);
    resource.removal = removal;
    removal
      .finally(() => {
        if (resource.removal === removal) delete resource.removal;
      })
      .catch(() => undefined);
    return removal;
  }

  async #removeResource(resource: ContainerResource): Promise<boolean> {
    resource.state = "removing";
    clearTimeout(resource.timer);
    await Promise.all([...resource.bridges.values()].map((bridge) => closeBridge(bridge)));
    resource.bridges.clear();
    for (const child of resource.children) child.kill("SIGTERM");
    if (resource.children.size > 0) {
      await delay(250);
      for (const child of resource.children) child.kill("SIGKILL");
    }
    const removed = await runProcess("docker", ["container", "rm", "--force", resource.id], {
      timeoutMs: ADMIN_TIMEOUT_MS,
      maxStdoutBytes: 4_096,
      maxStderrBytes: 65_536,
    });
    const inspected = await runProcess("docker", ["container", "inspect", resource.id], {
      timeoutMs: ADMIN_TIMEOUT_MS,
      maxStdoutBytes: 4_096,
      maxStderrBytes: 65_536,
    });
    const absent =
      inspected.status === "completed" && inspected.exitCode !== 0 && noSuchContainer(inspected);
    if (
      absent &&
      ((removed.status === "completed" && removed.exitCode === 0) || noSuchContainer(removed))
    ) {
      this.#resources.delete(resource.id);
      this.#destroyed.add(resource.id);
      this.#evidence({
        event: "destroyed",
        containerId: resource.id,
        projectId: resource.projectId,
      });
      return true;
    }
    resource.state = "cleanup_failed";
    this.#evidence({
      event: "cleanup_failed",
      containerId: resource.id,
      projectId: resource.projectId,
    });
    return false;
  }

  #evidence(event: Record<string, number | string>): void {
    if (this.#evidenceFile === undefined) return;
    try {
      appendFileSync(
        this.#evidenceFile,
        `${JSON.stringify({ ...event, at: new Date().toISOString() })}\n`,
      );
    } catch {
      // Evidence cannot be allowed to interrupt exact resource cleanup.
    }
  }
}
