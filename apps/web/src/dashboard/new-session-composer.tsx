"use client";

import { RepositoryImportSchema } from "@nap/shared/github-protocol";
import type { MediaAttachment } from "@nap/shared/media";
import type { Effort } from "@nap/shared/model-lines";
import { SessionStartedSchema, SessionStartSchema } from "@nap/shared/session-start-protocol";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { credentialedFetch } from "../api/credentialed-fetch.ts";
import { type ModelOption, sendableModel } from "../chat/model-options.ts";
import { handOffStartedPrompt } from "../chat/started-prompt.ts";
import { useMediaAttachments } from "../chat/use-media-attachments.ts";
import type { FetchJson } from "../files/use-project-files.ts";
import { type RepositoryChoice, warmRepositoryList } from "../github/repository-list.ts";
import { RepositoryPicker } from "../github/repository-picker.tsx";
import { GITHUB_API_URL } from "../github/request.ts";
import {
  type ComposerDraft,
  ComposerDraftStore,
  isBlankDraft,
} from "../projects/composer-draft.ts";
import { useDraftNavigation } from "../projects/use-draft-navigation.ts";
import { departFrom } from "../workspace/send-glide.ts";
import type { DraftSource } from "../workspace/thread-details.tsx";
import {
  beginStart,
  type StartHandle,
  startInFlight,
  takeStartFailure,
} from "../workspace/workspace-entry.ts";
import { DashboardHero } from "./dashboard-hero.tsx";

const SAVE_FAILED =
  "Could not save your draft. Keep this page open and free browser storage before leaving.";

/**
 * Owners whose last draft save on the way out failed. After an in-app link the composer that
 * heard it is already gone, so the next one to mount says it instead; a later successful save
 * withdraws it, which also covers the failure somebody saw without leaving.
 */
const unsavedOnLeaving = new Set<string>();

