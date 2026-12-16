<div align="center">

<a href="https://nap-tawny.vercel.app">
  <img src="apps/web/src/app/icon.svg" alt="nap" width="72" height="72">
</a>

<h1>nap</h1>

<p><strong>Describe an app. Then go take a nap.</strong></p>

<p>
  The open-source cloud coding agent that hands back a <em>verified</em> commit,<br>
  not a claim that it's done.
</p>

<p>
  <a href="https://nap-tawny.vercel.app"><strong>Try it</strong></a> ·
  <a href="https://nap-tawny.vercel.app/replay/reading-list">Watch a session</a> ·
  <a href="https://nap-tawny.vercel.app/docs">Docs</a> ·
  <a href="https://nap-tawny.vercel.app/docs/architecture">Architecture</a> ·
  <a href="docs/adr">Decisions</a>
</p>

<p>
  <a href="https://github.com/mangit955/nap/actions/workflows/ci.yml"><img src="https://github.com/mangit955/nap/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/TypeScript-strict-3178c6.svg" alt="TypeScript strict">
  <img src="https://img.shields.io/badge/runtime-Bun-f9f1e1.svg" alt="Bun">
  <a href="https://hub.xerj.org/contributors/mangit955"><img src="https://hub.xerj.org/contributors/mangit955/badge.svg" alt="XERJ Corpus Hub contributor"></a>
</p>

<img src="docs/media/desktop-hero.png" alt="The nap landing page: the headline 'Describe an app. Then go take a nap.' above the workspace, with a session list on the left, a chat that finished a four-step plan in the middle, and the app it built beside the diff on the right" width="900">

</div>

---

You describe a change in chat, for a brand-new app or for a GitHub repository you connect. An agent
works on it in **its own cloud machine**, with files, a terminal and a desktop whose browser it can
see and click. Before it calls the work done, nap **runs the project's own checks** and fixes what
fails. It can **test the running app and record the video**, and on a connected repository it has
**a second model review** the change and opens **a draft pull request**.

Close the tab while it works. The job runs on a server-side queue, not in your browser, and the
session is waiting when you come back.

> A model saying "done" is a claim. A passing checkpoint is evidence.

## Table of contents

