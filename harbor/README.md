# Nap under Harbor

[Harbor](https://github.com/harbor-framework/harbor) runs agents against tasks in parallel, gives
each run a job directory, and reads a reward out of it afterwards. This directory holds
`nap_harbor`, which runs Nap's agent on public benchmarks such as Terminal-Bench 2.1: the agent
works inside the task's own machine, and the benchmark's hidden tests score it through Harbor's
verifier. [`docs/adr/0035`](../docs/adr/0035-a-public-benchmark-runs-the-agent-inside-the-task.md)
says why it is shaped that way.

A second adapter, `napbench_harbor`, ran the retired NapBench on the host
([`docs/adr/0014`](../docs/adr/0014-harbor-orchestrates-and-scores-nothing.md)). Its code is at the
tag `napbench-v1`.

```
harbor/
├── nap_harbor/
│   ├── channel.py   # answers the agent's commands with environment.exec; standard library only
│   ├── trial.py     # the entrypoint's command line and its result file; standard library only
│   ├── atif.py      # the trial's events as the ATIF trajectory.json Harbor Hub shows; standard library only
│   ├── agent.py     # the BaseAgent — starts the entrypoint and relays its channel
│   ├── apt.py       # repoints a retired Debian's security source before any agent's setup
│   ├── others.py    # Harbor's Codex and Claude Code adapters, run after that repair
│   ├── task_sets.py # prints a locked task set as Harbor's -i flags (dev, test, compare)
│   └── shards.py    # splits a set across the workflow's runners so each fits a hosted job
├── task-sets/       # the locked Terminal-Bench task sets, and each task's agent limit
└── tests/           # pytest, runnable with no evaluation framework installed
```

## Terminal-Bench

```bash
uv run --directory harbor --extra harbor harbor run \
  -d terminal-bench/terminal-bench-2-1 -i terminal-bench/regex-log -i terminal-bench/fix-git \
  -a nap_harbor.agent:NapAgent -m nvidia/nemotron-3-ultra-550b-a55b:free \
  -n 1 -o ~/.cache/nap-harbor/jobs
```

- `-m` is any OpenRouter model id. One without `:free` is refused unless `NAP_HARBOR_FLAGS`
  contains `--spend`, because it costs money.
- Harbor pulls each task's published image. Those are amd64-only, and Docker Desktop runs them
  under emulation on an arm64 Mac: slower, but the benchmark as published. `--force-build` builds
  each task from its Dockerfile instead, natively, but some no longer build: `fix-git`'s clones a
  GitHub repository that has since been deleted.
- `-i` picks tasks by namespaced name (`terminal-bench/<task>`, globs allowed);
  `harbor download terminal-bench/terminal-bench-2-1` fetches all 89 to read.
- `NAP_HARBOR_FLAGS` passes flags to the entrypoint, e.g. `--max-steps=15`, or `--review` to have
  Nap's reviewer check each claim of done (ADR-0036; the workflow's `review` input). A step is one
  model call, and a call the provider retries after a throttle or a failure is several requests, so
  a free model's quota, counted in requests, can go faster than the steps do. A reviewer's calls
  are requests too, on top of the agent's steps. `--time-limit` is passed for you: see below.
- Needs Docker, `bun install` done, and `OPENROUTER_API_KEY` in `apps/api/.env`.

