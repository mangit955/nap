"""Writes the slimmed single-agent-runtime.ts: the original's header, constants, options and
entry points, verbatim apart from the lines listed in the PR."""
import re
import subprocess

SRC = "packages/runtime/src/single-agent-runtime.ts"
old = subprocess.run(["git", "show", "HEAD:" + SRC], capture_output=True, text=True, check=True).stdout.split("\n")


def L(a, b):
    return old[a - 1 : b]


doc_text = "\n".join(L(4, 39))
for a, b in [
    (" * verified at all. See `#arbitrate` below, and `docs/adr/0006`.",
     " * verified at all. See `arbitrate` in `job-loop.ts`, and `docs/adr/0006`."),
    (" * **A repair is a Turn**, and that is why this file grew a loop and nothing else. A red",
     " * **A repair is a Turn**, and that is why the runtime grew a loop and nothing else. A red"),
    (" * checkpoint, which is a state the user can usually close with one sentence.\n */",
     """ * checkpoint, which is a state the user can usually close with one sentence.
 *
 * **Where each part lives.** This file holds the entry points and the options. A message's turn
 * is `message-turn.ts`, an app test `app-test-turn.ts`, a resume `resume-session.ts`; all three
 * run a turn through `turn-attempt.ts` and a job through `job-loop.ts`, and touch the project
 * through `project-steps.ts`. `runtime-core.ts` has the state they share.
 */"""),
]:
    assert a in doc_text, a
    doc_text = doc_text.replace(a, b)
assert "`#" not in doc_text

imports = '''import { TEMPLATE_DEV_PORT } from "@nap/sandbox/template";
import { getLogger, withLogContext } from "@nap/shared/logging";
import type { AgentService } from "@nap/shared/ports/agent-service";
import type { ContextEngine } from "@nap/shared/ports/context-engine";
import type { EventBus } from "@nap/shared/ports/event-bus";
import type { EventStore } from "@nap/shared/ports/event-store";
import type { MemoryProvider } from "@nap/shared/ports/memory-provider";
import type { ObjectStore } from "@nap/shared/ports/object-store";
import type { RepositoryWorkspace } from "@nap/shared/ports/repository-workspace";
import type { Reviewer } from "@nap/shared/ports/reviewer";
import type {
  ContinueOptions,
  ResumeOutcome,
  Runtime,
  TurnOutcome,
  TurnRequest,
} from "@nap/shared/ports/runtime";
import type { SandboxCapacity } from "@nap/shared/ports/sandbox-capacity";
import type { SandboxManager } from "@nap/shared/ports/sandbox-manager";
import type { SandboxRecordings } from "@nap/shared/ports/sandbox-recordings";
import type { SessionStore } from "@nap/shared/ports/session-store";
import type { SnapshotStore } from "@nap/shared/ports/snapshot-store";
import { restoreDepsOf } from "./acquire-sandbox.ts";
import { runAppTest } from "./app-test-turn.ts";
import { runTurnLogged } from "./message-turn.ts";
import type { ProjectComputer } from "./project-computer.ts";
import { resumeLogged } from "./resume-session.ts";
import type { RuntimeCore } from "./runtime-core.ts";
import { SessionQueue } from "./session-queue.ts";
import type { ThumbnailLane } from "./thumbnail-lane.ts";'''

consts = "\n".join(L(217, 246)).replace("`#startPreviewAnnouncement`", "`startPreviewAnnouncement`")
options = "\n".join(L(281, 362))
cls = '''export class SingleAgentRuntime implements Runtime {
  readonly #core: RuntimeCore;
  /** One turn at a time per session; see `session-queue.ts`. */
  readonly #queue = new SessionQueue();

  constructor(options: SingleAgentRuntimeOptions) {
    this.#core = {
      options,
      restore: restoreDepsOf(options),
      now: options.now ?? (() => new Date().toISOString()),
      newTurnId: options.newTurnId ?? (() => crypto.randomUUID()),
      previewPort: options.previewPort ?? TEMPLATE_DEV_PORT,
      previewTimeoutMs: options.previewTimeoutMs ?? PREVIEW_TIMEOUT_MS,
      previewRecheckMs: options.previewRecheckMs ?? PREVIEW_RECHECK_MS,
      sandboxTtlMs: options.sandboxTtlMs ?? DEFAULT_SANDBOX_TTL_MS,
    };
  }

'''
body = "\n".join(L(387, 431))
for a, b in [
    ('request.kind === "test" ? this.#runAppTest(request) : this.#runTurnLogged(request, turnId),',
     'request.kind === "test"\n        ? runAppTest(this.#core, request)\n        : runTurnLogged(this.#core, request, turnId),'),
    ("this.#resumeLogged(sessionId, turnId, options),", "resumeLogged(this.#core, sessionId, turnId, options),"),
]:
    assert a in body, a
    body = body.replace(a, b)
left = set(re.findall(r"this\.#(\w+)", body))
assert left <= {"queue", "runTurn", "resume", "core"}, left

open(SRC, "w").write(doc_text + "\n\n" + imports + "\n\n" + consts + "\n\n" + options + "\n\n" + cls + body + "\n}\n")
