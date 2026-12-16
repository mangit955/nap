# Commands

Every script this repository runs, with what it needs and what it costs. `AGENTS.md` lists the
everyday ones; this is the rest. **Always `bun run test`, never `bun test`** — `test` is a Bun
built-in that runs Bun's own runner over Vitest files and reports nonsense.

Load testing and the Kubernetes clusters are **frozen**: the code and reports stay
(`docs/scaling-*.md`, `infra/k8s/`, `packages/loadgen`) and the commands below still work, but
nothing is being built on them. NapBench, the homemade benchmark, is retired: its code is at tag
`napbench-v1` and its write-ups are `docs/napbench-*.md` and [`docs/NAPBENCH.md`](https://github.com/mangit955/nap/blob/pre-slim-2026-12/docs/NAPBENCH.md)
(archived at tag `pre-slim-2026-12`).

```bash
bun run test              # unit + type + web + db + computer suites — deterministic and free; db needs Docker
bun run test:fast         # unit + type + web — the Docker-free inner loop
bun run check:changed     # Biome, typecheck of the changed packages and their dependents, every node test
                          # in the changed packages plus test/, the tests elsewhere that import or name a
                          # changed file, and the Python gates if Python changed — against the merge base
                          # with origin/main, uncommitted and untracked files included; free. <ref> picks
                          # another base, --staged is the pre-commit hook. Component tests (.test.tsx) run
                          # by import only; tests that read another package's files without naming them
                          # are listed in scripts/check-changed.ts. A changed setup file runs its project;
                          # biome.json runs Biome over the repo. db tests run only when Docker is up; a
                          # computer suite only when it, its namesake, or a file it reads changed. CI
                          # still runs everything
bun run test:integration [<file>...]  # needs something external. Run it before merging a PR
                          # that changes what an integration suite covers, passing only those
                          # files; each file's doc comment or `describe` says what it covers. A
                          # path matching no test, or a suite that skips (the Docker one needs
                          # NAP_RUN_LOCAL_DOCKER_INTEGRATION=1), still exits 0, so check the
                          # selected tests ran and passed. Most of it is real E2B + real model
                          # calls and costs money — but not all: the browser suites are free.
                          # Two need only a Chrome at NAP_CHROME_PATH; the computer-local one also
                          # needs NAP_COMPUTER_LOCAL_MANIFEST (below). Each skips without them.
bun run ready             # waits for a worktree setup still running, then runs it once more (quick
                          # when nothing changed) so node_modules matches this commit's lockfile. Run
                          # it first in a fresh worktree or after checking out another commit. Free
bun scripts/setup-worktree.ts     # sets up a git worktree: bun install, then symlinks the main
                          # checkout's env files in; writes .t3/setup-{running,done,failed}. T3 Code
                          # runs it on worktree creation (t3.json). Free; safe to rerun anywhere
bun scripts/model-catalog-snapshot.ts  # rewrites the catalog snapshot the API starts from, from
                                  # OpenRouter's public catalog — free, no key. Commit the result
bun run harness "<prompt>"        # one turn, printing the event stream — fakes, free, no network
bun run harness --plan "<prompt>" # the same turn in plan mode, ending on a proposed plan — fakes, free
                          # add --approve to approve it and run the turn that builds it (ADR-0025)
bun run harness --steer="<message>" "<prompt>"  # sends a message mid-turn; it is read at the next
                          # step boundary (ADR-0028) — fakes, free
bun run harness --real "<prompt>" # the same turn against real E2B + a real model; this spends money
bun run harness --real --model=anthropic/claude-opus-5 "<prompt>"  # the demo model, ~20x the cost
NAP_PLATFORM=anthropic NAP_MODEL_BASE_URL=http://localhost:11434 ANTHROPIC_API_KEY=ollama \
  bun run harness --real --platform=anthropic --model=qwen3.5:9b --effort=low "<prompt>"
                          # the same turn on a local Ollama: free model, but E2B still bills the
                          # sandbox. The API reads NAP_MODEL_BASE_URL too; the computer-use
                          # scripts do not
bun run computer:reliability       # "Test the app" against three correct apps, 10 runs each, on the local
                          # Docker desktop at 2 GiB — scripted model, free; needs Docker. Evidence lands
                          # in computer-reliability-results/. --model=<image model> uses a real one;
                          # anything not :free also needs --allow-spend --max-spend=<usd>, and spends
                          # money. See docs/computer-use-reliability.md
                          # --e2b[=<template>] runs each test on a real E2B machine (needs
                          # --allow-spend --max-spend=<usd>); summary.json's `timing` gives the medians that
                          # docs/computer-use.md quotes
bun run gotchas <area> [<n|word>...]  # lists docs/gotchas/<area>.md's rules, numbered; with
                          # numbers or words, prints those bullets in full. Free
bun run ws:smoke          # drives /ws over a real Bun socket — fakes, free, no database
bun run verify-nap:up     # the real web app, API, Postgres and queue on a scripted model, an in-memory
                          # sandbox and a headless Chrome, for driving a UI change like a user — free;
                          # needs Docker and Chrome. --port=<base> runs a second beside it;
                          # --production serves a `next build` instead of `next dev` (minutes slower
                          # to start; the only way to time navigation, which prefetches only in production)
bun run verify-nap ready  # blocks until a starting fixture answers, then runs doctor; fails at once when
                          # none is starting. Use it instead of sleeping on the 1–3 minute first start
bun run verify-nap <cmd>  # drives that Chrome by role and accessible name, and saves screenshots as
                          # evidence: doctor, signin, click, fill, wait, shot, stop… See .agents/skills/verify-nap
bun run verify-nap diff <before.png> <after.png>  # changed pixels, their bounding box, and a
                          # <after>.diff.png with the change in red. Needs no fixture; free
bun run pr-assets <topic> <file>...  # pushes screenshots or recordings to a `pr-assets/<topic>` branch
                          # (no history shared with main) and prints Markdown image links pinned
                          # to that commit, for a PR body. Never commit proof under docs/. Free
bun run verify-nap:frame-check  # on that run, after signin: dashboard ↔ project moves keep one sidebar node,
                          # no frame loading state and no session-list read; a sidebar pushState moves
                          # the router, back/forward/reload follow. Run it when `next` is bumped
NAP_COMPUTER_LOCAL_MANIFEST=<run-dir>/run.json NAP_CHROME_PATH=<chrome> NAP_INTEGRATION=1 \
  bunx vitest run --project integration apps/verify-nap/src/computer-local.integration.test.ts
                          # drives a running `bun run computer:local` in Chrome: desktop, test, fix and
                          # recording — free, never starts E2B or calls a model; skips without both
                          # variables. See docs/research/computer-local-app at tag pre-slim-2026-12
bun run loadgen           # scripted users against the composed API — fakes, free; needs Docker
bun run loadgen --users=25        # that many at once, latencies calibrated from a funded run
bun run loadgen:ramp      # the k6 ramp to 100 concurrent turns — fakes, free; needs Docker and k6
                          # ~20 minutes. --profile=smoke (3m), extended (to 400), saturate (to
                          # 1200), realism. Exits non-zero when no degradation was found — see §23
                          # Results land in napload-results/; see docs/scaling-baseline.md
infra/k8s/proof/run.sh    # the three processes on a kind cluster, at API 3 / workers 2 / reaper 1 —
                          # fakes, free; needs Docker and kind, and takes several minutes. Checks the
                          # three claims a manifest cannot make: a turn crossing pods, a cancel
                          # crossing pods well inside a renewal, and a rolling restart losing no
                          # events. `--down` deletes the cluster. See infra/k8s
caffeinate -dimsu infra/k8s/load/run.sh   # the same ramp, against a cluster with the autoscalers running — fakes,
                          # free; needs Docker, kind and k6, and installs KEDA, metrics-server and a
                          # Prometheus so both autoscalers have something to read. ~40 minutes for the
                          # headline profile. --profile=smoke (3m), realism. --down deletes it.
                          # `caffeinate` because a host that sleeps mid-ramp still passes — GOTCHAS.
                          # Results land in napload-results/; see docs/scaling-cluster.md
bun run loadgen:teardown --older-than-minutes=60   # what it would delete: the demo identities a
                          # deployed run left behind, and the sandboxes they still name. Reports and
                          # exits; --confirm is what deletes. DATABASE_URL says which deployment, and
                          # this cannot tell a load run's identity from a real visitor's — read the
                          # script before pointing it at anything shared
uv run --directory harbor --extra harbor harbor run -d terminal-bench/terminal-bench-2-1 \
  -i terminal-bench/<task> -a nap_harbor.agent:NapAgent -m <openrouter-id> -n 1 -o <jobs-dir>
                          # Nap's agent on Terminal-Bench 2.1 tasks, inside each task's own
                          # container, scored by the task's hidden tests. Free on a `:free` model
                          # (a paid one is refused without NAP_HARBOR_FLAGS=--spend), but each
                          # step is one to three requests against that model's daily quota.
                          # Needs Docker.
                          # See harbor/README.md
uv run --directory harbor python -m nap_harbor.task_sets <dev|test|compare>
                          # the -i flags of a locked task set, for the command above — free
uv run --directory harbor python -m nap_harbor.shards <set> <trials-at-once> [<shard>] [--only <tasks>]
                          # how the Benchmark workflow splits a set across runners: the shard
                          # numbers, or one shard's -i flags; --only, just those tasks of the set
                          # — free. harbor/README.md, "The compare set runs as shards"
bun run packages/runtime/scripts/harbor-report.ts <jobs-dir>/<job-name>
                          # report.md and report.json for one Terminal-Bench job: pass rate and
                          # its interval, claimed done against the tests and done-precision,
                          # cost, failures by kind — free, reads files only. Reads Nap's, Codex's
                          # or Claude Code's trials. The Benchmark workflow runs both on GitHub,
                          # manually; harbor/README.md, "Scoring a task set"
bun run packages/runtime/scripts/harbor-merge.ts <set-file> <out-dir> <shard-job-dir>...
                          # one job directory from a split set's shards, every task planned once,
                          # for the two scripts around it — free, reads and copies files only
bun run packages/runtime/scripts/harbor-combine.ts <original-job> <rerun-job> <out-dir>
                          # a run with the trials the provider cut off replaced by a rerun's, and
                          # its report — free, reads and copies files only. harbor/README.md,
                          # "Rerunning what the provider cut off"
bun run packages/runtime/scripts/harbor-compare.ts <job-a> <job-b> <out-dir>
                          # comparison.md and .json: two agents' jobs on the same tasks, side by
                          # side and task by task — free, reads files only. harbor/README.md,
                          # "Comparing agents"
uv run --directory harbor --extra harbor python -m nap_harbor.atif <job-dir> [--overwrite]
                          # agent/trajectory.json (ATIF) for each Nap trial of a job run before
                          # trials wrote it — free, reads and writes files only
uv run --directory harbor --extra harbor harbor upload <job-dir>
                          # the job to Harbor Hub, private unless --public: publishes, so ask
                          # first. harbor/README.md, "Transcripts on Harbor Hub"
bun run lint:py           # ruff over harbor/ — the Python no other gate here can see. Needs uv
bun run test:py           # pytest over harbor/ — no evaluation framework required. Needs uv
bun run typecheck         # turbo: tsc --noEmit per workspace, then a root pass for test/ + configs
bun run lint              # biome check
bun run format            # biome check --write — Biome owns formatting, don't hand-format
bun run build             # turbo build
bun run dev               # turbo dev — api on :3001, web on :3000; copy apps/api/.env.example to .env first
bun run dev:worker        # the second process: claims queued turns and serves nothing. Same database,
                          # same .env; it refuses to boot if the settings are wrong — docs/DEPLOY.md
bun run dev:reaper        # the third: sweeps idle projects, reconciles capacity and closes out
                          # interrupted turns; with a GitHub App configured it also works the
                          # webhook inbox and refreshes stale pull requests. Serves and claims
                          # nothing; exactly one, ever. It
                          # refuses to boot on the wrong settings for the reason the worker does
```

## Tools on the machine

Beyond `bun`, Docker, `gh` and `uv`, these help and are installed on the main Mac
(`brew install ast-grep hyperfine libpq`, `npm i -g vercel`). Nothing in the repo requires them,
so a machine without one only loses the shortcut:

- `ast-grep` (`sg`) — search and rewrite by syntax tree, for a refactor or a guard that `rg` would
  match too loosely.
- `hyperfine` — the same command on base and head, timed with warm-ups, for a performance claim.
- `psql` — a shell on the `verify-nap` or `bun run dev` Postgres.
- `vercel` and `render` — production logs and deploys. Read only, unless the user says otherwise.

## The Python under `harbor/`

**`harbor/` is Python, and none of those three can see it.** Biome does not read it, `tsc` cannot, vitest collects nothing from it — the exact shape of the mistake the definition of done was written after. Its gates are `bun run lint:py` (ruff) and `bun run test:py` (pytest): lefthook runs both on any commit touching a `*.py`, and CI runs them unconditionally in a job of their own. Editing that directory therefore needs [`uv`](https://docs.astral.sh/uv/) installed; nothing else in the repo does. The claims that span both languages are guarded so that neither toolchain alone misses a drift, by example files both sides' tests read (listed in `harbor/README.md`, "Gates").
