import type { HumanComputerAction } from "@nap/shared/computer-access";
import { getLogger } from "@nap/shared/logging";
import {
  type DesktopInputTransport,
  ScopeDrainProofSchema,
} from "@nap/shared/ports/desktop-input-transport";
import type { EventBus } from "@nap/shared/ports/event-bus";
import type { EventStore } from "@nap/shared/ports/event-store";
import {
  ABANDON_AFTER_MS,
  type ComputerAbandonError,
  type ComputerAdmissionError,
  type ComputerGrantBinding,
  type ComputerReservationRequest,
  type ComputerScopeIdentity,
  type ProjectComputerAccess,
  type QueueLeaseIdentity,
} from "@nap/shared/ports/project-computer-access";
import {
  type DesktopError,
  type DesktopStart,
  desktopRunBudgetMs,
  isDesktopInput,
  type SandboxDesktop,
} from "@nap/shared/ports/sandbox-desktop";
import type { Result } from "@nap/shared/result";
import { EventSink } from "./event-sink.ts";

const pending: DesktopError = {
  code: "completion_unknown",
  message: "Computer input recovery is pending. No action was replayed.",
};
const outdated: DesktopError = {
  code: "unavailable",
  message: "This computer predates safe input. Put the project away and resume it to update it.",
};
const unanswered: DesktopError = {
  code: "unavailable",
  message: "Computer input is unavailable right now. No action was sent.",
};
/**
 * Written into every session of a project whose owner abandoned its computer. Without it the log
 * would still show a finished turn's commit that the restored workspace no longer has, and the
 * next turn's context would be built from a history the files disagree with.
 */
export const ABANDONED_COMPUTER_NOTICE =
  "This project's computer was abandoned because it never confirmed that an action finished. " +
  "The next turn starts a fresh computer from the last snapshot. Anything changed after that " +
  "snapshot is not in it, including the work of a turn that finished without one.";
// A reservation this old without a lease behind it is a stall, not input still in flight.
const STUCK_AFTER_MS = 60_000;
/**
 * Why input was refused before anything was reserved or sent. `outdated` is a machine whose
 * driver predates scoped input: unlike the store's refusals it never clears by waiting, and its
 * owner can fix it only by closing and reopening the project.
 */
export type ComputerInputRefusal = { code: ComputerAdmissionError["code"] | "outdated" };
/** Where an abandoned computer is recorded, so every session's history says what happened. */
export type AbandonAnnouncement = {
  events: EventStore;
  bus: EventBus;
  sessionIds(request: { projectId: string; userId: string }): Promise<string[]>;
  now?: () => string;
};
type Started = Awaited<ReturnType<SandboxDesktop["start"]>>;
const cancelled: DesktopError = { code: "cancelled", message: "Desktop operation cancelled." };

