"""Generates the split from main's files by line range, plus the stated rewrites only.

python3 split.py <repo-root>. Reads the base copies beside this script (compose.base.ts,
local.base.ts, taken from main 65e4a0e2 with `git show`). Every piece of every output file is
either a line range of a base file, with a named rewrite, or a literal written here (imports,
file headers, the few lines of plumbing). verify.ts then checks the result token by token.
"""

import re
import sys
from pathlib import Path

HERE = Path(__file__).parent
ROOT = Path(sys.argv[1])


def lines(name):
    return (HERE / name).read_text().split("\n")


COMPOSE = lines("compose.base.ts")
LOCAL = lines("local.base.ts")


def take(src, a, b):
    """Lines a..b, 1-indexed, inclusive."""
    return src[a - 1 : b]


EXPORTED = {
    # What another file of the split imports, and nothing more (knip fails an unused export).
    "ADMIN_TIMEOUT_MS", "MAX_ADMIN_STDOUT_BYTES", "MAX_ADMIN_STDERR_BYTES", "ProcessOutcome",
    "ProcessOptions", "success", "failure", "processMessage", "runProcess", "parseJson",
    "noSuchContainer", "delay", "LABEL_IMAGE_DIGEST", "LabelsSchema", "ContainerResource",
}


def export(block):
    """Rewrite: a top-level `const`/`function`/`type` another file imports gains `export`."""
    out = []
    for l in block:
        m = re.match(r"^(const|function|type|async function) (\w+)", l)
        out.append(f"export {l}" if m and m.group(2) in EXPORTED else l)
    return out


def dedent(block, n=2):
    out = []
    for l in block:
        assert l == "" or l.startswith(" " * n), l
        out.append(l[n:])
    return out


def write(path, parts):
    text = "\n".join(parts)
    if not text.endswith("\n"):
        text += "\n"
    (ROOT / path).write_text(text)
    print(f"{path}: {text.count(chr(10))} lines")


def flat(*pieces):
    out = []
    for p in pieces:
        out.extend(p.split("\n") if isinstance(p, str) else p)
    return out


# ---------------------------------------------------------------- compose.ts

DEPS_HEADER = '''/**
 * What `composeNap` is given and what it gives back: its settings, its role, its dependencies and
 * the composed pieces. Apart from the wiring in `compose.ts` so the contract can be read on its own;
 * `compose.ts` re-exports every type here, so importers keep its path.
 */'''

DEPS_IMPORTS = '''import type { SingleAgentRuntime } from "@nap/runtime/single-agent-runtime";
import type { TurnWorker } from "@nap/runtime/turn-worker";
import type { Logger } from "@nap/shared/logging";
import type { CancelChannel } from "@nap/shared/ports/cancel-channel";
import type { CapacityReconciler } from "@nap/shared/ports/capacity-reconciler";
import type { ClaimChannel } from "@nap/shared/ports/claim-channel";
import type { DesktopInputTransport } from "@nap/shared/ports/desktop-input-transport";
import type { EventBus } from "@nap/shared/ports/event-bus";
import type { EventStore } from "@nap/shared/ports/event-store";
import type { GitHubStore } from "@nap/shared/ports/github-store";
import type { LLMProvider } from "@nap/shared/ports/llm-provider";
import type { ObjectStore } from "@nap/shared/ports/object-store";
import type { PageCapture } from "@nap/shared/ports/page-capture";
import type { ProjectSandboxStore } from "@nap/shared/ports/project-sandbox-store";
import type { ProjectStore } from "@nap/shared/ports/project-store";
import type { ProjectTitleStore } from "@nap/shared/ports/project-title-store";
import type { SandboxCapacity } from "@nap/shared/ports/sandbox-capacity";
import type { SandboxInventory } from "@nap/shared/ports/sandbox-inventory";
import type { SandboxManager } from "@nap/shared/ports/sandbox-manager";
import type { SandboxRecordings } from "@nap/shared/ports/sandbox-recordings";
import type { SessionListChannel } from "@nap/shared/ports/session-list-channel";
import type {
  SessionAutoSettler,
  SessionNavigationStore,
} from "@nap/shared/ports/session-navigation-store";
import type { SessionStartStore } from "@nap/shared/ports/session-start-store";
import type { SessionStore } from "@nap/shared/ports/session-store";
import type { SnapshotStore } from "@nap/shared/ports/snapshot-store";
import type { SteerQueue } from "@nap/shared/ports/steer-queue";
import type { SweepLock } from "@nap/shared/ports/sweep-lock";
import type { TurnQueue } from "@nap/shared/ports/turn-queue";
import type { TurnRateLimiter } from "@nap/shared/ports/turn-rate-limit";
import type { UserKeyStore } from "@nap/shared/ports/user-key-store";
import type { Hono } from "hono";
import type { VerifyKey } from "./account/routes.ts";
import type { EncryptionKey } from "./account/secret-box.ts";
import type { UpgradeWebSocket } from "./app.ts";
import type { Authenticate, AuthInstance } from "./auth/auth.ts";
import type { AuthVariables } from "./auth/require-user.ts";
import type { ComputerAccessDeps } from "./computer/access.ts";
import type { Env } from "./env.ts";
import type { GitHubApp } from "./github/app.ts";
import type { GitBroker } from "./github/git-broker.ts";
import type { HealthProbe } from "./health.ts";
import type { Metrics } from "./metrics.ts";
import type { CreatedProject } from "./projects/routes.ts";
import type { TurnRegistry } from "./turns/registry.ts";'''