For each trial, Harbor writes `<job>/<trial>/verifier/reward.txt` (1 or 0, from the task's hidden
tests) and `<trial>/result.json`, whose `agent_result.metadata` carries Nap's outcome,
`model_requests` (HTTP requests, retries included) and `model_steps` (the agent's model calls). In `<trial>/agent/`:

| File | Written by |
|---|---|
| `instruction.md` | The Python agent: the task's instruction, read by the entrypoint |
| `trajectory.jsonl` | The entrypoint: every event of the turn, one per line |
| `nap-result.json` | The entrypoint: outcome, model requests and steps, token usage, wall time, the time limit the agent was told, and with `--review` each review (what it proved, its steps and tokens, whether it sent the agent back, and the files its commands wrote) and, in `unreviewed`, why the last claim of done reached the tests without a review that finished |
| `nap.log` | The entrypoint's stderr: the turn as it ran, one event per line |
| `trajectory.json` | The Python agent, after the turn: the two files above as an ATIF trajectory, the step-by-step transcript Harbor Hub shows for a trial (`nap_harbor/atif.py`) |

If Harbor gives up on a trial (its timeout, or an interrupt), the Python agent closes the
channel; the entrypoint stops its turn, still writes `nap-result.json`, and is killed if it has
not exited ten seconds later.

The agent runs as it would on any machine it owns for one task, not as it does in a person's
sandbox (ADR-0035, as amended). Its command guard runs with `machine: "task"`: it installs with
`apt-get` or `pip`, uses `ssh` and `curl`, and writes `/tmp` and the task's own `/app`, and it still
refuses what would end the machine (wiping `/` or a system directory, `dd`, `mkfs`, a fork bomb,
shutting down). Its prompt says the machine and the request are the task owner's, and to keep
going until the task's stated requirements are met. A long turn compacts as a product turn does.
On a model that takes images it can look at an image file on the machine (`view_image`), as Codex
can with its own `view_image`; a person's project turn is not offered it.

It is told how long it has. Harbor 0.26 tells only its own oracle agent the timeout, so
`agent.py` reads it from the trial running it (`harbor_time_limit`: the `timeout_sec` that
`Trial._run_agent_phase` hands `asyncio.wait_for`, which is the task's own limit after any
`--agent-timeout`, cap and multiplier) and passes it as `--time-limit`. The task prompt then says
how long the task has and the UTC time it ends, and to put a best-effort answer in place as soon as
it has one. A third of the way through, and again a fifth of the time before the end (at most five
minutes, and at least two, so a claim made then can still be reviewed), the agent is reminded of the deadline in its next request, and each reminder is recorded
in the trajectory as a `system.notice` (`packages/runtime/src/task-deadline.ts`). A review is
stopped, or not started, a minute before the end, so what its commands wrote is put back before
Harbor stops the trial; a claim made later than that goes to the tests unreviewed, and
`unreviewed` says `too_late`.
`tests/test_harbor_trial.py` runs a whole trial through `harbor trials start` and fails if the
number Nap records is not the one Harbor set. A Harbor without `Trial._run_agent_phase` fails at
import; one that no longer calls it from the agent's task logs a warning and tells Nap nothing.
Harbor is pinned below 0.27. A review's commands are bounded inside the machine to end when the
review must stop, since stopping a review only stops Nap waiting, and the restore waits out their
kill grace first.

It does not look up the task's answer. The prompt says not to look for the task's tests, solution
or answer online, and the guard refuses any command that names where the benchmark is published,
or names the benchmark and reaches the network, or installs or runs a package of the benchmark's
name (its `tb` CLI downloads tasks); see "Published answers" below. The rest of the internet stays
open.

### Scoring a task set

A score comes from a **locked task set**, never from tasks picked by hand. `task-sets/` holds the
dataset's 89 task ids and three sets drawn from them by `nap_harbor/task_sets.py` with a fixed seed:
**test** (25 tasks), which reported numbers come from and which nothing is ever tuned against,
**dev** (10 tasks, disjoint from test), where a change is tried first, and **compare** (the 79
tasks outside dev, test included), for scoring agents side by side. `tests/test_task_sets.py`
redraws all three and fails on a hand edit; a different draw is a new set and a new baseline.

```bash
uv run --directory harbor python -m nap_harbor.task_sets dev   # Harbor's -i flags for a set
uv run --directory harbor --extra harbor harbor run -d terminal-bench/terminal-bench-2-1 \
  $(uv run --directory harbor python -m nap_harbor.task_sets dev) \
  -a nap_harbor.agent:NapAgent -m nvidia/nemotron-3-ultra-550b-a55b:free -n 2 -o <jobs> --job-name <name>
bun run packages/runtime/scripts/harbor-report.ts <jobs>/<name>   # writes report.md and report.json
```

The report (counted by `packages/runtime/src/harbor-report.ts`, written out by
`harbor-report-markdown.ts` beside it) gives:

- **Pass rate** over every trial the job planned (its `lock.json`), with a harness error or a
  trial the job never finished counted as a failure, and its 95% Wilson interval. At 25 tasks
  that interval spans up to about 37 points (7 of 25 is 14% to 48%), so one run cannot tell
  apart two agents a few points apart.
- **Claimed done against the hidden tests**: a two-by-two of the agent's claim and the reward,
  over the trials it ran and the tests judged; a harness error, a missing result, a missing reward
  or an unfinished trial is left out and counted beside it. The claim is the run's ending: for Nap,
  `completed` means the agent stopped and handed back, which Nap shows as done ("Comparing agents"
  says what it is for the others). Its prose is not read, so a run that ends by saying it failed
  still counts as a claim. **Done-precision**, of the claims the share the tests agreed with, comes
  with its 95% Wilson interval.
- **Cost** from the agent's token counts priced by `@nap/shared/pricing`, a `:free` model at $0:
  an estimate, not a bill.
- **Failures by kind**: Harbor's timeout, a harness error, a trial that never finished, a
  provider cut-off (below), the step budget, a context still full after compaction, the model
  unreachable, a claim of done the tests refuted, and the rest.
- **Review**, for a run with `--review` only: how many claims were reviewed and sent back, how
  each sent-back trial ended, the reviewer's model calls and cost (inside the totals, never in the
  agent's steps), and any trial where a review's commands wrote files in the task's directory,
  which are put back from a copy taken before the review unless the directory was too large to
  copy, and every trial whose last claim reached the tests unreviewed, with why. The task table
  gains a "Reviews (sent back)" column.

The first scored run, on the test set with `openai/gpt-6-luna`, is written up in
[`docs/napbench-terminal-bench-baseline.md`](../docs/napbench-terminal-bench-baseline.md). The same tasks
with Nap's reviewer on, beside a second baseline, are in
[`docs/napbench-terminal-bench-reviewer.md`](../docs/napbench-terminal-bench-reviewer.md). Nap
against Codex CLI on the compare set is in
[`docs/napbench-terminal-bench-compare.md`](../docs/napbench-terminal-bench-compare.md).

`NAP_HARBOR_FLAGS=--scripted` runs a scripted model instead of OpenRouter: no key, no spend. It
checks the wiring end to end and nothing about the agent; its report says so.

**On GitHub.** The `Benchmark` workflow (`.github/workflows/benchmark.yml`) does the same on a
free x86 runner, where the task images run natively. It is manual only (Actions, Benchmark, Run
workflow) and takes the set, the agent (`nap`, `codex` or `claude-code`), the model, `spend`, the
concurrency, and for Nap `scripted`, `review` and `uncapped`. It reads the key
from the repository secret `BENCHMARK_OPENROUTER_API_KEY`, refuses a paid model without `spend`,
holds a free model to two trials at once (its quota is about 20 requests a minute), and uploads
the job directory with the report as an artifact. Harbor's output goes there rather than into the
log, to keep the log readable; both are public, as the repository is. A workflow can be dispatched only once it is on the default branch.

**The compare set runs as shards.** A hosted job is stopped at 360 minutes, and the compare set's
agent limits sum to 37 hours (43 tasks of 15 minutes up to one of 200), over 9 at four trials at
once. So `nap_harbor/shards.py` splits it across runners, each a four-core runner running
`concurrency` trials at once, at most four, the same per-trial resources as a dev run. Each shard is sized for
its worst case, every trial using its full agent limit plus 28 minutes (Harbor's 18-minute cap on
agent setup, and 10 for the machine starting and the tests running, which took under a minute and
a half on the dev run). Harbor starts a trial whenever a slot frees, in its own order, so the bound
used holds for any order: `(sum - longest) / concurrency + longest`. At four trials at once, six
shards keep it at 271 to 281 minutes; fewer at once makes more shards, not longer ones (ten at two,
sixteen at one), each under the 300 the split allows, and the run step is stopped at 330 so the report is
written even then. A verifier's own limit is not in the bound: `build-pov-ray`'s agent and verifier
limits are 200 minutes each, more than any hosted job runs, so no split could fit both in full.
The limits are in `task-sets/terminal-bench-2-1-limits.txt`, read from the dataset's `task.toml`
files (`python -m nap_harbor.shards --write-limits <dataset-dir>`); `tests/test_shards.py` fails
unless every task is in exactly one shard and every shard fits, at every concurrency. The 10-minute
allowance rests on one dev run's timings, so the worst case is every agent limit used in full, not
every verifier limit too. Dev and test run as one job, as
before.

Each shard uploads `terminal-bench-<run>-shard-<n>`, and a last job merges them
(`packages/runtime/scripts/harbor-merge.ts`) into one job directory, reported as one run and
uploaded as `terminal-bench-<run>`, the name an unsplit run has. The merge refuses a task planned
twice or outside the set; a task no shard planned, because its shard was lost, counts as a trial
that never finished, and the run shows red. A free model is refused on the compare set: its quota
would be shared by every shard at once.

### Rerunning what the provider cut off

A **provider cut-off** is a trial where the model provider refused the agent's calls on billing
grounds: the key's spending limit reached, or no credit left. The agent never got to try, so the
report counts it apart from the agent's own failures, beside the pass rate with the rate over the
trials the provider let run. It still counts as a failure in the headline rate, so a cut-short run
never reports a rate over fewer tasks than it planned. A cut-off is read from the harness's own
record of how the run ended, never from the model's text: Nap's `failure` in `nap-result.json`,
the `turn.failed` that ended a Codex run (or an `error` that was its last event), a Claude Code
result flagged `is_error`. A Nap failure whose reason is `billing_refused` is one outright. Every
other failure, Nap's from before that reason existed included, must match one of the providers'
billing refusals (`isBillingRefusalText` in `packages/shared/src/billing-refusal.ts`):
OpenRouter's "Key limit exceeded", "Insufficient credits" and "requires more credits", and a few
other providers' credit wordings. A rate limit is not one. Harbor's own `ApiUsageLimitError` is
not enough either, as it also covers rate limits and plan windows: such a trial stays a harness error. That trial, and a
failure that mentions billing in other words, stay the agent's, and the report names them for a
person to check. A trial the provider refused which the tests passed anyway is a pass; the report
names it too, and it is never rerun. The rate the report gives beside the headline leaves out every
refused trial, passed or not.

The workflow's `tasks` input runs only the named tasks of the set, comma or space separated, with
or without the `terminal-bench/` prefix, split into shards the way the set is. A task outside the
set, or named twice, is refused before any runner starts. The run is named with `-rerun` before
its id. Then the two runs are combined into one job directory and reported:

```bash
gh run download <original-run> -n terminal-bench-<original-job> -D original
gh run download <rerun-run> -n terminal-bench-<rerun-job> -D rerun
bun run packages/runtime/scripts/harbor-combine.ts original/<original-job> rerun/<rerun-job> combined
```

**Only a cut-off is ever replaced.** A trial that passed or failed on its own keeps its first
result even when the rerun ran it again, so a rerun cannot retry the agent's failures until they
pass. A cut-off the rerun did not finish, or did not run, stays a cut-off. The combine refuses a
rerun of another kind of run (agent, set, review, uncapped, as the job name spells them), on
another model or dataset, with a task the original never planned, or with a task twice. The
combined report links both runs and names every replaced trial, every cut-off left as it was, and
every rerun trial kept from the first run; both runs' own files, and every trial not taken, stay
under `runs/`. Combine with the **first** rerun of a run: dispatching the cut-offs again and keeping
the better rerun would be choosing results, and nothing here can tell that it happened. What a
replaced cut-off spent before the refusal stays in the first run's report, not the combined one.
`harbor-compare.ts` reads the combined directory like any other job.

### Transcripts on Harbor Hub

`harbor upload` sends a trial's `agent/trajectory.json` as its trajectory when the file is there,
and the Hub renders it step by step, as it does Codex's. Without it a Nap trial shows only its
metadata and a raw archive. The file is derived from `trajectory.jsonl` and `nap-result.json` and
adds nothing: one agent step per model response, a system step for each review, notice,
compaction, and for the turn failing (where a cut-off trial shows it stopped), Nap's other events
under each step's `extra.nap_events`, and `nap-result.json`'s totals. `nap_harbor/atif.py` says
where each event type goes, and `tests/test_atif.py` fails when an event type in
`packages/shared/src/events.ts` has no place there. Model-provider and sandbox keys, and the key's
page a spent-limit error quotes, are redacted from it. The archive beside it still holds Nap's raw
logs, as it always has.

A job run before trials wrote it gets the file from the converter, which checks every document
against Harbor's own ATIF model and leaves an existing `trajectory.json` alone without
`--overwrite`. `harbor upload` is private unless told `--public`:

```bash
gh run download <run> -n terminal-bench-<job> -D runs
uv run --directory harbor --extra harbor python -m nap_harbor.atif "$PWD/runs/<job>"
uv run --directory harbor --extra harbor harbor upload "$PWD/runs/<job>"
```

Convert before the first upload. The Hub stores a trial's files by its trial id (from the trial's
`result.json`) and never replaces them: uploading the same job again skips trials it holds, and
even after `harbor hub job delete` a new upload of the same trials is served the first files.

