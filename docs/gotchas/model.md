# Gotchas: Model and provider

Read before touching `packages/agent`, prompts, caching, streaming, OpenRouter, cost.

- **An endpoint accepting an image is not proof the model read it.** Before spending on a vision check, confirm the fixture's visible pixels hold the answer; a blocked page correctly read as UNKNOWN once.

- **An app test is its own turn kind (`test`), never another verification repair.** It records `test.started`, not a `user.message` holding the generated diff, because protected user requests survive compaction and the diff would stay forever. During compaction, rebuild its prompt as the current request. Test turns may read and use the computer; writes, edits and commands are refused. No commit, checkpoint or repair runs.

- **A test verdict needs confirmed input and a screenshot that reached the model.** Authorization is not confirmation; a failed or ambiguous dispatch invalidates earlier evidence; a screenshot counts only once its image block is in a model request, and not for sibling calls of the response that produced it.

- **Images nested in a `tool_result` are mapped and counted at both levels.** Keep the outer result's id, error flag and cache marker; count a nested image at the image estimate, not as base64 text. Free tests prove only the request shape.

- **New code that can spend real money defaults to the free path, with spending behind a flag.** `bun run harness` runs on `ScriptedLLMProvider` and `InMemorySandboxManager` unless given `--real`; build the fake half first.

- **Read the `claude-api` skill only for an Anthropic API question this file does not answer, then pin the answer here.** Never answer from memory, but don't load it by default: it inlines its whole doc set.

- **The build-mode command guard refuses `2>/dev/null`**, including `bash -c '…' 2>/dev/null`, because `/dev` is a system directory. Loosening it needs a failing test first (#434). Task machines allow it.

- **Anthropic's `usage.input_tokens` is the uncached remainder.** `toTokenUsage` sums it with both cache fields into `inputTokens` and keeps `cacheWriteTokens` and `cacheReadTokens` beside it, so the budget charges each at its billed weight. Add and price usage only through `@nap/shared/usage`, at the `billedWeights` of the turn that produced it; a hand-written `a.inputTokens + b.inputTokens` drops the split. See ADR-0034.

- **The SDK takes `signal` in its second argument**: `messages.stream(body, { signal })`. Under `exactOptionalPropertyTypes` type it `signal?: AbortSignal | undefined`.

- **A throttle can arrive as a 200 whose stream fails, with `status` undefined.** Match on the error's `type` (`rate_limit_error`, `overloaded_error`) before `status`, and take the message from `body.error.message` (`describeError`), or vendor JSON reaches the chat. Rate limits get their own longer backoff.

- **A billing refusal is told by a 402 or by its sentence, never by status or error type alone.** OpenRouter sends a key over its limit as a 403, Anthropic's "credit balance is too low" is a 400, and a refusal inside an opened stream has no status and type `api_error`. `isBillingRefusal` checks 402 or `@nap/shared/billing-refusal`'s wording before any retry rule, and the turn ends `billing_refused` with no fallback. The SDK's `ErrorType` also lists `billing_error`, which `isBillingRefusal` does not read: a refusal carrying only that type, with no 402 and no known wording, ends as an ordinary failure. Add the type as a third signal, with a test, if one is seen.

- **Construct the SDK with `maxRetries: 0`.** `ClaudeProvider` owns the retry loop; the SDK's own retries make attempt counts untestable.

- **All of a step's `tool_result` blocks go back in one user message**, failures included as `is_error: true`. Separate messages are accepted and quietly stop the model calling tools in parallel.

- **Use `@anthropic-ai/sdk`, not `@anthropic-ai/claude-agent-sdk`.** The agent SDK owns the loop, leaving no seam for `ScriptedLLMProvider`, typed events or sandbox-proxied tools.

- **A `tool_use` and its `tool_result` leave the conversation together or not at all**, or the request is a 400. `NapContextEngine` replaces a result's content but keeps the block, and drops history a whole turn at a time.

- **Compaction replaces working context only after its event boundary is durable, and protecting original requests cannot depend on it succeeding.** Rebuild from the latest checkpoint plus events after `coveredThrough`. Automatic compaction fires on context size only, never on remaining budget. A summary failure falls back to the assembled context, which must already keep evicted requests. See ADR-0016 and `docs/compaction.md`.

- **A turn's cost is the context times its step count, and the context budget caps neither.** `NAP_CONTEXT_BUDGET_TOKENS` (a cost limit, far below the model's window) caps one request; `TurnBudget`'s `DEFAULT_MAX_TOKENS` caps the turn in billed tokens. Every step re-sends the transcript, so a kilobyte added to the prompt is paid ten to forty times. Before raising a ceiling, measure which one fires: ADR-0011, `packages/context/scripts/measure-audit-session.ts`.

- **A benchmark task's deadline line lives in the system prompt; its two reminders go on the turn's last message.** The line must survive compaction and stays cache-stable; the reminders arrive at moments the prompt cannot know. Neither names Terminal-Bench (`system-prompt.test.ts`) nor asks the model to check its work.

- **The prompt's facts must match `packages/sandbox/template/` exactly.** A wrong claim (a `public/` directory, a Tailwind config file) makes a confident agent write files nothing serves.

