/**
 * "Test the app": one turn that drives the running app on the project's desktop and records it,
 * against the job it is testing. Part of `SingleAgentRuntime`; see `docs/computer-use.md`.
 */
import { currentSha } from "@nap/sandbox/git";
import { TEMPLATE_WORKDIR } from "@nap/sandbox/template";
import { appTestTarget } from "@nap/shared/app-testing";
import { modelSupportsImages } from "@nap/shared/model-capabilities";
import type { TurnOutcome, TurnRequest } from "@nap/shared/ports/runtime";
import { shellQuote } from "@nap/shared/shell";
import { withAppTestRecording } from "./app-test-recording.ts";
import { AppTestRun } from "./app-test-run.ts";
import { acquire, startPreviewAnnouncement } from "./project-steps.ts";
import { openScope, type RuntimeCore } from "./runtime-core.ts";
import { testPrompt } from "./test-prompt.ts";
import { runAttempt } from "./turn-attempt.ts";

export async function runAppTest(
  core: RuntimeCore,
  request: Extract<TurnRequest, { kind: "test" }>,
): Promise<TurnOutcome> {
  const { turnId, sessionId } = request;
  const scope = await openScope(core, sessionId, turnId);
  if (!scope) return { ok: false, turnId, reason: "internal", message: "No such session." };
  const { emit, sink } = scope;
  let run: AppTestRun | undefined;
  try {
    if (!core.options.computer || !modelSupportsImages(request.model))
      throw new Error("App tests need an available computer and an image-capable model.");
    request.signal?.throwIfAborted();
    const history = await scope.history.read();
    const target = appTestTarget(history);
    if (!target || target.jobId !== request.jobId)
      throw new Error("The approved job is no longer the latest completed checkpoint.");
    const acquired = await acquire(core, scope.session, request.signal);
    if (!acquired.ok) throw new Error(acquired.error.message);
    const sandboxId = acquired.value.id;
    const head = await currentSha(core.options.sandbox, sandboxId);
    if (!head.ok || head.value !== target.commitSha)
      throw new Error(
        "The app changed after this job completed. Complete a new job before testing it.",
      );
    const clean = await core.options.sandbox.exec(
      sandboxId,
      `cd ${shellQuote(TEMPLATE_WORKDIR)} && git status --porcelain`,
    );
    if (!clean.ok || clean.value.exitCode !== 0 || clean.value.stdout.trim())
      throw new Error(
        "The app has uncommitted source changes. Complete a new job before testing it.",
      );
    const diff = await core.options.sandbox.exec(
      sandboxId,
      `cd ${shellQuote(TEMPLATE_WORKDIR)} && git diff --no-ext-diff --no-textconv ${shellQuote(target.baseRevision)} ${shellQuote(target.commitSha)} --`,
    );
    if (!diff.ok || diff.value.exitCode !== 0)
      throw new Error("Could not read this job's source diff.");
    request.signal?.throwIfAborted();
    const prompt = testPrompt({ goal: target.goal, diff: diff.value.stdout });
    const ledger = new AppTestRun({
      now: () => Date.parse(core.now()),
      emit: (entry) => emit("test.annotation", entry),
    });
    run = ledger;
    const previewPort =
      acquired.value.repository === undefined
        ? core.previewPort
        : acquired.value.repository.previewPort;
    if (previewPort === null) throw new Error("App tests need a running project preview.");
    // The generated diff prompt stays ephemeral; the durable goal and source commit reserve
    // the recording identity before any capture or upload can occur.
    const coordinator = core.options.computer.coordinator;
    const outcome = await withAppTestRecording(
      {
        projectId: scope.session.projectId,
        sessionId,
        turnId,
        sandboxId,
        devServerUrl: `http://localhost:${previewPort}`,
        started: {
          jobId: target.jobId,
          commitSha: target.commitSha,
          objective: target.goal,
        },
        // The start script itself, not this process's memory of it: the recording begins as
        // soon as the desktop is said to be up, and nothing later can bring back a lost one.
        desktop: {
          start: (request) => coordinator.restart(request),
          screenshot: (id, signal) => coordinator.desktop.screenshot(id, signal),
        },
        recordings: core.options.computer.recordings,
        objects: core.options.computer.objects,
        ...(request.signal ? { signal: request.signal } : {}),
        emit,
        beforeCapture: async () => {
          await sink.drain();
          for (const notice of acquired.value.notices) emit("system.notice", notice);
          // Waited for here, unlike on every other path: the recording is of the running app,
          // and it starts the moment this returns.
          startPreviewAnnouncement(core, scope, {
            acquired: acquired.value,
            history,
            port: previewPort,
            signal: request.signal,
            recording: true,
          });
          await sink.settle();
        },
      },
      async (clock) => {
        return runAttempt(core, {
          settings: {
            ...request,
            ...(acquired.value.repository ? { workspace: "repository" as const } : {}),
          },
          scope,
          sandboxId,
          prompt,
          promptSource: "test",
          commitSubject: "",
          history,
          appTest: { run: ledger, ...(clock ? { clock } : {}) },
          previewPort,
        });
      },
    );
    emit("test.completed", {
      jobId: target.jobId,
      status: outcome.ok ? "completed" : "interrupted",
      counts: run.counts(),
    });
    await sink.drain();
    return outcome;
  } catch (error) {
    const reason = request.signal?.aborted ? "cancelled" : "internal";
    const message =
      reason === "cancelled"
        ? "The app test was cancelled."
        : error instanceof Error
          ? error.message
          : "The app test could not start.";
    // Drained first for the reason the turn path's catch is: a held ending is not yet `terminal`.
    await sink.drain().catch(() => {});
    if (!sink.terminal) emit("turn.failed", { reason, message });
    if (run)
      emit("test.completed", {
        jobId: request.jobId,
        status: "interrupted",
        counts: run.counts(),
      });
    await sink.drain();
    return { ok: false, turnId, reason, message };
  } finally {
    await sink.settle().catch(() => {});
  }
}