/** Waits for a start that others may share; giving up stops this caller's wait, not the start. */
async function waitFor(start: Promise<Started>, signal?: AbortSignal): Promise<Started> {
  if (!signal) return start;
  if (signal.aborted) return { ok: false, error: cancelled };
  let stop = () => {};
  const stopped = new Promise<Started>((resolve) => {
    stop = () => resolve({ ok: false, error: cancelled });
    signal.addEventListener("abort", stop, { once: true });
  });
  try {
    return await Promise.race([start, stopped]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

async function bounded<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  ms: number,
  signal?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let abort = () => {};
  const stopped = new Promise<never>((_resolve, reject) => {
    abort = () => reject(new Error("Computer transport budget ended."));
    combined.addEventListener("abort", abort, { once: true });
    timeout = setTimeout(() => controller.abort(), ms);
  });
  try {
    combined.throwIfAborted();
    return await Promise.race([operation(combined), stopped]);
  } finally {
    clearTimeout(timeout);
    combined.removeEventListener("abort", abort);
  }
}
export type ComputerAttempt = {
  desktop: SandboxDesktop;
  close(): Promise<Result<void, { code: "recovery_pending" }>>;
  stopped(): boolean;
};

/** A committed row is the admission fence; local deadlines only bound this caller's work. */
export class ProjectComputer {
  readonly desktop: Omit<SandboxDesktop, "act" | "run">;
  readonly #access: ProjectComputerAccess;
  readonly #transport: DesktopInputTransport;
  readonly #now: () => number;
  readonly #announce: AbandonAnnouncement | undefined;
  // A machine's driver is fixed for its life, so a yes never needs asking twice.
  readonly #scoped = new Set<string>();
  /**
   * Each machine's desktop as this process last started it, by page. A start runs the start script
   * over a third-of-a-second round trip, and every computer call used to pay for one; a desktop
   * that has since died says so on the next stretch (`not_started`), which forgets it here.
   * Concurrent starts of one desktop share one, so a start begun ahead of the agent's first look
   * is the one that look waits for.
   */
  readonly #starts = new Map<
    string,
    { devServerUrl: string; started: Promise<Started>; done: boolean }
  >();
  constructor(options: {
    access: ProjectComputerAccess;
    transport: DesktopInputTransport;
    now?: () => number;
    announce?: AbandonAnnouncement;
  }) {
    this.#access = options.access;
    this.#now = options.now ?? Date.now;
    this.#announce = options.announce;
    this.#transport = options.transport;
    this.desktop = {
      start: (request) => this.#start(request),
      isStarted: ({ sandboxId, devServerUrl }) => {
        const known = this.#starts.get(sandboxId);
        return known?.devServerUrl === devServerUrl && known.done;
      },
      screenshot: (id, signal) => options.transport.screenshot(id, signal),
      streamCredentials: (id) => options.transport.streamCredentials(id),
    };
  }

  #start(request: DesktopStart): Promise<Started> {
    let known = this.#starts.get(request.sandboxId);
    if (known?.devServerUrl !== request.devServerUrl) {
      const entry = {
        devServerUrl: request.devServerUrl,
        // No caller's signal: the start is shared, and the script bounds itself.
        started: this.#transport
          .start({ sandboxId: request.sandboxId, devServerUrl: request.devServerUrl })
          .catch(
            (): Started => ({
              ok: false,
              error: { code: "unavailable", message: "Nap's computer is unavailable." },
            }),
          ),
        done: false,
      };
      void entry.started.then((result) => {
        if (result.ok) entry.done = true;
        else if (this.#starts.get(request.sandboxId) === entry)
          this.#starts.delete(request.sandboxId);
      });
      if (this.#starts.size >= 1000) this.#starts.clear();
      this.#starts.set(request.sandboxId, entry);
      known = entry;
    }
    return waitFor(known.started, request.signal);
  }

  /**
   * Runs the start script whatever this process remembers, for a caller that cannot learn later
   * that the desktop is down: a recording that begins on a dead display is lost for good.
   */
  restart(request: DesktopStart): Promise<Started> {
    if (this.#starts.get(request.sandboxId)?.done) this.#starts.delete(request.sandboxId);
    return this.#start(request);
  }

  /** The desktop said it is not up: the next start runs the script again. */
  #forget(sandboxId: string): void {
    if (this.#starts.get(sandboxId)?.done) this.#starts.delete(sandboxId);
  }

  forTurn(request: {
    projectId: string;
    sandboxId: string;
    lease?: QueueLeaseIdentity | undefined;
  }): ComputerAttempt {
    return this.#attempt(
      request,
      request.lease ? { kind: "turn", lease: request.lease } : undefined,
    );
  }

  #attempt(
    identity: { projectId: string; sandboxId: string },
    actor: ComputerReservationRequest["actor"] | undefined,
  ): ComputerAttempt & { admissionError(): ComputerInputRefusal | undefined } {
    const scope: ComputerScopeIdentity = {
      projectId: identity.projectId,
      sandboxId: identity.sandboxId,
      scopeId: crypto.randomUUID(),
    };
    let reserved = false;
    let stopped = false;
    let closed = false;
    let admission: ComputerInputRefusal | undefined;
    let closeResult: Promise<Result<void, { code: "recovery_pending" }>> | undefined;
    /** Reserves the scope before its first input; an error means nothing may be sent. */
    const admit = async (sandboxId: string, signal?: AbortSignal): Promise<DesktopError | null> => {
      if (reserved) return null;
      if (!actor) {
        stopped = true;
        return pending;
      }
      // An older driver rejects the scoped act and can never drain, so a reservation against
      // it would block the project for good. Nothing was sent, so the attempt carries on.
      const supported = await this.#supportsScopedInput(sandboxId, signal);
      if (supported !== "yes") {
        admission = { code: supported === "no" ? "outdated" : "unavailable" };
        return supported === "no" ? outdated : unanswered;
      }
      if (stopped || closed) return pending;
      try {
        const result = await bounded(() => this.#access.reserve({ ...scope, actor }), 5000, signal);
        if (!result.ok) {
          admission = result.error;
          stopped = true;
          return pending;
        }
        reserved = true;
        if (closed || stopped) {
          await bounded(() => this.#access.markRecovering(scope), 1000).catch(() => undefined);
          return pending;
        }
      } catch {
        // Commit may have landed. Never dispatch after an uncertain acknowledgment.
        stopped = true;
        return pending;
      }
      return null;
    };
    const unsettled = async () => {
      stopped = true;
      await bounded(() => this.#access.markRecovering(scope), 1000).catch(() => undefined);
    };
    const run: SandboxDesktop["run"] = async (sandboxId, request, signal) => {
      if (stopped || closed || sandboxId !== scope.sandboxId) return { ok: false, error: pending };
      const budget = desktopRunBudgetMs(request.actions) + 5000;
      if (!request.actions.some(isDesktopInput)) {
        try {
          const result = await bounded(
            (signal) => this.#transport.run({ ...request, sandboxId, signal }),
            budget,
            signal,
          );
          if (!result.ok && result.error.code === "not_started") this.#forget(sandboxId);
          return result;
        } catch {
          return {
            ok: false,
            error: { code: "unavailable", message: "Computer observation unavailable." },
          };
        }
      }
      const refused = await admit(sandboxId, signal);
      if (refused) return { ok: false, error: refused };
      try {
        const result = await bounded(
          (signal) =>
            this.#transport.run({ ...request, sandboxId, scopeId: scope.scopeId, signal }),
          budget,
          signal,
        );
        // The driver checks the desktop before taking the lock or sending anything.
        if (!result.ok && result.error.code === "not_started") {
          this.#forget(sandboxId);
          return result;
        }
        // A later piece of a long stretch can find the desktop gone; that piece sent nothing.
        if (result.ok && result.value.failure?.code === "not_started") {
          this.#forget(sandboxId);
          return result;
        }
        if (result.ok) {
          // Any input action that did not confirm leaves the scope unsettled, as a failed act
          // always has, and so does a lost reply wherever in the stretch it stopped: a later
          // piece's reply can be lost after input in it ran. A failed look or screenshot after
          // confirmed input does not.
          const failure = result.value.failure;
          const failed = failure && request.actions[result.value.observations.length];
          if (failure?.code !== "completion_unknown" && (!failed || !isDesktopInput(failed)))
            return result;
        }
        await unsettled();
        return result.ok
          ? { ok: true, value: { ...result.value, failure: pending } }
          : { ok: false, error: pending };
      } catch {
        /* A lost reply says nothing about physical completion. */
      }
      await unsettled();
      return { ok: false, error: pending };
    };
    const act: SandboxDesktop["act"] = async (sandboxId, action, signal) => {
      if (stopped || closed || sandboxId !== scope.sandboxId) return { ok: false, error: pending };
      if (!isDesktopInput(action)) {
        try {
          return await bounded(
            (signal) => this.#transport.observe({ sandboxId, action, signal }),
            55_000,
            signal,
          );
        } catch {
          return {
            ok: false,
            error: { code: "unavailable", message: "Computer observation unavailable." },
          };
        }
      }
      const refused = await admit(sandboxId, signal);
      if (refused) return { ok: false, error: refused };
      try {
        const result = await bounded(
          (signal) => this.#transport.act({ ...scope, action, signal }),
          55_000,
          signal,
        );
        if (result.ok) return result;
      } catch {
        /* A lost reply says nothing about physical completion. */
      }
      await unsettled();
      return { ok: false, error: pending };
    };
    const desktop: SandboxDesktop = { ...this.desktop, act, run };
    return {
      desktop,
      admissionError: () => admission,
      stopped: () => stopped,
      close: () =>
        (closeResult ??= (async (): Promise<Result<void, { code: "recovery_pending" }>> => {
          closed = true;
          if (!reserved)
            return stopped
              ? { ok: false, error: { code: "recovery_pending" } }
              : { ok: true, value: undefined };
          const clear = await this.#drain(scope);
          if (!clear) stopped = true;
          return clear
            ? { ok: true, value: undefined }
            : { ok: false, error: { code: "recovery_pending" } };
        })()),
    };
  }

  async ownerInput(request: {
    binding: ComputerGrantBinding;
    actions: HumanComputerAction[];
    signal?: AbortSignal | undefined;
  }): Promise<Result<{ applied: number }, ComputerInputRefusal & { applied: number }>> {
    const state = await bounded(
      () => this.#access.read(request.binding),
      5000,
      request.signal,
    ).catch(() => undefined);
    if (state === undefined) return { ok: false, error: { code: "unavailable", applied: 0 } };
    if (!state.ok) return { ok: false, error: { code: state.error.code, applied: 0 } };
    if (
      state.value.sandboxId !== request.binding.sandboxId ||
      state.value.revision !== request.binding.revision ||
      request.binding.expiresAt <= this.#now()
    )
      return { ok: false, error: { code: "stale_grant", applied: 0 } };
    const attempt = this.#attempt(request.binding, { kind: "owner", binding: request.binding });
    let applied = 0;
    let failure: ComputerInputRefusal | undefined;
    try {
      for (const action of request.actions) {
        if (request.binding.expiresAt <= this.#now() || request.signal?.aborted) {
          failure = { code: "unavailable" };
          break;
        }
        const result = await attempt.desktop.act(request.binding.sandboxId, action, request.signal);
        if (!result.ok) {
          failure = attempt.admissionError() ?? { code: "recovery_pending" };
          break;
        }
        applied++;
      }
    } finally {
      await attempt.close();
    }
    if (failure)
      return {
        ok: false,
        error: {
          code:
            attempt.admissionError()?.code ??
            (attempt.stopped() ? "recovery_pending" : failure.code),
          applied,
        },
      };
    return attempt.stopped()
      ? { ok: false, error: { code: "recovery_pending", applied } }
      : { ok: true, value: { applied } };
  }

  async #supportsScopedInput(
    sandboxId: string,
    signal?: AbortSignal,
  ): ReturnType<DesktopInputTransport["supportsScopedInput"]> {
    if (this.#scoped.has(sandboxId)) return "yes";
    const supported = await bounded(
      (signal) => this.#transport.supportsScopedInput({ sandboxId, signal }),
      15_000,
      signal,
    ).catch(() => "unknown" as const);
    if (supported === "yes") {
      if (this.#scoped.size >= 1000) this.#scoped.clear();
      this.#scoped.add(sandboxId);
    }
    return supported;
  }

  async #drain(scope: ComputerScopeIdentity): Promise<boolean> {
    try {
      const result = await bounded(
        (signal) => this.#transport.closeAndDrain({ ...scope, signal }),
        8000,
      );
      if (!result.ok) throw new Error("No drain proof.");
      const proof = ScopeDrainProofSchema.parse(result.value);
      if (proof.scopeId !== scope.scopeId || proof.sandboxId !== scope.sandboxId)
        throw new Error("Drain proof identity mismatch.");
      return await bounded(() => this.#access.clear({ ...scope, proof }), 1000);
    } catch {
      await bounded(() => this.#access.markRecovering(scope), 1000).catch(() => undefined);
      return false;
    }
  }

  /**
   * Whether this project is paused behind a reservation nobody is working on: no session holds a
   * lease, and the reservation is already being recovered or has stood for a minute.
   */
  async recovery(request: {
    projectId: string;
    userId: string;
  }): Promise<
    Result<{ stuck: false } | { stuck: true; abandonableAt: number }, { code: "not_found" }>
  > {
    const held = await bounded(() => this.#access.held(request), 5000);
    if (!held.ok) return held;
    const { reservation, busy } = held.value;
    if (!reservation || busy) return { ok: true, value: { stuck: false } };
    const createdAt = Date.parse(reservation.createdAt);
    if (reservation.state !== "recovering" && this.#now() - createdAt < STUCK_AFTER_MS)
      return { ok: true, value: { stuck: false } };
    return { ok: true, value: { stuck: true, abandonableAt: createdAt + ABANDON_AFTER_MS } };
  }

  /**
   * The owner's way out when a machine never proves its input drained: one more drain first,
   * which costs nothing if the machine has come back, and only then giving the machine up so the
   * next turn restores the last snapshot onto a fresh one. Never touches a scope a turn still
   * holds, since closing it would cut that turn's input mid-action.
   */
  async abandon(request: {
    projectId: string;
    userId: string;
  }): Promise<
    Result<
      { outcome: "clear" | "recovered" | "abandoned" },
      { code: ComputerAbandonError["code"]; abandonableAt?: number }
    >
  > {
    const held = await bounded(() => this.#access.held(request), 5000);
    if (!held.ok) return held;
    const { reservation, busy } = held.value;
    if (!reservation) return { ok: true, value: { outcome: "clear" } };
    if (busy) return { ok: false, error: { code: "busy" } };
    const abandonableAt = Date.parse(reservation.createdAt) + ABANDON_AFTER_MS;
    const tooEarly = { ok: false as const, error: { code: "too_early" as const, abandonableAt } };
    // The database decides on its own clock. Checked here as well so an early request never
    // drains: a young owner reservation may be another tab's batch still in flight.
    if (this.#now() < abandonableAt) return tooEarly;
    const scope: ComputerScopeIdentity = {
      projectId: reservation.projectId,
      sandboxId: reservation.sandboxId,
      scopeId: reservation.scopeId,
    };
    if (await this.#drain(scope)) return { ok: true, value: { outcome: "recovered" } };
    const abandoned = await bounded(
      () => this.#access.abandon({ ...scope, userId: request.userId }),
      5000,
    );
    if (abandoned.ok) {
      if (abandoned.value.released) await this.#announceAbandoned(request);
      return { ok: true, value: { outcome: "abandoned" } };
    }
    if (abandoned.error.code === "too_early") return tooEarly;
    if (abandoned.error.code === "stale_grant") {
      // Usually the reaper drained the scope first, so the drain above found no row to clear.
      // If nothing is held now there is nothing left to abandon, which is not a conflict.
      const now = await bounded(() => this.#access.held(request), 5000).catch(() => undefined);
      if (now?.ok && now.value.reservation === null)
        return { ok: true, value: { outcome: "clear" } };
    }
    return abandoned;
  }

  /** Never fails the abandon: the machine is already forgotten, and saying so is best effort. */
  async #announceAbandoned(request: { projectId: string; userId: string }): Promise<void> {
    const announce = this.#announce;
    if (announce === undefined) return;
    try {
      const sessionIds = await announce.sessionIds(request);
      const sink = new EventSink(announce.events, announce.bus);
      const createdAt = (announce.now ?? (() => new Date().toISOString()))();
      // No turn ran. One id per abandon keeps its events identifiable together.
      const turnId = crypto.randomUUID();
      for (const sessionId of sessionIds) {
        sink.emit({
          type: "system.notice",
          payload: { level: "warning", text: ABANDONED_COMPUTER_NOTICE },
          sessionId,
          turnId,
          createdAt,
        });
        // The project names no machine now, as after a close, so no preview is serving it.
        sink.emit({ type: "preview.stopped", payload: {}, sessionId, turnId, createdAt });
      }
      await sink.drain();
    } catch (error) {
      getLogger().warn(
        { projectId: request.projectId, err: error },
        "could not record that the project's computer was abandoned",
      );
    }
  }

  async recover(limit = 1): Promise<{ recovered: number; pending: number }> {
    const rows = await bounded(() => this.#access.recoverable(limit), 5000);
    let recovered = 0;
    for (const row of rows) {
      // Defer before RPC, so a permanently unreachable scope cannot monopolize the scan.
      await bounded(() => this.#access.defer(row), 1000);
      await bounded(() => this.#access.markRecovering(row), 1000);
      if (await this.#drain(row)) recovered++;
      else await bounded(() => this.#access.defer(row), 1000);
    }
    return { recovered, pending: rows.length - recovered };
  }
}