### Comparing agents

Harbor ships adapters for other agents, and two of them, **Codex CLI** and **Claude Code** (run
here as `nap_harbor.others:CodexAgent` and `ClaudeCodeAgent`; see "A retired Debian" below), can
run on the same OpenRouter model Nap does. So a comparison holds the model and the tasks fixed
and varies only the harness. Its rules: one model for every agent
(`openai/gpt-6-luna` so far) at one reasoning effort (`medium`, what Nap's calls send; Codex sends
none unless given `--ak reasoning_effort=medium`), the compare set run once each, and **no cap on
steps for anyone**, the task's own timeout the only limit. Codex's adapter has no turn limit, so a
shared cap is impossible; `--uncapped` lifts both of Nap's caps, the step cap and the agent's
billed-token budget (the second would otherwise become a limit no other agent has). One limit is
left unequal: Nap asks for at most 8,192 output tokens a call, where Claude Code's own default
is 32,000 (its `result` event says so) and Harbor's Codex adapter sets none. Two more differ, both
in Nap's harness rather than its limits: Nap is told the task's time limit, which Harbor tells no
other agent, and Nap runs **with its reviewer** (`--review`), because that is Nap as it ships
(ADR-0036). The reviewer adds no limit the others lack. Its model calls are Nap's: its tokens are
in Nap's usage and priced into Nap's cost a trial, never in the agent's steps. It reviews at most
two claims a trial, each review at most ten model calls of its own and one more for its report; a
review that does not finish is tried once more on the same claim. Uncapped, a sent-back agent's
fix round has no step cap and no token budget either, so the task's timeout is still the only limit
on the agent. After two reviewed claims the agent's next claim stands as it would without any.
The deadline reminders add nothing to what Nap is told: they repeat the time limit it already has. What the review
does cost Nap is time from that same timeout and requests from the same key. Then
each agent's report, and the two compared:

