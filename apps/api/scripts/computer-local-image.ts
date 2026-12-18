/**
 * Opening the local Docker sandbox: checking the repository and Docker, building or reusing the
 * image from this checkout, and verifying it before a manager exists. Apart from
 * `computer-local-sandbox.ts` so the manager can be read whole; the manager's private constructor
 * is reached through `construct`, which `LocalDockerSandboxManager.open` passes in.
 */

import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { desktopBuild } from "@nap/sandbox/desktop-template";
import type { Result } from "@nap/shared/result";
import { z } from "zod";
import {
  ADMIN_TIMEOUT_MS,
  MAX_ADMIN_STDERR_BYTES,
  MAX_ADMIN_STDOUT_BYTES,
  type ProcessOutcome,
  parseJson,
  processMessage,
  runProcess,
} from "./computer-local-process.ts";

const DEFAULT_MEMORY_MB = 2_048;
const DEFAULT_TTL_MS = 15 * 60_000;
const BUILD_TIMEOUT_MS = 20 * 60_000;
export const LABEL_IMAGE_DIGEST = "dev.nap.local.image-digest";
const RUNTIME_DIRECTORY = fileURLToPath(new URL("./computer-local-runtime", import.meta.url));

const PackageSchema = z.object({ packageManager: z.literal("bun@1.3.13") });
export const LabelsSchema = z.record(z.string(), z.string()).nullish();
const ImageInspectSchema = z
  .array(z.object({ Id: z.string().min(1), Config: z.object({ Labels: LabelsSchema }) }))
  .length(1);

function startupFailure(message: string): Result<never, { message: string }> {
  return { ok: false, error: { message } };
}

function hashDirectory(directory: string): string {
  const hash = createHash("sha256");
  const walk = (path: string) => {
    for (const entry of readdirSync(path, { withFileTypes: true }).sort((left, right) =>
      left.name.localeCompare(right.name),
    )) {
      const full = join(path, entry.name);
      if (entry.isSymbolicLink()) throw new Error("Local image context contains a symbolic link.");
      if (entry.isDirectory()) walk(full);
      else {
        hash.update(relative(directory, full).split(sep).join("/"));
        hash.update("\0");
        hash.update(readFileSync(full));
        hash.update("\0");
      }
    }
  };
  walk(directory);
  return hash.digest("hex");
}

function copyTemplate(repositoryRoot: string, context: string): void {
  cpSync(join(repositoryRoot, "packages/sandbox/template"), join(context, "app"), {
    recursive: true,
    filter: (source) => {
      const name = basename(source);
      return (
        ![".git", ".DS_Store", "dist", "node_modules"].includes(name) &&
        (!name.startsWith(".env") || name === ".env.example")
      );
    },
  });
  for (const name of [
    "Dockerfile",
    "exec.mjs",
    "file-helper.mjs",
    "supervisor.mjs",
    "tcp-forward.mjs",
  ]) {
    cpSync(join(RUNTIME_DIRECTORY, name), join(context, name));
  }
  cpSync(
    join(repositoryRoot, "packages/sandbox/desktop/start-desktop.sh"),
    join(context, "start-desktop.sh"),
  );
  chmodSync(join(context, "start-desktop.sh"), 0o755);
  // The desktop adapter runs no driver whose image lacks this checkout's build.
  writeFileSync(join(context, "build"), `${desktopBuild({ root: repositoryRoot })}\n`);
}

/** What `LocalDockerSandboxManager.open` is given. */
export type OpenOptions = {
  repositoryRoot: string;
  memoryMB?: number;
  ttlMs?: number;
  evidenceDirectory?: string;
  signal?: AbortSignal;
};

/** What the manager's constructor is given once its image is verified. */
export type ManagerOptions = {
  runId: string;
  image: string;
  imageDigest: string;
  memoryMB: number;
  ttlMs: number;
  evidenceFile?: string;
};

