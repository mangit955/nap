/**
 * Where somebody puts the key that buys the good models.
 *
 * Pure, like `SignInForm`: every state worth asserting — nothing saved, a key already there, a
 * rejected paste, a save in flight — is one prop away with no network and no router.
 *
 * **It never displays a key.** A saved key shows as the hint the server sends back, and the
 * field is emptied the moment a save succeeds. There is deliberately no "show what I saved":
 * the server could not answer that if it wanted to, and a form that could would leak the key
 * into every screen-share and browser cache the page passes through.
 *
 */

import { useState } from "react";

const COMPACT_FOCUS =
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";

export type KeyState =
  | { configured: false }
  | { configured: true; platform: "openrouter" | "anthropic"; hint: string };

export type ApiKeyFormProps = {
  state: KeyState;
  onSave: (apiKey: string) => void;
  onRemove: () => void;
  /** In words, for the person who just tried. Undefined when nothing has gone wrong. */
  error?: string | undefined;
  busy?: boolean;
  compact?: boolean;
};

/** Where each key comes from, for somebody who does not have one yet. */
const WHERE: Record<"openrouter" | "anthropic", { name: string; url: string }> = {
  openrouter: { name: "OpenRouter", url: "https://openrouter.ai/settings/keys" },
  anthropic: { name: "Anthropic", url: "https://console.anthropic.com/settings/keys" },
};

/*
 * Monospaced, like the hint a saved key is shown as — a credential is machine output, and this
 * app sets machine output in one typeface everywhere. It also keeps the password bullets on an
 * even pitch instead of the ragged proportional ones.
 *
 * Focus is `outline-solid`, not the bare `outline`: in Tailwind 4 `outline-none` sets
 * `--tw-outline-style: none` and bare `outline` reads it back, so that pair draws nothing, and the
 * border's colour, which forced colours repaints away, was the only sign of focus left.
 */
const FIELD =
  "w-full rounded-[10px] border border-[var(--s-border-1)] bg-[var(--s-surface-1)] px-3.5 py-2.5 " +
  "font-mono text-[16px] text-[var(--s-text-primary)] outline-none placeholder:text-[var(--s-text-subtle)] " +
  "focus-visible:border-[var(--s-text-subtle)] focus-visible:outline-solid focus-visible:outline-2 " +
  "focus-visible:outline-[var(--s-text-primary)] focus-visible:outline-offset-1";

const PILL =
  "rounded-full px-5 py-2.5 font-medium text-sm transition-opacity focus-visible:outline-solid " +
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--s-text-primary)] " +
  "disabled:opacity-50";

export function ApiKeyForm({
  state,
  onSave,
  onRemove,
  error,
  busy = false,
  compact = false,
}: ApiKeyFormProps) {
  if (state.configured) {
    return (
      <div className={compact ? "flex flex-col gap-2" : "flex flex-col gap-4"}>
        <div
          className={
            compact
              ? "flex items-center justify-between gap-3 rounded-lg border border-edge bg-field px-2.5 py-2"
              : "flex items-center justify-between gap-4 rounded-[10px] border border-[var(--s-border-1)] bg-[var(--s-surface-2)] px-3.5 py-3"
          }
        >
          <div className="min-w-0">
            <p className="font-medium text-[var(--s-text-primary)] text-sm">
              {WHERE[state.platform].name}
            </p>
            {/* The whole of what anyone is ever shown of their own key. */}
            <p className="truncate font-mono text-[var(--s-text-muted)] text-xs">{state.hint}</p>
          </div>
          <button
            type="button"
            onClick={onRemove}
            disabled={busy}
            className={
              compact
                ? `h-7 shrink-0 rounded-md px-2 text-xs text-muted hover:bg-hover hover:text-ink disabled:opacity-50 ${COMPACT_FOCUS}`
                : `${PILL} shrink-0 border border-[var(--s-border-1)] text-[var(--s-text-body)] hover:border-[var(--s-text-subtle)]`
            }
          >
            Remove
          </button>
        </div>

        {error !== undefined && (
          <p role="alert" className="text-[var(--color-danger)] text-xs leading-relaxed">
            {error}
          </p>
        )}

        <p className="text-[var(--s-text-muted)] text-xs leading-relaxed">
          Turns are billed to this key. After removal, work requires another key unless this
          deployment offers a free tier.
        </p>
      </div>
    );
  }

  return <ApiKeyEntry onSave={onSave} error={error} busy={busy} compact={compact} />;
}

function ApiKeyEntry({
  onSave,
  error,
  busy,
  compact,
}: Pick<ApiKeyFormProps, "onSave" | "error" | "busy" | "compact">) {
  const [apiKey, setApiKey] = useState("");
  const canSave = !busy && apiKey.trim() !== "";

  return (
    <form
      className={compact ? "flex flex-col gap-2.5" : "flex flex-col gap-4"}
      onSubmit={(event) => {
        event.preventDefault();
        if (canSave) onSave(apiKey);
      }}
    >
      <label className="flex flex-col gap-1.5">
        <span className={compact ? "sr-only" : "font-medium text-[var(--s-text-body)] text-xs"}>
          API key
        </span>
        <input
          // A password field: this is a credential, and a browser that offers to remember it or
          // a screen-share that catches it are both worse than one extra paste later.
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder="sk-or-…"
          value={apiKey}
          onChange={(event) => setApiKey(event.target.value)}
          className={
            compact
              ? `h-8 w-full rounded-lg border border-edge bg-field px-2.5 font-mono text-[13px] text-ink placeholder:text-muted ${COMPACT_FOCUS}`
              : FIELD
          }
        />
      </label>

      {error !== undefined && (
        <p role="alert" className="text-[var(--color-danger)] text-xs leading-relaxed">
          {error}
        </p>
      )}

      <div className={compact ? "flex items-center justify-between gap-2" : "contents"}>
        {compact && (
          <div className="flex flex-wrap items-center gap-x-2 text-xs text-muted">
            <a
              href={WHERE.openrouter.url}
              target="_blank"
              rel="noreferrer"
              className={`rounded-sm hover:text-ink ${COMPACT_FOCUS}`}
            >
              OpenRouter
            </a>
            <span aria-hidden="true">·</span>
            <a
              href={WHERE.anthropic.url}
              target="_blank"
              rel="noreferrer"
              className={`rounded-sm hover:text-ink ${COMPACT_FOCUS}`}
            >
              Anthropic
            </a>
          </div>
        )}
        <button
          type="submit"
          disabled={!canSave}
          className={
            compact
              ? `h-7 shrink-0 rounded-md bg-ink px-2.5 font-medium text-surface text-xs hover:bg-ink-2 disabled:opacity-45 ${COMPACT_FOCUS}`
              : `${PILL} bg-[var(--s-text-primary)] text-[var(--s-text-inverse)] hover:opacity-90`
          }
        >
          {busy ? "Checking…" : "Save key"}
        </button>
      </div>
      {compact ? (
        <p className="text-xs text-muted">Stored encrypted and never shown again.</p>
      ) : (
        <p className="text-[var(--s-text-muted)] text-xs leading-relaxed">
          Get one from{" "}
          <a
            href={WHERE.openrouter.url}
            target="_blank"
            rel="noreferrer"
            className="underline underline-offset-4"
          >
            OpenRouter
          </a>{" "}
          — where you can also cap what it is allowed to spend — or use an{" "}
          <a
            href={WHERE.anthropic.url}
            target="_blank"
            rel="noreferrer"
            className="underline underline-offset-4"
          >
            Anthropic
          </a>{" "}
          key for the Claude models. It is stored encrypted and never shown again.
        </p>
      )}
    </form>
  );
}