```bash
# Locally: Harbor's adapters take the model routed by name, and read OPENROUTER_API_KEY.
uv run --directory harbor --extra harbor harbor run -d terminal-bench/terminal-bench-2-1 \
  $(uv run --directory harbor python -m nap_harbor.task_sets compare) \
  -a nap_harbor.others:CodexAgent -m openrouter/openai/gpt-6-luna --ak reasoning_effort=medium \
  -n 4 -o <jobs> --job-name codex-compare
NAP_HARBOR_FLAGS="--spend --uncapped --review" uv run --directory harbor --extra harbor harbor run \
  -d terminal-bench/terminal-bench-2-1 $(uv run --directory harbor python -m nap_harbor.task_sets compare) \
  -a nap_harbor.agent:NapAgent -m openai/gpt-6-luna -n 4 -o <jobs> --job-name nap-compare
bun run packages/runtime/scripts/harbor-report.ts <jobs>/codex-compare     # and nap-compare
bun run packages/runtime/scripts/harbor-compare.ts <jobs>/nap-compare <jobs>/codex-compare <out>
```

On GitHub, run the `Benchmark` workflow once per agent with `set` compare, the same `model`, and
`uncapped` and `review` on for Nap (the workflow refuses the compare set for Nap without either,
and passes the effort to the others itself); download both runs' combined artifacts (`terminal-bench-<run>`, not the `-shard-<n>` ones), then
run `harbor-compare.ts` on the two job directories. It writes `comparison.md` and `comparison.json`:
each agent's pass rate and done-precision with their intervals and its cost a trial, then the
tasks only one of them passed, and the exact McNemar test on that split. Pairing is what makes 79
tasks enough: the tasks both pass or both fail say nothing about the difference, and two separate
intervals ten points either side would hide one a few points wide. It refuses what would break
the comparison's rules: a task run more than once in either job (no single answer to pair), two
jobs on different models (by the model Harbor recorded, so a side whose agent left nothing
readable is still checked), and a trial that ran out of steps or tokens (a capped run). A trial
whose context stayed full after compaction is not a cap but the agent failing, and counts against
it like any other failure. A harness error or an unfinished trial is a failure, as in each report,
and is not rerun; the table counts them per agent, since the others' install step is where a
harness error is likeliest.