write(
    "apps/api/src/compose-deps.ts",
    flat(DEPS_HEADER, "", DEPS_IMPORTS, "", take(COMPOSE, 93, 318), take(COMPOSE, 329, 365)),
)

COMPOSE_IMPORTS = '''import { NapAgentService } from "@nap/agent/agent-service";
import { NapReviewer } from "@nap/agent/reviewer";
import { NapContextEngine } from "@nap/context/context-engine";
import { NoopMemoryProvider } from "@nap/context/noop-memory-provider";
import { REVIEW_PROMPTS } from "@nap/context/review-prompt";
import { sweepOrphanedRequests } from "@nap/runtime/janitor";
import { ProjectComputer } from "@nap/runtime/project-computer";
import { sweepIdleProjects } from "@nap/runtime/reaper";
import { readRepositoryPreviewPort } from "@nap/runtime/repository-environment";
import { SingleAgentRuntime } from "@nap/runtime/single-agent-runtime";
import { startSweeping } from "@nap/runtime/sweep-schedule";
import { ThumbnailLane } from "@nap/runtime/thumbnail-lane";
import { startTurnWorker, type TurnWorker } from "@nap/runtime/turn-worker";
import { TEMPLATE_DEV_PORT } from "@nap/sandbox/template";
import { open } from "./account/secret-box.ts";
import { createApp } from "./app.ts";
import type { ComposedNap, NapDeps } from "./compose-deps.ts";
import { ServerGitBroker } from "./github/git-broker.ts";
import { GitHubIntegration } from "./github/integration.ts";
import { GitHubEventProcessor } from "./github/webhook.ts";
import { createMetrics } from "./metrics.ts";
import { composeModels } from "./models/model-catalog.ts";
import { SessionTitler } from "./projects/session-titler.ts";
import { resolveTitleAccess } from "./turns/model-access.ts";
import { TurnRegistry } from "./turns/registry.ts";
import { createSessionListHub } from "./ws/session-list-hub.ts";

// The contract lives in `compose-deps.ts`; importers keep this path.
export type { ComposedNap, NapConfig, NapDeps, NapRole } from "./compose-deps.ts";'''

write(
    "apps/api/src/compose.ts",
    flat(
        take(COMPOSE, 9, 32),  # the file's doc
        "",
        COMPOSE_IMPORTS,
        "",
        take(COMPOSE, 319, 328),  # NOT_STARTED, NOT_CLAIMING
        take(COMPOSE, 367, 994),  # composeNap, whole
    ),
)

