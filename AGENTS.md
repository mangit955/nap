# AGENTS.md

Nap is an open-source cloud coding agent. You describe a change in chat; an agent works on the
project in its own isolated cloud machine — files, a terminal, and a desktop with a browser it can
see and click — runs the project's checks, can test the running app and record what it saw, and
leaves a verified commit or a pull request. It is built task by task across many sessions, so
**start every session with the protocol at the bottom of this file.**

This file is a map. Each fact lives in exactly one of the files below; this one must never restate
them, nor a task spec — link to it instead.

## Where things are written down

| File | Answers | Read it |
|---|---|---|
| `docs/architecture.md` | Layout, dependency rules, which component owns what | Before adding code to a component |
| `docs/commands.md` | Every script: what it needs and what it costs | Before running anything beyond the everyday commands below |
| `docs/testing.md` | How the suites are split, what a test may assert | Before adding a suite or a test file kind |
| `docs/gotchas/` | *Why* the code is shaped this way — one file per area | `bun run gotchas <area>` before touching it (table below) |
| `CONTEXT.md` | What things are called — one concept, one name | Before naming a concept in code, a test or an issue |
| `docs/adr/` | What was decided and why — choices expensive to reverse | The ADRs touching whatever you are about to change |
| `docs/DEPLOY.md` | How it is deployed (Render + Vercel), what each process scales and drains on | Before touching anything that runs in production |
| `docs/computer-use.md` | The desktop, the `computer` tool and "Test the app", and what has been verified | Before touching computer use |
| `harbor/README.md` | How the agent is measured: Terminal-Bench under Harbor | Before touching `harbor/` or the `Benchmark` workflow, or quoting a score |
| `docs/napbench-*.md` | What funded runs found, Terminal-Bench's included | Before spending on a real run, or quoting one |
| `apps/web/src/docs/` | What the public is told about how it works (`/docs`) | Before changing a mechanism a reader was promised |
| `docs/PLAN.md` | What v1 was. Frozen | When touching something v1 built |
| tag `pre-slim-2026-12` | The archive: past PRs' proof and research, v1's `PROGRESS.md`, `NAPBENCH.md` (the retired homemade benchmark; its code is at tag `napbench-v1`) and its reports | When a link or a write-up points there: `git show pre-slim-2026-12:<path>` |

**The archive is one tag, not a folder.** Proof, research notes and frozen logs left `main` for
tag `pre-slim-2026-12`; a live doc links there by URL. PR screenshots and recordings go to a
`pr-assets/<topic>` branch (`bun run pr-assets`), never into the repo. The only documentation
media on `main` is `docs/media/`, which holds only what a live doc embeds, today the README's
(`test/doc-links.test.ts` fails on a file there nothing uses). `.rgignore` keeps the remaining frozen and generated files
out of `rg` and Grep; `rg --no-ignore-dot` reaches them.

**`README.md` and `/docs` divide one subject.** The README states *consequences* and links onward;
`apps/web/src/docs/` states *mechanisms*, and mechanism numbers (the repair bound, the ceilings)
live only there. A funded run's headline figures live in `docs/napbench-*.md`
and may be quoted in the README and on the landing page (linking to the write-up), never beside
mechanism numbers. Only the landing page's figures are enforced, against their report, by
`apps/web/src/landing/benchmark-tasks.test.ts`.