- **OpenRouter's Anthropic Messages endpoint is the default route, for every vendor; a saved Anthropic key calls Anthropic's own host** (`createClientForKey`). OpenRouter's docs hedge that the endpoint is for Anthropic models; that was measured and is not a restriction. Base URL is `https://openrouter.ai/api` (the SDK appends `/v1/messages`). Non-Anthropic models there return Anthropic-shaped `tool_use` and `usage`, which keeps `toTokenUsage` honest; never use the OpenAI-shaped `/chat/completions`, whose usage shape under-counts. `toOpenRouterModel` prefixes `anthropic/` only to an id with no `/`. Claude through OpenRouter costs Anthropic's price plus a fee: it buys access, never savings; savings come from choosing a cheaper model.

- **`NAP_MODEL_BASE_URL` moves the host and nothing else.** With it set the API never asks OpenRouter's catalog. `@nap/agent/model-endpoint` builds the clients (`createDeploymentProvider`, `modelRouteFromEnv`). Three traps: the SDK reads `ANTHROPIC_BASE_URL` for any client built without a `baseURL`, so `createClientForKey` pins each vendor's host for a saved key; in the web app only free-tier turns use the deployment's client; a script's platform is a flag, not `NAP_PLATFORM`. The computer-use scripts ignore it. Setup is in `apps/api/.env.example`.

- **Whether a model accepts thinking off depends on the version.** Newer versions answer `thinking: {type: "disabled"}` with a 400, so compaction summaries use adaptive thinking at `low`, with `SUMMARY_REASONING_TOKENS` added to the ceiling in the request. Titles still go without thinking, so the Luna and Haiku lines refuse a version marked `reasoning.mandatory`. Anthropic's own API spells versions with hyphens (`toDirectAnthropicModel`).

- **OpenRouter reserves the whole `max_tokens` against the balance before running**, answering 402 if it cannot. Budget by the ceiling on this route. A 402 is not retried.

- **OpenRouter has no `messages.countTokens`, and a cache-write assertion depends on the clock.** `prompt-caching.integration.test.ts` asserts on real cache counters and salts the prefix with a `crypto.randomUUID()` line so every run starts cold.

- **A non-Anthropic vision answer fills every schema property, and may report a cache counter as `null`.** Read a blank string as absent on the way in, and parse usage counters as `nullish()`.

- **Prompt caching is a prefix match with a per-model minimum, and uses explicit per-block `cache_control` only.** Too short a prefix silently does not cache, and the minimums are not monotonic (512 on Opus 5, 1024 on Sonnet 5, more on older models). A person's turn sends far more than that, but the helpers' prefixes sit near or under Sonnet's 1024 (sizes in `test/agent-context-budget.json`), so trimming a helper's prompt or tools can end its caching unnoticed. Only `prompt-caching.integration.test.ts` measures real counters. The top-level automatic form is first-party only. Markers go on the system block, on the last block of the last message (a breakpoint looks back at most 20 positions, so it moves each step), and on up to two messages marked `cacheBreakpoint`: four, the API's ceiling.

- **Nothing that varies between turns may sit before the conversation, tool declarations included.** App-test turns are the deliberate exception: they declare a narrower set and miss the cache. A per-turn fact goes at the end of the turn's own message; a repair turn refuses `ask_user` at execution rather than undeclaring it. Screenshots in a turn are cut to text in batches, never per step. `cache-prefix.test.ts` and ADR-0024.

- **Streamed reasoning and text are coalesced, and the assembled `result.text` is emitted only when nothing was streamed.** Emitting both prints the answer twice; dropping the fallback silences a route with no deltas. The SDK hands over the piece then the running total: forward the first. Flush before the refusal and error branches. `display: "summarized"` is required, or Opus streams empty thinking.

- **Whether reasoning comes back depends on the model, not the route.** On the same endpoint Luna streams summarized thinking and Opus 5 sent none. Don't generalise a capability from one model.

- **`DeltaStream`'s window is a timer armed when text enters an empty buffer.** A window checked only on the next delta never fires before a tool call, whose arguments are not text. A `tool_use` opening flushes at once. Every step ends both streams in a `finally` (`close`, or `abandon` on cancel), and an ended stream refuses later deltas. Count armed timers before advancing a `ManualScheduler`.

- **Streamed prose is rejoined in `NapContextEngine` and in `buildTranscript`, only across the same speaker.** A test that means to prove streaming needs prose longer than the flush threshold, or it passes against code that streams nothing.

- **Prose already shown cannot be retried, only continued.** `ClaudeProvider` retries only while no text was shown; after that `AgentService` puts the shown words in the conversation and asks for the rest.

- **The SDK's `timeout` stops at the response headers.** `ClaudeProvider` arms its own idle window (`STREAM_IDLE_TIMEOUT_MS`) that counts bytes, not events, because pings and SSE comments never reach a listener. A stall and a cancel both surface as `APIUserAbortError`; the watch's own flag tells them apart, and a cancel always wins.

- **The `turn.failed` reason `model_unavailable` means a failure stayed retryable after the retries, and after the fallback where one was allowed; it is not the API's 409 refusal of the same name** (`api.md`). The fallback (`NAP_FALLBACK_MODEL`) runs once per turn, never on a person's own key, never after a non-retryable error.