# ---------------------------------------------------------------- computer-local-sandbox.ts

PROCESS_HEADER = '''/**
 * Running a host process for the local Docker sandbox, with byte caps and a deadline, and the
 * result helpers every part of it answers with. Apart from `computer-local-sandbox.ts` so the
 * manager can be read whole.
 */'''

PROCESS_IMPORTS = '''import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { SandboxError } from "@nap/shared/ports/sandbox-manager";
import type { Result } from "@nap/shared/result";'''

write(
    "apps/api/scripts/computer-local-process.ts",
    flat(
        PROCESS_HEADER,
        "",
        PROCESS_IMPORTS,
        "",
        export(take(LOCAL, 37, 37)),  # ADMIN_TIMEOUT_MS
        export(take(LOCAL, 39, 39)),  # PROCESS_DRAIN_MS
        export(take(LOCAL, 42, 43)),  # MAX_ADMIN_STDOUT_BYTES, MAX_ADMIN_STDERR_BYTES
        "",
        export(take(LOCAL, 58, 80)),  # ProcessFailureReason, ProcessOutcome, ProcessOptions
        export(take(LOCAL, 127, 130)),  # success
        export(take(LOCAL, 136, 139)),  # failure
        export(take(LOCAL, 144, 276)),  # processMessage, runProcess, parseJson
        export(take(LOCAL, 335, 342)),  # noSuchContainer, delay
    ),
)

IMAGE_HEADER = '''/**
 * Opening the local Docker sandbox: checking the repository and Docker, building or reusing the
 * image from this checkout, verifying it, and answering with the settings a manager is made from.
 * Apart from `computer-local-sandbox.ts` so the manager can be read whole;
 * `LocalDockerSandboxManager.open` makes the manager from what this answers.
 */'''

IMAGE_IMPORTS = '''import { createHash, randomUUID } from "node:crypto";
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
} from "./computer-local-process.ts";'''

IMAGE_TYPES = '''/** What `LocalDockerSandboxManager.open` is given. */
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
'''

OPEN_HEAD = '''export async function openLocalDocker(
  options: OpenOptions,
): Promise<Result<ManagerOptions, { message: string }>> {'''


def open_body():
    """`static open`'s body, lines 380-545, dedented one level. Rewrites: its result holds
    `ManagerOptions` where it held `LocalDockerSandboxManager`, and the success value is the
    constructor's argument rather than the constructed manager."""
    body = dedent(take(LOCAL, 380, 545))
    out = []
    for l in body:
        l2 = l.replace(
            "Result<LocalDockerSandboxManager, { message: string }>",
            "Result<ManagerOptions, { message: string }>",
        )
        out.append(l2)
    # `value: new LocalDockerSandboxManager({ ... })` becomes `value: { ... }`: the lines of the
    # call (base 520-527) lose its opening and closing.
    i = out.index("              value: new LocalDockerSandboxManager({")
    assert out[i + 7] == "              }),", out[i + 7]
    out[i] = "              value: {"
    out[i + 7] = "              },"
    return out


write(
    "apps/api/scripts/computer-local-open.ts",
    flat(
        IMAGE_HEADER,
        "",
        IMAGE_IMPORTS,
        "",
        export(take(LOCAL, 34, 36)),  # DEFAULT_MEMORY_MB, DEFAULT_TTL_MS, BUILD_TIMEOUT_MS
        export(take(LOCAL, 55, 57)),  # LABEL_IMAGE_DIGEST, RUNTIME_DIRECTORY
        export(take(LOCAL, 101, 105)),  # PackageSchema, LabelsSchema, ImageInspectSchema
        "",
        export(take(LOCAL, 140, 143)),  # startupFailure
        export(take(LOCAL, 277, 326)),  # hashDirectory, copyTemplate
        IMAGE_TYPES,
        OPEN_HEAD,
        open_body(),
        "}",
    ),
)