**Frozen areas.** Load testing and the Kubernetes deployment keep their code and reports but are
not being built on: see `docs/scaling-baseline.md` and `docs/scaling-cluster.md` (load and cluster
runs, and the ramp's gotchas) and `infra/k8s/README.md` (the manifests). Their commands are in
`docs/commands.md`.

## Everyday commands

```bash
bun install               # a T3 Code worktree runs it itself — see below
bun run test              # unit + types + web + db + computer — free; db needs Docker
bun run test:fast         # unit + types + web — the Docker-free inner loop
bun run check:changed     # CI's checks on this branch's changes only, in seconds; the pre-commit hook
bunx vitest run <file> -t "<name>"  # one file, one test; the filename picks the project. A -t matching nothing still passes
bun run typecheck         # tsc per workspace, then a root pass for test/ and configs
bun run lint              # biome check; `bun run format` writes — Biome owns formatting
bun run dev               # api :3001, web :3000; copy apps/api/.env.example to .env first
bun run dev:worker        # executes turns; same .env. bun run dev:reaper sweeps — exactly one
bun run harness "<prompt>"         # one turn against fakes — free, no network
bun run harness --real "<prompt>"  # real E2B and a real model — spends money
bun run computer:local    # the whole app on a local Docker desktop, scripted model — free
bun run verify-nap:up     # the real web app on fakes, to drive a UI change like a user — free. See .agents/skills/verify-nap
bun run test:integration  # real services; most of it costs money — when to run it: docs/commands.md
```

**A T3 Code worktree sets itself up** in the background: `t3.json` runs `scripts/setup-worktree.ts`,
which installs, then symlinks the main checkout's env files in. Setup is running while
`kill -0 "$(cat .t3/setup-running)"` succeeds: poll that, and run no `bun install` of your own.
`bun run ready` does that wait for you, and re-runs setup when it never ran, failed, or a
checkout changed the lockfile — run it first in any worktree. Never edit an env file that is a
symlink: it is the main checkout's.

**Always `bun run test`, never `bun test`** — the bare form runs Bun's own runner over Vitest
files. Anything that spends money (`--real`, `test:integration`) needs the user's approval first.
A lefthook pre-commit hook runs `check:changed --staged`, and CI runs the full gates
on every push; fix the cause, never `--no-verify`. `harbor/` is Python and has its own gates,
`bun run lint:py` and `bun run test:py` (need `uv`).

## Definition of done

**Nothing is complete until all five hold.**

1. **Gates pass** — `bun run test`, `bun run typecheck`, `bun run lint`, read from real output.
2. **Anything that guards is seen to fail.** Break what a check protects, watch it catch the
   breakage, revert. A check never observed failing is not known to work.
3. **Integration review.** Is the new code inside *every* gate — typecheck, lint, a collected test
   project (`vitest list --project <name>`)? Does a hook, CI, glob or `test/architecture.ts` need to
   learn it exists? Do this file and the docs it points to still describe reality?
4. **The task's own "Done when"** is met literally — often stricter than "tests pass".
5. **Tree clean and committed.**

## Conventions

- **TypeScript strict.** No `any`; no non-null `!` outside tests.
- **Zod at every boundary** — env, HTTP bodies, WebSocket frames, persisted events. Infer types
  from schemas; never hand-write one beside its schema.
- **Typed result objects for expected failures**; throw only for programmer error.
- **No barrel files.** Import the specific module (`@nap/shared/version`).
- **Every exported function gets a test first**, watched failing for the right reason.
- **Read a library's installed types before writing against it** — `node_modules/<pkg>/**/*.d.ts`,
  not memory.
- **An env key becomes required in the change that first reads it**, never before.
- **Comments explain why, to a reader who has never seen the plan.** No task IDs in `src`
  (enforced by `test/comments.ts`); cite a doc section or say the reason.
- **Never assert on model prose** — assert on tool calls, events and their order, and files.

## Architecture rules

Full detail, and the component ownership table, in `docs/architecture.md`.

- **Dependency direction, enforced by `test/architecture.ts`:** `runtime` → {`context`, `agent`,
  `sandbox`, `storage`, `capture`, `db`, `verify`} → `shared`. `loadgen` sits beside `shared`.
  Playwright belongs to `apps/verify-nap` alone, never to anything that ships. A new workspace
  package fails the test until it is added to the rule table there.
- **`apps/api` is three processes from one image** — `index.ts` serves, `worker.ts` executes turns,
  `reaper.ts` sweeps (exactly one) — all composed once by `bootNap` in `src/boot.ts`.
- **Tools run in the sandbox, never on the API host.** The tool set is declared in
  `packages/agent/src/tools/definitions.ts` and chosen per turn by `toolset.ts`; `TOOL_NAMES` is only
  ever added to. `computer` is offered only to image-capable models when a desktop is composed.
- **Event store before event bus**: append durably, then fan out.

## Gotchas

For the area you are about to touch, list its rules with `bun run gotchas <area>` (the file's
name: `web`, `api`…), then read the ones that touch your change in full with
`bun run gotchas <area> <n|word>...`. Nothing loads them for you.

| Touching… | Read |
|---|---|
| package layout, imports, `bun`, turbo, Biome, Next config | `docs/gotchas/workspace.md` |
| types, schemas, the event contract, env parsing | `docs/gotchas/contracts.md` |
| `packages/agent`, prompts, caching, streaming, OpenRouter, cost | `docs/gotchas/model.md` |
| `packages/sandbox`, `packages/storage`, snapshots, the desktop, the reaper | `docs/gotchas/sandbox.md` |
| `apps/api` — routes, auth, limits, logging, the queue and leases, the three entrypoints | `docs/gotchas/api.md` |
| `apps/web` — components, the landing page, browser checks | `docs/gotchas/web.md` |
| writing tests, fakes, mutation checks | `docs/gotchas/testing.md` |
| load testing or the kind clusters (frozen) | `docs/scaling-baseline.md`, "Gotchas from running the ramp" |

## Session protocol

V1's task list is frozen in `docs/PLAN.md` §4, its log in the archive tag. Work since is GitHub issues in
`mangit955/nap` — a wayfinder map with child tickets and native dependencies
(`docs/agents/issue-tracker.md`).

**Starting:** `git status` and `git log --oneline -10`; run the frontier query (the map's open
children with no open blocker and no assignee, first in map order); main's last CI run must be
green (`gh run list --branch main --limit 1`) — CI runs the full suite, so a local `bun run test`
here repeats it; list the gotchas for the area; claim the issue
(`gh issue edit <n> --add-assignee @me`) as the session's first write. While working, run
`bun run check:changed`; run `bun run test` once, before the PR.

**Finishing:** `bun run test` and `bun run typecheck` pass; commit `feat(<scope>): <summary>` with
its tests — no task IDs in subjects, `Closes #<n>` in the body; close the issue with a comment on
anything surprising and add a pointer to the map's Decisions-so-far.

**Stopping mid-task:** commit `wip(<scope>): <what's left>`, comment the next step on the issue,
keep the assignee. **Never end a session with uncommitted work or without that comment** — the
commit and the comment together are the handoff.

## Agent skills

| Skill | What it covers | See |
|---|---|---|
| Issue tracker | GitHub issues via `gh` | `docs/agents/issue-tracker.md` |
| Triage labels | The five canonical roles | `docs/agents/triage-labels.md` |
| Domain docs | `CONTEXT.md` and `docs/adr/` | `docs/agents/domain.md` |