export async function openLocalDocker<Manager>(
  options: OpenOptions,
  construct: (options: ManagerOptions) => Manager,
): Promise<Result<Manager, { message: string }>> {
  if (options.signal?.aborted) return startupFailure("Local Docker startup was cancelled.");

  const repositoryRoot = resolve(options.repositoryRoot);
  const memoryMB = options.memoryMB ?? DEFAULT_MEMORY_MB;
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  if (!Number.isInteger(memoryMB) || memoryMB < 512 || memoryMB > 32_768)
    return startupFailure("Local Docker memory must be an integer from 512 to 32768 MB.");
  if (!Number.isInteger(ttlMs) || ttlMs < 1 || ttlMs > 86_400_000)
    return startupFailure("Local Docker TTL must be an integer from 1 to 86400000 ms.");
  try {
    const manifest = PackageSchema.safeParse(
      parseJson(readFileSync(join(repositoryRoot, "package.json"), "utf8")),
    );
    if (!manifest.success)
      return startupFailure("The repository must use packageManager bun@1.3.13.");
    lstatSync(join(repositoryRoot, "packages/sandbox/template"));
    lstatSync(join(repositoryRoot, "packages/sandbox/scripts/desktop-driver.ts"));
    lstatSync(join(repositoryRoot, "packages/sandbox/desktop/start-desktop.sh"));
  } catch {
    return startupFailure("The local Docker repository root is invalid.");
  }

  const docker = await runProcess("docker", ["version", "--format", "{{.Server.Version}}"], {
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    timeoutMs: ADMIN_TIMEOUT_MS,
    maxStdoutBytes: 1_024,
    maxStderrBytes: 16_384,
  });
  if (docker.status === "failed" && docker.reason === "cancelled")
    return startupFailure("Local Docker startup was cancelled.");
  if (docker.status !== "completed" || docker.exitCode !== 0)
    return startupFailure(`Local Docker is unavailable: ${processMessage(docker)}`);

  const context = mkdtempSync(join(tmpdir(), "nap-local-image-"));
  let result: Result<Manager, { message: string }> | undefined;
  let cleanupFailed = false;
  try {
    copyTemplate(repositoryRoot, context);
    const bundle = await runProcess(
      "bun",
      [
        "build",
        join(repositoryRoot, "packages/sandbox/scripts/desktop-driver.ts"),
        "--target=node",
        "--format=esm",
        `--outfile=${join(context, "driver.mjs")}`,
      ],
      {
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        timeoutMs: ADMIN_TIMEOUT_MS,
        maxStdoutBytes: 1_000_000,
        maxStderrBytes: 1_000_000,
      },
    );
    if (bundle.status === "failed" && bundle.reason === "cancelled") {
      result = startupFailure("Local Docker startup was cancelled.");
    } else if (bundle.status !== "completed" || bundle.exitCode !== 0) {
      result = startupFailure(`Desktop driver bundling failed: ${processMessage(bundle)}`);
    } else if (options.signal?.aborted) {
      result = startupFailure("Local Docker startup was cancelled.");
    } else {
      const imageDigest = hashDirectory(context);
      const image = `nap-local-sandbox:${imageDigest.slice(0, 24)}`;
      const inspect = await runProcess("docker", ["image", "inspect", image], {
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        timeoutMs: ADMIN_TIMEOUT_MS,
      });
      const inspected =
        inspect.status === "completed" && inspect.exitCode === 0
          ? ImageInspectSchema.safeParse(parseJson(inspect.stdout))
          : undefined;
      const cached =
        inspected?.success === true &&
        inspected.data[0]?.Config.Labels?.[LABEL_IMAGE_DIGEST] === imageDigest;
      let built: ProcessOutcome | undefined;
      if (!cached && !options.signal?.aborted) {
        built = await runProcess(
          "docker",
          [
            "build",
            "--platform",
            "linux/amd64",
            "--label",
            `${LABEL_IMAGE_DIGEST}=${imageDigest}`,
            "--tag",
            image,
            context,
          ],
          {
            ...(options.signal === undefined ? {} : { signal: options.signal }),
            timeoutMs: BUILD_TIMEOUT_MS,
            maxStdoutBytes: MAX_ADMIN_STDOUT_BYTES,
            maxStderrBytes: MAX_ADMIN_STDERR_BYTES,
          },
        );
      }
      if (options.signal?.aborted || (built?.status === "failed" && built.reason === "cancelled")) {
        result = startupFailure("Local Docker startup was cancelled.");
      } else if (built !== undefined && (built.status !== "completed" || built.exitCode !== 0)) {
        result = startupFailure(`Local Docker image build failed: ${processMessage(built)}`);
      } else {
        const verified = await runProcess("docker", ["image", "inspect", image], {
          ...(options.signal === undefined ? {} : { signal: options.signal }),
          timeoutMs: ADMIN_TIMEOUT_MS,
        });
        const imageRecord =
          verified.status === "completed" && verified.exitCode === 0
            ? ImageInspectSchema.safeParse(parseJson(verified.stdout))
            : undefined;
        if (
          options.signal?.aborted ||
          (verified.status === "failed" && verified.reason === "cancelled")
        ) {
          result = startupFailure("Local Docker startup was cancelled.");
        } else if (
          imageRecord?.success !== true ||
          imageRecord.data[0]?.Config.Labels?.[LABEL_IMAGE_DIGEST] !== imageDigest
        ) {
          result = startupFailure("Local Docker image verification failed.");
        } else {
          const runId = randomUUID();
          let evidenceFile: string | undefined;
          if (options.evidenceDirectory !== undefined) {
            const evidenceDirectory = resolve(options.evidenceDirectory);
            mkdirSync(evidenceDirectory, { recursive: true });
            evidenceFile = join(evidenceDirectory, `manager-${runId}.ndjson`);
            writeFileSync(
              evidenceFile,
              `${JSON.stringify({ event: "opened", image, imageDigest, memoryMB, runId, ttlMs })}\n`,
              { flag: "wx", mode: 0o600 },
            );
          }
          if (options.signal?.aborted) {
            result = startupFailure("Local Docker startup was cancelled.");
          } else {
            result = {
              ok: true,
              value: construct({
                runId,
                image,
                imageDigest,
                memoryMB,
                ttlMs,
                ...(evidenceFile === undefined ? {} : { evidenceFile }),
              }),
            };
          }
        }
      }
    }
  } catch (cause) {
    result = startupFailure(
      `Local Docker startup failed: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  } finally {
    try {
      rmSync(context, { recursive: true, force: true });
    } catch {
      cleanupFailed = true;
    }
  }
  if (cleanupFailed) return startupFailure("Local Docker startup context cleanup failed.");
  return result ?? startupFailure("Local Docker startup failed.");
}
