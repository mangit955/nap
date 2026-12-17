# Gotchas

Learned the hard way; don't rediscover them. One file per area, because most of them do not apply
to most sessions. `bun run gotchas <area>` lists a file's rules; `bun run gotchas <area> <n|word>...`
prints the bullets that touch your change. Every bullet opens with a bold one-line rule, which is
what that index lists (`test/gotchas.test.ts`).

| Touching… | Read |
|---|---|
| package layout, imports, `bun`, turbo, Biome, Next config | [workspace.md](workspace.md) |
| types, schemas, the event contract, env parsing | [contracts.md](contracts.md) |
| `packages/agent`, prompts, caching, streaming, OpenRouter, cost | [model.md](model.md) |
| `packages/sandbox`, `packages/storage`, snapshots, the desktop, the reaper | [sandbox.md](sandbox.md) |
| `apps/api` — routes, auth, limits, logging, `/health`; the turn queue and leases; the three entrypoints | [api.md](api.md) |
| `apps/web` — components, the landing page, browser checks | [web.md](web.md) |
| writing tests, fakes, mutation checks | [testing.md](testing.md) |

An entry earns its place by having cost somebody a session, and stays only while it still stops a
real mistake. Write the rule and the shortest reason; the story belongs in the ADR, the test or the
commit. One that a test, a type or a lint now enforces, with the reason in its failure, belongs
there instead. `test/orientation-budget.test.ts` holds every file here to a committed word count.