export function NewSessionComposer({
  ownerId,
  models,
  modelsLoading,
  fallback,
  defaultEffort,
  onAddKey,
  fetchJson = credentialedFetch,
  githubFetchJson = credentialedFetch,
  onSourceChange,
  settingsRequest = 0,
}: {
  ownerId: string;
  models: readonly ModelOption[];
  modelsLoading: boolean;
  fallback?: string | undefined;
  /** The effort a turn runs at when nobody chose one, for this caller. */
  defaultEffort?: Effort | undefined;
  onAddKey: () => void;
  fetchJson?: FetchJson;
  /** Lists the repositories the picker offers; apart from `fetchJson`, which starts sessions. */
  githubFetchJson?: FetchJson;
  /** The repository the draft will start from, for the thread details card beside it. */
  onSourceChange?: ((source: DraftSource | null) => void) | undefined;
  /** Bumped to open the source settings, where the card hands anything it would edit. */
  settingsRequest?: number;
}) {
  const router = useRouter();
  const media = useMediaAttachments();
  const [draft, setDraft] = useState<ComposerDraft>();
  const [picker, setPicker] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const sending = useRef(false);
  /** Back here while a start from this tab still waits on the server. */
  const [waiting, setWaiting] = useState(false);
  const [settingsDirty, setSettingsDirty] = useState(false);
  const settings = useRef<HTMLDetailsElement>(null);
  const composer = useRef<HTMLFieldSetElement>(null);
  const store = useRef(new ComposerDraftStore());
  const pointer = `nap.composer.${ownerId}`;
  // Fetched before anyone asks, so the repository picker opens on a list rather than a wait: the
  // listing checks write access on every repository, which takes seconds. See `repository-list.ts`.
  useEffect(() => {
    warmRepositoryList(githubFetchJson, ownerId, GITHUB_API_URL);
  }, [githubFetchJson, ownerId]);
  const writes = useRef(new Map<string, { blank: boolean; tail: Promise<void> | undefined }>());
  const persistenceFor = useCallback((value: Pick<ComposerDraft, "ownerId" | "id">) => {
    const key = `${value.ownerId}.${value.id}`;
    let state = writes.current.get(key);
    if (!state) {
      state = { blank: true, tail: undefined };
      writes.current.set(key, state);
    }
    return state;
  }, []);
  useEffect(() => {
    store.current.resumeOwner(ownerId);
    let cancelled = false;
    const restore = async () => {
      const params = new URLSearchParams(window.location.search);
      let id: string | null = null;
      try {
        // A start this tab still has in flight decides what the saved draft becomes — cleared once
        // it is created, given back if it is refused — so the draft is read after it, along with
        // why it failed. The composer stays disabled until then, since it has no draft.
        const inFlight = startInFlight(ownerId);
        if (inFlight !== undefined) {
          setWaiting(true);
          await inFlight;
          if (cancelled) return;
          setWaiting(false);
        }
        const failure = takeStartFailure(ownerId);
        if (failure !== undefined) setError(failure);
        if (unsavedOnLeaving.delete(ownerId))
          setError("Your last changes could not be saved before you left. Free browser storage.");
        id = params.get("draft") ?? sessionStorage.getItem(pointer);
        const saved = id ? await store.current.load(ownerId, id) : null;
        if (cancelled) return;
        const next: ComposerDraft = saved ?? {
          id: crypto.randomUUID(),
          ownerId,
          operationId: crypto.randomUUID(),
          text: "",
          source: null,
          attachments: [],
          expiresAt: Date.now() + 7 * 86400_000,
        };
        const state = persistenceFor(next);
        state.blank &&= !saved || isBlankDraft(saved);
        media.setAttachments(
          next.attachments.map((item) => ({
            id: crypto.randomUUID(),
            previewUrl: undefined,
            media: item,
          })),
        );
        setDraft(next);
        setPicker(params.has("repositories"));
        if (id && !saved) setError("That draft expired or is no longer available in this browser.");
        if (params.get("github") === "error")
          setError(
            "GitHub authorization was not completed. Your draft is here; you can reconnect or keep writing.",
          );
      } catch {
        if (!cancelled) {
          setDraft({
            id: crypto.randomUUID(),
            ownerId,
            operationId: crypto.randomUUID(),
            text: "",
            source: null,
            attachments: [],
            expiresAt: Date.now() + 7 * 86400_000,
          });
          setError(
            "Draft storage is unavailable. Keep this page open and enable browser storage before connecting GitHub.",
          );
        }
      }
    };
    void restore();
    return () => {
      cancelled = true;
    };
  }, [ownerId, pointer, media.setAttachments, persistenceFor]);

  const snapshot = useCallback(
    (): ComposerDraft | undefined =>
      draft && {
        ...draft,
        attachments: media.attachments.map((item) => item.media),
        expiresAt: Date.now() + 7 * 86400_000,
      },
    [draft, media.attachments],
  );
  const persist = useCallback(
    async (value: ComposerDraft) => {
      const state = persistenceFor(value);
      // Invalidate at enqueue time, before any older blank completion can permit departure.
      if (!isBlankDraft(value)) state.blank = false;
      const pending = state.tail
        ? state.tail.catch(() => {}).then(() => store.current.save(value))
        : store.current.save(value);
      const saved = pending
        .then(() => {
          sessionStorage.setItem(pointer, value.id);
          // Saved since: a failure recorded on an earlier way out no longer stands.
          unsavedOnLeaving.delete(value.ownerId);
          if (state.tail === saved) state.blank = isBlankDraft(value);
        })
        .finally(() => {
          if (state.tail === saved) state.tail = undefined;
        });
      state.tail = saved;
      await saved;
    },
    [pointer, persistenceFor],
  );
  useEffect(() => {
    const value = snapshot();
    if (!value || sending.current) return;
    const timer = setTimeout(() => {
      void persist(value).catch(() => setError(SAVE_FAILED));
    }, 300);
    return () => clearTimeout(timer);
  }, [snapshot, persist]);
  // Nothing to keep is nothing to wait for: holding a link on an empty box only cost somebody
  // their click whenever storage was slow, and they had no draft to lose — unless storage still
  // holds text they have since cleared, which the save has to overwrite first.
  useDraftNavigation(
    draft
      ? () => {
          const value = snapshot();
          if (!value) return undefined;
          const state = persistenceFor(value);
          if (sending.current) return state.tail;
          if (isBlankDraft(value) && state.blank) return undefined;
          return persist(value);
        }
      : undefined,
    () => {
      // Recorded as well as shown: after a link to another route this composer may already be gone.
      unsavedOnLeaving.add(ownerId);
      setError(SAVE_FAILED);
    },
  );

  const closePicker = useCallback(() => {
    setPicker(false);
    document
      .querySelector<HTMLTextAreaElement>('textarea[aria-label="Describe the app you want"]')
      ?.focus({ preventScroll: true });
  }, []);
  const connect = async () => {
    const value = snapshot();
    if (!value || sending.current) return;
    setBusy(true);
    try {
      await persist(value);
      router.push(`/settings/connections/github?draft=${value.id}`);
    } catch {
      setError(
        "Could not save your draft. Stay here, free browser storage, and try connecting again.",
      );
      setBusy(false);
    }
  };
  const select = (choice: RepositoryChoice) => {
    setDraft(
      (value) =>
        value && {
          ...value,
          source: {
            ...choice,
            repositoryId: choice.repository.id,
            name: choice.repository.fullName,
            baseBranch: choice.repository.defaultBranch,
            environment: { setupCommand: null, devCommand: null, previewPort: null },
            autoPublish: false,
          },
        },
    );
    setSettingsDirty(false);
    closePicker();
  };
  const start = async (message: string, attachments?: MediaAttachment[]) => {
    const value = snapshot();
    if (!value || sending.current) return;
    if (attachments?.length && !message.trim()) {
      setError("Add an instruction for the attached media before starting.");
      return;
    }
    if (settingsDirty) {
      setError("Save your source settings before starting.");
      return;
    }
    const parsed = SessionStartSchema.safeParse(
      value.pendingStart ?? {
        operationId: value.operationId,
        source: value.source ? { ...value.source, kind: "github" } : { kind: "template" },
        ...(message.trim()
          ? {
              // A draft saved before there were lines may hold an exact version: sent as its
              // line, and dropped when this deployment offers nothing it could mean.
              prompt: {
                message,
                model: sendableModel(models, value.model),
                effort: value.effort,
                attachments,
              },
            }
          : {}),
      },
    );
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message);
      return;
    }
    sending.current = true;
    setBusy(true);
    setError(undefined);
    let entered: StartHandle | undefined;
    let forgetGlide: (() => void) | undefined;
    try {
      const pending = { ...value, pendingStart: parsed.data };
      setDraft(pending);
      // Saved before anything else, because from here on the draft is what gives the prompt back:
      // the workspace is entered next, this page goes, and a refusal finds the words in storage.
      await persist(pending);
      // Asked first, so the request is on its way before the workspace's first render takes the
      // main thread; awaited after.
      const request = fetchJson(`${GITHUB_API_URL}/sessions/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(parsed.data),
      });
      // Into the workspace now, with the prompt on screen, rather than after the server answers
      // and the project's page has been fetched. See `workspace-entry.ts`.
      const sent = parsed.data.prompt;
      // Measured as it is left, so the workspace's composer can glide in from here.
      forgetGlide = departFrom(composer.current);
      entered = beginStart(router, {
        ownerId,
        prompt: sent === undefined ? undefined : { text: sent.message },
      });
      const response = await request;
      const body: unknown = await response.json();
      if (!response.ok) {
        if (response.status >= 400 && response.status < 500) {
          const editable = { ...value, pendingStart: undefined };
          setDraft(editable);
          await persist(editable);
        }
        const message =
          typeof body === "object" &&
          body !== null &&
          "error" in body &&
          typeof body.error === "string"
            ? body.error
            : "Could not start this session. Retry to recover the same request.";
        throw new Error(message);
      }
      const result = SessionStartedSchema.parse(body);
      await persistenceFor(value).tail;
      await store.current.remove(ownerId, value.id);
      sessionStorage.removeItem(pointer);
      // The server has admitted the prompt; the workspace has nothing to show for it until the
      // log is replayed. Hand it the prompt to draw meanwhile — for display, named by the request
      // it was admitted as, and never to send again.
      const prompt = parsed.data.prompt;
      if (prompt !== undefined)
        handOffStartedPrompt({
          projectId: result.projectId,
          sessionId: result.sessionId,
          requestId: result.requestId,
          text: prompt.message,
          ...(prompt.attachments === undefined ? {} : { attachments: prompt.attachments }),
          ...(prompt.model === undefined ? {} : { model: prompt.model }),
          ...(prompt.effort === undefined ? {} : { effort: prompt.effort }),
        });
      entered.started(result.projectId);
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : "Could not finish starting the session. Your draft is saved when storage is available. Retry with this draft to recover the same session.";
      setError(message);
      sending.current = false;
      setBusy(false);
      // Back on the dashboard, a new composer shows this with the draft saved above. A refusal
      // that beat the workspace there leaves its glide unplayed; the next project opened is not it.
      forgetGlide?.();
      entered?.failed(message);
    }
  };
  const source = draft?.source;
  const fullName = source?.repository.fullName;
  const baseBranch = source?.baseBranch;
  const devCommand = source?.environment.devCommand;
  useEffect(() => {
    onSourceChange?.(
      fullName === undefined || baseBranch === undefined
        ? null
        : { fullName, baseBranch, devCommand: devCommand ?? null },
    );
  }, [onSourceChange, fullName, baseBranch, devCommand]);
  useEffect(() => {
    if (settingsRequest === 0 || !settings.current) return;
    settings.current.open = true;
    settings.current.scrollIntoView({ block: "nearest" });
    settings.current.querySelector<HTMLInputElement>("input")?.focus();
  }, [settingsRequest]);
  return (
    <DashboardHero
      composerRef={composer}
      value={draft?.text ?? ""}
      busy={busy || !draft || !!draft.pendingStart}
      error={error}
      models={models}
      modelsLoading={modelsLoading}
      // What a start would send, so the trigger never names a line the start will not run on.
      model={sendableModel(models, draft?.model) ?? fallback}
      onModelChange={(model) => setDraft((value) => value && { ...value, model })}
      effort={draft?.effort}
      defaultEffort={defaultEffort}
      onEffortChange={(effort) => setDraft((value) => value && { ...value, effort })}
      onAddKey={onAddKey}
      mediaState={media}
      onChange={(text) => {
        // The mention is an input affordance, not part of the task sent to the model.
        if (text.endsWith("@repos:")) {
          setPicker(true);
          text = text.slice(0, -7);
        }
        setDraft((value) => value && { ...value, text });
      }}
      onSubmit={(message, attachments) => void start(message, attachments)}
      onRepositories={() => setPicker(true)}
      canOpenWorkspace={!!source}
      source={
        <>
          {/* A start from this tab still on its way, met again on the way back here: the composer
              stays disabled until it is over, and this says why. */}
          {waiting && (
            <p role="status" className="composer-pending">
              Still starting your last project…
            </p>
          )}
          {/* Only a request left stranded by a lost response or a reload needs this; one still in
              flight is already shown by the disabled composer, and announcing it too pushed the
              textarea down for the length of every start. */}
          {draft?.pendingStart && !busy && (
            <p role="status" className="composer-pending">
              A start request is pending.{" "}
              <button type="button" onClick={() => void start(draft.text, draft.attachments)}>
                Retry pending start
              </button>
            </p>
          )}
          {source && (
            <div className="composer-source">
              <span className="source-chip">
                <button
                  type="button"
                  disabled={busy || !!draft?.pendingStart}
                  onClick={() => setPicker(true)}
                  aria-label={`Switch repository, ${source.repository.fullName}`}
                >
                  {source.repository.fullName} ⌄
                </button>
                <button
                  type="button"
                  disabled={busy || !!draft?.pendingStart}
                  aria-label="Remove repository"
                  onClick={() => {
                    setDraft((value) => value && { ...value, source: null });
                    setSettingsDirty(false);
                  }}
                >
                  ×
                </button>
              </span>
              <details ref={settings} className="source-settings">
                <summary>Source settings</summary>
                <form
                  key={`${source.installationId}-${source.repositoryId}`}
                  aria-label="Source settings"
                  onChange={() => setSettingsDirty(true)}
                  onSubmit={(event) => {
                    event.preventDefault();
                    const fields = new FormData(event.currentTarget);
                    const parsed = RepositoryImportSchema.safeParse({
                      ...source,
                      baseBranch: fields.get("branch"),
                      autoPublish: fields.get("publish") === "on",
                      environment: {
                        setupCommand: fields.get("setup") || null,
                        devCommand: fields.get("dev") || null,
                        previewPort: fields.get("port") ? Number(fields.get("port")) : null,
                      },
                    });
                    if (!parsed.success) {
                      setError(parsed.error.issues[0]?.message);
                      return;
                    }
                    setDraft((value) =>
                      value?.source
                        ? {
                            ...value,
                            source: { ...parsed.data, repository: value.source.repository },
                          }
                        : value,
                    );
                    setSettingsDirty(false);
                    setError(undefined);
                    event.currentTarget.closest("details")?.removeAttribute("open");
                  }}
                >
                  <label>
                    Base branch
                    <input
                      name="branch"
                      defaultValue={source.baseBranch}
                      required
                      disabled={busy || !!draft?.pendingStart}
                    />
                  </label>
                  <label>
                    Setup command
                    <input
                      name="setup"
                      defaultValue={source.environment.setupCommand ?? ""}
                      placeholder="Optional, for example npm ci"
                      disabled={busy || !!draft?.pendingStart}
                    />
                  </label>
                  <label>
                    Development command
                    <input
                      name="dev"
                      defaultValue={source.environment.devCommand ?? ""}
                      placeholder="Optional preview"
                      disabled={busy || !!draft?.pendingStart}
                    />
                  </label>
                  <label>
                    Preview port
                    <input
                      name="port"
                      type="number"
                      min="1024"
                      max="65535"
                      defaultValue={source.environment.previewPort ?? ""}
                      disabled={busy || !!draft?.pendingStart}
                    />
                  </label>
                  <label className="source-publish">
                    <input
                      type="checkbox"
                      name="publish"
                      defaultChecked={source.autoPublish}
                      disabled={busy || !!draft?.pendingStart}
                    />{" "}
                    Publish verified changes as a draft PR
                  </label>
                  <button type="submit" disabled={busy || !!draft?.pendingStart}>
                    Save source settings
                  </button>
                </form>
              </details>
              {!draft?.text.trim() && !media.attachments.length && (
                <span className="source-open-hint">
                  Open workspace without starting a model task
                </span>
              )}
            </div>
          )}
        </>
      }
      picker={
        picker && (
          <RepositoryPicker
            ownerId={ownerId}
            fetchJson={githubFetchJson}
            selected={source ?? undefined}
            onSelect={select}
            onClose={closePicker}
            onConnect={() => void connect()}
          />
        )
      }
    />
  );
}