**Published answers.** Terminal-Bench's tasks are public, READMEs and solutions included, and some
tasks need the internet, so no agent can be cut off from them. On the dev run Codex passed
`mteb-leaderboard` by web-searching its way to the task's README and writing down the answer it
stated. Two things stand against that:

- *Blocked:* `CodexAgent` and `ClaudeCodeAgent` force Harbor's `disable_web_search` on, whatever
  `--ak` says. For Codex that is `-c web_search=disabled` and `web_search = "disabled"` in its
  `config.toml`, which takes `web__run` out of its `exec` tool (checked on Codex CLI 0.174.0 by
  capturing the request it sends); for Claude Code, `--disallowedTools WebSearch,WebFetch`, which
  takes both tools out of its request (checked on 2.1.337). Nap has no web tool, and on a task's
  machine its command guard refuses any command that names an answer source below anywhere in its
  text, or names the benchmark and reaches the network (a URL, `git clone`, `curl`, `gh`,
  `harbor download`, a Hugging Face download), or has `pip`, `uv`, `uvx`, `pipx`, `conda` or
  `python -m pip` install or run a package of the benchmark's name: a `python` heredoc is caught like a `curl`. The
  name alone is allowed, because tasks carry it as data (a canary line, a git author, a query a
  task asks to embed) (`@nap/shared/published-answers`, one list for the guard and the scan).
  An uncapped Nap trial once cloned `harbor-framework/terminal-bench-2` and read the task's
  `solve.sh`; that run's lookups are replayed in `packages/agent/src/safety/commands.test.ts`. The
  other agents can still fetch with `curl` or `python requests`, and a lookup Nap wraps in a
  script it wrote first gets past its guard: the scan below is what catches both.