BRIDGE_HEADER = '''/**
 * The loopback bridge from a host port to a port inside a local Docker container: one listening
 * server per bridged port, and one `docker exec` forwarder per connection. Apart from
 * `computer-local-sandbox.ts` so the manager can be read whole; the manager owns the resources and
 * calls these with them.
 */'''

BRIDGE_IMPORTS = '''import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createServer, type Server, type Socket } from "node:net";
import type { SandboxError } from "@nap/shared/ports/sandbox-manager";
import type { Result } from "@nap/shared/result";
import { failure, success } from "./computer-local-process.ts";'''


def bridge_methods():
    """Methods `#openBridge`, `#connectBridge`, `#closeBridge` (lines 1033-1140), dedented to module
    functions. Rewrites: each `#name(` heading becomes `export function name(`, and the calls
    between them lose `this.#`."""
    out = []
    for l in dedent(take(LOCAL, 1033, 1141)):
        l = re.sub(r"^async #(\w+)\(", r"export async function \1(", l)
        # connectBridge has no caller outside this file, so it is not exported.
        l = re.sub(r"^#connectBridge\(", r"function connectBridge(", l)
        l = re.sub(r"^#(\w+)\(", r"export function \1(", l)
        l = l.replace("this.#connectBridge(", "connectBridge(").replace(
            "this.#closeBridge(", "closeBridge("
        )
        out.append(l)
    return out


write(
    "apps/api/scripts/computer-local-bridge.ts",
    flat(
        BRIDGE_HEADER,
        "",
        BRIDGE_IMPORTS,
        "",
        export(take(LOCAL, 48, 48)),  # MAX_BRIDGE_CONNECTIONS
        "",
        export(take(LOCAL, 81, 100)),  # Bridge, ContainerResource
        bridge_methods()[:-1],
    ),
)

SANDBOX_HEADER = '''/**
 * `LocalDockerSandboxManager`: the `SandboxManager` port on local Docker containers, behind
 * `bun run computer:local`. Running host processes is `computer-local-process.ts`, opening the
 * image `computer-local-open.ts`, and the loopback bridge `computer-local-bridge.ts`.
 */'''

SANDBOX_IMPORTS = '''import type { ChildProcessWithoutNullStreams } from "node:child_process";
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
} from "./computer-local-process.ts";'''

CTOR_AND_OPEN = '''  private constructor(options: ManagerOptions) {'''

OPEN = '''  static async open(
    options: OpenOptions,
  ): Promise<Result<LocalDockerSandboxManager, { message: string }>> {
    const opened = await openLocalDocker(options);
    return opened.ok ? { ok: true, value: new LocalDockerSandboxManager(opened.value) } : opened;
  }'''


def class_rest():
    """Lines 548-1032 and 1142-1211. Rewrites: `this.#openBridge(` / `this.#closeBridge(` call the
    module functions."""
    out = []
    for l in take(LOCAL, 547, 1032) + take(LOCAL, 1142, 1211):
        out.append(
            l.replace("this.#openBridge(", "openBridge(").replace("this.#closeBridge(", "closeBridge(")
        )
    return out


write(
    "apps/api/scripts/computer-local-sandbox.ts",
    flat(
        SANDBOX_HEADER,
        "",
        SANDBOX_IMPORTS,
        "",
        take(LOCAL, 38, 38),  # EXEC_TIMEOUT_MS
        take(LOCAL, 40, 41),  # MAX_EXEC_*
        take(LOCAL, 44, 47),  # MAX_COMMAND_BYTES, PREVIEW_*
        take(LOCAL, 49, 54),  # LOCAL_PORTS .. LABEL_SANDBOX
        "",
        take(LOCAL, 106, 126),  # ContainerInspectSchema .. ExecStatusSchema
        take(LOCAL, 131, 135),  # validTtl
        take(LOCAL, 327, 334),  # allowedSandboxPath
        take(LOCAL, 344, 356),  # class head and fields
        CTOR_AND_OPEN,
        take(LOCAL, 365, 372),  # constructor body
        OPEN,
        class_rest(),
    ),
)