- [See it work](#see-it-work)
- [Features](#features)
- [How it works](#how-it-works)
- [Quickstart](#quickstart)
- [Run the full app locally](#run-the-full-app-locally)
- [Self-hosting](#self-hosting)
- [Evidence, with scope](#evidence-with-scope)
- [Architecture](#architecture)
- [Repository map](#repository-map)
- [What nap does not do yet](#what-nap-does-not-do-yet)
- [Contributing](#contributing)
- [License](#license)

## See it work

<a href="https://cdn.jsdelivr.net/gh/mangit955/nap@main/docs/media/nap-launch-film.mp4">
  <img src="docs/media/launch-film-poster.jpg" alt="The nap launch film's end card, 'Step away. Come back to a verified commit.', with a play button. Click to watch the 31-second film with voiceover" width="760">
</a>

**The 31-second launch film**, with voiceover: describe a change, nap works in its own machine, runs
your checks, and you review what it did.

**No account needed.** [Watch a recorded session](https://nap-tawny.vercel.app/replay/reading-list)
play back inside nap's own workspace, ending in the app it built. Nothing runs while you watch, so it
costs nothing.

**On a real repository.** Production nap took one task for a public GitHub repository and returned
[a reviewed draft pull request](https://github.com/mangit955/tab-split/pull/1). It ran the project's
checks, had a separate model review the change, then tested the running app in its own browser and
recorded the test, for one to two cents of model spend. The
[write-up](docs/napbench-production-loop.md) covers the run, the two bugs it found and its limits.

## Features

### Builds in a machine of its own

- **An isolated cloud sandbox per project.** The agent reads, edits, patches and runs commands in an
  [E2B](https://e2b.dev) sandbox, never on the server. Long-running commands run as background
  shells it can read, type into and stop.
- **A live preview while it works.** The project's dev server is exposed in the workspace's right
  panel beside a file viewer and a diff of every change, so you watch the app take shape.
- **New apps or existing code.** Start from a blank project or from a GitHub repository; the agent
  installs and runs it in the same machine, and serves a preview when the project has one.

### Verifies instead of trusting

- **Commits and checkpoints are different things.** Every turn that changes files makes a commit.
  Only a commit that passes the project's discovered checks (typecheck, tests, build) becomes a
  **checkpoint**, nap's last known-good state.
- **Bounded repair.** A failed check opens another turn with the real failure output in its
  context. The repair budget has a hard limit, so a broken project cannot loop forever.

### Tests the app like a person would

- **A desktop with Chrome.** On a model that can read images, the agent gets a desktop pointed at
  the project's dev server, and can see and click the real app.
- **"Test the app."** One click states each expectation before acting, drives the app, and returns
  pass or fail per expectation with **a video recording** you can scrub through. When something
  fails, it offers a fix and waits for you to say yes.

<img src="docs/media/test-cards.png" alt="Two test-result cards for a tip calculator, one with three passed expectations and one with a failed expectation and a Fix it button, each beside a video thumbnail of the recorded test" width="760">

### Works on your GitHub repositories

- **Connect a repo, get a pull request.** Install the GitHub App, pick a repository from the
  composer, and each job works on its own `nap/<job-id>` branch. A verified job can be published as
  a **draft pull request**, automatically if you chose that for the repository.
- **A reviewer that has to prove it.** After the checks pass, a second model reviews the work
  against what you asked by running commands. A problem it *proves* sends the agent back; what it
  only suspects is written into the pull request's description for you to judge.
- **The pull request talks back.** Failed CI checks and `/nap <instruction>` comments from you
  become feedback, and the one you approve starts the next job.
- **Per-repository settings.** Branch, setup and preview commands, and whether to publish a draft
  pull request.

### Steer it, plan with it, teach it

- **Plan mode.** Ask for a plan instead of a build. The agent may read and search but not write,
  and ends on a proposed plan. Your next message approves or changes it.
- **Steering.** Send a message while a turn is running and it joins that turn at its next step,
  without cancelling the work in flight.
- **Questions.** When the agent is genuinely blocked, it ends its turn on a multiple-choice question
  instead of guessing.
- **Repository skills.** A folder in your project holding a `SKILL.md` teaches the agent a
  procedure. Skills are listed every turn and loaded only when needed.
- **Images and media.** Attach screenshots or mockups to a prompt.

### Picks the model, on your key

- **Model lines, not model IDs.** Choose a family (OpenAI, Anthropic or Meta lines through
  [OpenRouter](https://openrouter.ai)) and an effort level. Each turn runs that line's newest
  version that passes nap's capability checks, so new releases arrive without a deploy.
- **Bring your own key.** Add your own OpenRouter or Anthropic key in Settings. Self-hosters can
  also point the deployment's own turns at a local model through [Ollama](https://ollama.com) for
  $0 runs.
- **Helpers.** On a repository, a turn can hand one self-contained task, such as a wide search, to
  a helper loop with its own context, and keep its own context for the decisions.
- **A context meter.** The composer shows how full the model's context is, and `/compact`
  summarises on demand.

### Keeps working when you don't

- **Durable jobs.** A turn is admitted to a Postgres queue and executed by a separate worker.
  Closing the tab, losing Wi-Fi or redeploying the API does not cancel the work.
- **Gap-free live streaming.** Events are appended to a log before they are published. A reconnect
  asks for everything after its last sequence number, so the transcript never duplicates or skips.
- **Long sessions stay coherent.** Older conversation is compacted into a summary, while what it
  replaced stays searchable in the sandbox.
- **Idle projects are put away.** nap snapshots the repository and destroys the idle sandbox.
  Opening the project later shows its last state and starts nothing; it wakes when you send a
  message or press Resume, reusing an exact-match dependency archive instead of a fresh install.

### A workspace built for many sessions

- **An inbox for agents.** Pin, snooze, settle, archive, filter and drag sessions between
  sections. Turn on auto-settle and finished sessions settle after a set number of days or when
  their pull request merges; a settled session comes back when new work arrives. A session that finishes out of sight raises a notice and keeps an unread dot.
- **⌘K command palette**, a turn minimap down the chat's edge for jumping between turns, and
  model-written session titles.

## How it works

```text
prompt ──► API ──► durable job (Postgres queue) ──► worker
                                                      │
                                                      ▼
                         ┌──────────────────► agent in sandbox ──► commit
                         │                                           │
                  bounded repair turn,                         project checks
                  with the failure output                     ┌──────┴──────┐
                         └──────────────────────────────── fail            pass
                                                                             │
                                                   ┌─────────────────────────┴─────┐
                                                new app                   connected repository
                                                   │                               │
                                                   ▼                     reviewer runs commands
                                              checkpoint                  ┌────────┴────────┐
                                                                   proves a problem   nothing proven
                                                                          │                 │
                                                                  back to the agent    checkpoint
                                                                                            │
                                                                                         draft PR
```

The job and its transcript come from **one append-only event log**, so there is one answer to what
happened, what was verified and where to continue. The event model, job lifecycle and verification
rules are in the [technical docs](https://nap-tawny.vercel.app/docs/verification).

## Quickstart

No accounts, API keys, Docker or network needed: the runtime ships with fakes for every external
service, so the core loop runs locally for free.

```bash
git clone https://github.com/mangit955/nap.git && cd nap
bun install
bun run harness "build a todo list"   # one complete turn against a fake model and sandbox
bun run ws:smoke                      # drives the WebSocket path over a real socket
bun run test:fast                     # unit, type and web suites, no Docker
```

The harness prints the event stream for a whole turn: tool calls, the commit, the checks and the
verdict.

To see the real web app on the same fakes, with Docker running:

```bash
bun run verify-nap:up                 # the real web app on a fake model and sandbox, $0
bun run computer:local                # the whole app on a local Docker desktop, scripted model, $0
```

## Run the full app locally

You need [Bun](https://bun.sh), Docker, an [E2B](https://e2b.dev) key, an
[OpenRouter](https://openrouter.ai) key (or another provider, see `.env.example`) and a Cloudflare
R2 bucket for snapshots.

```bash
bun install
docker compose -f infra/docker-compose.yml up -d
cp apps/api/.env.example apps/api/.env   # fill in the required values; each one is documented
```

For a local worker setup, also set `NAP_EVENT_BUS=postgres`. The API validates its configuration at
startup, and production refuses configurations that would make sign-in depend on third-party
cookies ([why](docs/DEPLOY.md#one-site-for-both-halves)).

Start each process in its own terminal:

```bash
bun run db:migrate
bun run dev          # web on http://localhost:3000, API on http://localhost:3001
bun run dev:worker   # claims queued turns and runs them; required for a turn to execute
bun run dev:reaper   # optional locally; puts idle projects away
```

Open [localhost:3000](http://localhost:3000), describe an app and watch it work.

> [!WARNING]
> Every real turn calls a model and starts a sandbox, and both cost money. Use the fake harness for
> free runs, and `bun run harness --real "<prompt>"` only when you mean to spend.

## Self-hosting

nap is three processes built from one image, plus a Next.js web app:

| Process | Command | Job |
|---|---|---|
| API | `apps/api/src/index.ts` | HTTP, WebSockets, auth, admission |
| Worker | `apps/api/src/worker.ts` | Claims queued turns and runs the agent |
| Reaper | `apps/api/src/reaper.ts` | Exactly one: puts idle projects away, reconciles capacity, closes orphaned turns, auto-settles sessions for owners who turned it on |
| Web | `apps/web` | The Next.js interface |

The public deployment runs the three processes on [Render](https://render.com) and the web app on
[Vercel](https://vercel.com), with Postgres, E2B and R2. [`docs/DEPLOY.md`](docs/DEPLOY.md) walks
through a first deployment, the environment, OAuth callbacks, the GitHub App, and what each process
scales and drains on.

## Evidence, with scope

These are historical measurements, not a promise about every deployment. Each links to its full
report, including what it did not show.

| Result | Measurement |
|---|---:|
| Concurrent turns in the latest cluster load test | **100** |
| Turns completed in that run | **2,422** |
| Job, turn and verification completion | **100%** |
| Sequence gaps and duplicate events | **0** |
| Event delivery at 100 concurrent turns | **20 ms p95** |
| Terminal-Bench 2.1 tasks passed by nap and by Codex CLI on the same model (a statistical tie) | **56 and 53 of 79** |
| False final "done" claims on Terminal-Bench 2.1, without → with the reviewer | **15 in 24 → 5 in 19** |
| Fast local suite (`bun run test:fast`) at this revision | **7,645 passing tests in 504 files** |

- **Load.** The cluster run (24 August 2026, with 231 mid-turn reconnects) used fake model and
  sandbox providers, so it measured nap's queue, event log, workers and WebSocket path, not model or
  sandbox capacity. See the [cluster report](https://github.com/mangit955/nap/blob/pre-slim-2026-12/docs/scaling-cluster.md) and the
  [single-process baseline](https://github.com/mangit955/nap/blob/pre-slim-2026-12/docs/scaling-baseline.md), both archived at tag `pre-slim-2026-12`.
- **Against Codex.** On 79 Terminal-Bench 2.1 tasks, run once each on `openai/gpt-6-luna`, nap
  passed 56 and OpenAI's Codex CLI 53. That is a statistical tie, and nap cost about twice as much
  a task. It is a self-run comparison, not an official leaderboard entry. The
  [write-up](docs/napbench-terminal-bench-compare.md) has every run behind it, including one the
  provider cut short, and where nap fell down. Every step both agents took is public on Harbor Hub:
  [nap](https://hub.harborframework.com/jobs/581336da-cc46-4600-8b88-45b52fe637d5) (and its
  [rerun](https://hub.harborframework.com/jobs/dde6b83d-7fd1-4192-8a9b-565851a8764a)),
  [Codex CLI](https://hub.harborframework.com/jobs/39260511-b509-4194-90de-7c6aaf0c07ed).
- **The reviewer.** On 25 locked Terminal-Bench 2.1 tasks, when nap said "done" the hidden tests
  agreed about three times in four with the reviewer, up from three in eight without it. The pass
  rate did not measurably move (24% across two baselines, 29% across three runs with the reviewer,
  inside the noise). See the [baseline](docs/napbench-terminal-bench-baseline.md) and the
  [reviewer measurement](docs/napbench-terminal-bench-reviewer.md); how it is measured is in
  [`harbor/README.md`](harbor/README.md).
- **Verification.** Twelve real runs for $0.15 in total found and fixed a real verifier blind spot,
  but were too few to claim a score improvement. See the
  [first measurement](docs/napbench-verification-measurement.md) and the
  [re-measurement](docs/napbench-luna-remeasurement.md).

## Architecture

```text
Browser
   │ HTTP + WebSocket
   ▼
API process ──► Postgres queue ──► Worker process ──► Runtime ──► E2B sandbox
   ▲                  │                  │               │        (files, terminal,
   └──── event log ◄──┴──────────────────┴───────────────┘         desktop + Chrome)

Reaper process: snapshots idle projects to R2, reconciles capacity, closes orphaned turns.
```

The API admits work, the worker executes it and the reaper cleans up. They share one composition
but scale and drain independently. Dependencies point one way, `runtime` → its components →
`shared`, and a test enforces it. The [architecture docs](https://nap-tawny.vercel.app/docs/architecture)
explain the boundaries and invariants; the [ADRs](docs/adr) record the decisions that are
expensive to reverse.

**Built with** TypeScript, [Bun](https://bun.sh), [Hono](https://hono.dev),
[Next.js](https://nextjs.org) with React Compiler, Postgres, [E2B](https://e2b.dev),
[OpenRouter](https://openrouter.ai), Cloudflare R2, Zod, Vitest and Biome.

## Repository map

| Path | Role |
|---|---|
| [`apps/web`](apps/web) | Next.js interface: dashboard, chat, preview, files, diffs, recordings, and the public docs |
| [`apps/api`](apps/api) | Hono API, WebSocket streaming, auth, GitHub, admission, and the worker and reaper processes |
| [`apps/verify-nap`](apps/verify-nap) | Drives a real Chrome against a local nap to prove a UI change |
| [`packages/runtime`](packages/runtime) | Turn lifecycle, jobs, commits, verification, review, checkpoints and continuation |
| [`packages/agent`](packages/agent) | The model loop, its sandbox-backed tools, plan mode, skills and helpers |
| [`packages/context`](packages/context) | Prompt assembly, token budgets, truncation and compaction |
| [`packages/sandbox`](packages/sandbox) | Sandbox, filesystem, command, preview and desktop ports, plus the E2B adapter |
| [`packages/capture`](packages/capture) | Page screenshots from a headless Chrome |
| [`packages/db`](packages/db) | Postgres schema, event store, queue and migrations |
| [`packages/storage`](packages/storage) | R2 storage: snapshots, dependency archives, screenshots and recordings |
| [`packages/verify`](packages/verify) | Discovering and running a project's checks |
| [`packages/shared`](packages/shared) | Event contract, schemas, pricing and model lines shared by everything |
| [`harbor`](harbor) | Python adapter that runs nap's agent on Terminal-Bench under Harbor |
| [`infra`](infra) | Local Docker services, and the frozen Kubernetes manifests |

## What nap does not do yet

nap is deliberately focused. These have extension points in the code but are not built:

- No editor or terminal for *you* in the web app. You read files and diffs; the agent edits.
- No multi-agent orchestration beyond the helper model a turn can hand one task to.
- No built-in billing. On the hosted app, turns run on your own model key.
- User sandboxes run on E2B, not on your own Kubernetes pods.
- Long-term memory across projects is an interface with a no-op implementation.

## Contributing

Issues and pull requests are welcome. Start with [`AGENTS.md`](AGENTS.md): it maps the repository,
lists the everyday commands and states what "done" means here. Before opening a pull request:

```bash
bun run test        # every TypeScript suite; the db suite needs Docker
bun run typecheck
bun run lint        # Biome; `bun run format` writes
```

Use `bun run test`, never `bun test`: the bare form runs Bun's own runner and skips the Vitest
projects. [`docs/gotchas/`](docs/gotchas/README.md) records the constraints that have caused real
failures, one file per area; read the one for the code you are touching. To report a vulnerability,
see [`SECURITY.md`](SECURITY.md).

## License

[MIT](LICENSE) © 2026 Manas Raghuwanshi