- *Flagged:* both scripts scan every file a trial's agent left in `agent/`, for any agent, for an
  answer source: the task repositories (`harbor-framework/terminal-bench*`,
  `laude-institute/terminal-bench*`, by any host), `tbench.ai`, `marginlab.ai/explorers`, or the
  task's own name (with `-`, `_` or a space between its words) within 80 characters of
  "terminal-bench", "terminal bench", "terminalbench" or "tbench" as whole words, on one line, in
  either order. Slashes escaped by JSON, `\u002f` or `%2F` are read as slashes first. It also
  flags any call of Codex's or Claude Code's built-in web tools, which should be impossible: one
  that ran means the switch above stopped working on a newer CLI (Harbor installs the latest).
  Such a trial counts as a **failure**, whatever the tests said, is left out of done-precision,
  and is listed with what matched and where (`packages/runtime/src/answer-leaks.ts`). It counts
  as a failure rather than being dropped from the pairs, because dropping it would also drop the
  other agent's honest result on that task, and rather than refusing the comparison, because one
  leak would then throw away a paid run. A mention counts even when a search returned it unasked
  (the answer was in the agent's context either way), and even when the model names the task as a
  Terminal-Bench one from memory, with nothing fetched, and when Nap's guard refused the fetch:
  the scan reads every agent's files alike and cannot tell a refused fetch from one that worked in
  another agent's log. Read the listed match before quoting the
  result; a task whose own instruction names the benchmark would flag every agent alike.

The compare set holds the 25 test tasks, which Nap's earlier write-ups ran and studied
(`docs/napbench-terminal-bench-*.md`); nothing in Nap was tuned on them, but a write-up of a
comparison should say so.

**What each agent's claim of done is** (`packages/runtime/src/harbor-agents.ts`). Always the run
ending of its own accord and handing back, the moment its user would be shown it as finished,
never anything read from its prose:

| Agent | Claimed done when | Read from |
|---|---|---|
| Nap | the turn's status is `completed` | `agent/nap-result.json` |
| Codex | `codex exec`'s one turn ended `turn.completed`, not `turn.failed`, and was not cut off | `agent/codex.txt`, its `--json` events |
| Claude Code | the session's `result` event is a `success` with no `is_error` | `agent/claude-code.txt`, its `stream-json` events |

Harbor killing an agent on the task's timeout leaves no ending, which is no claim. Pass rate and
done-precision mean the same for every agent; the failures-by-kind breakdown does not quite: Nap
files a model it could not reach as its own kind, while a Codex turn that failed on, say, a 429
is filed as stopping for another reason, since its log does not say why in a form worth parsing.
Reading another of Harbor's adapters is one entry in `HARBOR_AGENTS` there, a row here, and an
option in the workflow.

**What each agent cost.** Tokens come from Nap's own count for Nap and from the trial's
`result.json` (`agent_result`, which Harbor's adapter fills in from the agent's log) for the
others, and every agent's tokens are priced by the same table. Neither adapter's own dollar figure
is read: Claude Code priced a run on a `:free` model at $0.28 in the wiring check (its cost basis
"unknown"), and the Codex adapter leaves the cost empty for a model LiteLLM has no price for.
Harbor's `agent_result` has no field for cache writes, so they are read from the trial's
`agent/trajectory.json`, where each adapter totals them. Only Nap counts its steps and requests;
the others' are left blank rather than guessed at.

**A retired Debian.** `qemu-startup` and `qemu-alpine-ssh` (both in the dev set, none in compare)
are built on `debian:bullseye-slim`, whose security packages deb.debian.org no longer serves.
Unrepaired, the other agents' installs fail there, and each task's verifier cannot fetch its test
runner, so the task scores 0 for any agent that leaves apt as it found it. Every agent's setup
therefore runs `nap_harbor/apt.py` first, which says what it rewrites and when it will need
extending. Run the others as `nap_harbor.others:CodexAgent` and `ClaudeCodeAgent`, never bare
`-a codex`, or the two tasks fail for them alone. One difference stays: Harbor installs `curl`
and apt's Node into the others' machines, which brings `gcc`, `make` and `git` with it, and Nap's
machine has none of that unless the image does; the verifier runs in the same machine.

Running the others locally: Harbor installs Node into each task's image first, which under amd64
emulation can outrun its six-minute setup limit (`--agent-setup-timeout-multiplier 5`; the
workflow passes 3). A shell with `AWS_BEARER_TOKEN_BEDROCK` set makes the Claude Code adapter
refuse OpenRouter; unset it for the run. A job of the workflow is capped at six hours, which is
why the compare set runs as shards; a trial a run never finished still counts as a failure, and
the report says so in its headline.

## Gates

The rest of the repository is guarded by Biome, `tsc` and vitest, none of which can see Python.
This directory has its own:

```bash
bun run lint:py    # ruff check + format --check
bun run test:py    # pytest, with no evaluation framework installed
uv run --directory harbor --extra harbor --with pytest pytest    # …and with one
```

Both `bun run` scripts run in CI on every push, and lefthook runs them on any commit touching a
`*.py`. Editing the Python here therefore needs [`uv`](https://docs.astral.sh/uv/) installed;
nothing else does.

**The suite runs twice in CI, and the difference is the point.** Without Harbor it proves the
claim that everything a test drives imports nothing but the standard library — that is what
`trial.py` and `channel.py` are for. With Harbor installed, `tests/test_nap_agent.py` stops
skipping, and `agent.py` — the one file coupled to somebody else's classes — becomes reachable by a
gate at all.

`nap_harbor` has three cross-language claims, each guarded on both sides:

- the exec channel's lines: `nap_harbor/channel-example.jsonl` is parsed by
  `packages/sandbox/src/exec-channel.test.ts` and by `tests/test_nap_channel.py`;
- the result file: `nap_harbor/result-example.json` is parsed by
  `packages/runtime/src/harbor-task-args.test.ts` and by `tests/test_nap_trial.py`;
- the job directory's file names and the entrypoint's path, which `harbor-task-args.test.ts` reads
  out of `nap_harbor/trial.py`.
