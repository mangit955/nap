# packages/agent

Rules for every edit here. Before touching prompts, caching, streaming, OpenRouter or cost, list
the rest with `bun run gotchas model` and read the ones that touch your change.

- **Tools run in the sandbox, never on the API host.** `agent` imports the `SandboxManager`
  interface, never the E2B adapter (`docs/architecture.md`).
- **The tool set is declared in `src/tools/definitions.ts` and chosen per turn by `toolset.ts`**
  from facts about the turn (ADR-0020). `TOOL_NAMES` is only ever added to: the event log accepts
  that closed list. `computer` is offered only to image-capable models when a desktop is composed.
- **Nothing that varies between turns sits before the conversation**, tool declarations included:
  the cached prefix is never rewritten (ADR-0024).
- **A `tool_use` and its `tool_result` leave the conversation together or not at all**, and all of
  a step's results go back in one user message.
- **Model calls use the Anthropic Messages shape**, never `/chat/completions`: OpenRouter's
  endpoint by default, a saved key's own vendor host, and `NAP_MODEL_BASE_URL` moves only the
  host. The SDK is built with `maxRetries: 0`.
- **The prompts and tool declarations are held to a committed size** by
  `test/agent-context-budget.test.ts`; a change there updates the budget in the same diff.
- **New code that can spend money defaults to the free path**, with spending behind a flag.
