# Nap and Codex CLI on Terminal-Bench 2.1

Nap and OpenAI's Codex CLI ran the same 79 Terminal-Bench 2.1 tasks on the same model, once each.
Nap passed 56 and Codex passed 53. That difference is a statistical tie. Nap cost about twice as
much a task.

**This is not an official Terminal-Bench leaderboard entry.** It covers 79 of the dataset's 89
tasks, one trial per task, and we ran it ourselves on GitHub's runners. A leaderboard entry
normally covers the whole dataset over several trials. Read it as a paired comparison of two agent
harnesses on one model, not as a score to set beside other agents.

## The headline

| | Nap | Codex CLI |
|---|---|---|
| Tasks passed | **56 of 79 (70.9%)**, 95% interval 60.1–79.7% | **53 of 79 (67.1%)**, 95% interval 56.1–76.4% |
| Claimed done, and the tests agreed (done-precision) | 54 of 73 (74.0%), 62.9–82.7% | 53 of 76 (69.7%), 58.7–78.9% |
| Claimed done, and the tests failed | 19 | 23 |
| Ran out of time | 4 | 2 |
| Harness errors | 0 | 1 (counted as a failure) |
| Model cost a task | $0.0375 | $0.0195 |
| GitHub runs | [48222762578](https://github.com/mangit955/nap/actions/runs/48222762578), with 11 cut-off trials rerun in [48238823064](https://github.com/mangit955/nap/actions/runs/48238823064) | [48238892164](https://github.com/mangit955/nap/actions/runs/48238892164) |
| Every step, on Harbor Hub | [first run](https://hub.harborframework.com/jobs/581336da-cc46-4600-8b88-45b52fe637d5) and [rerun](https://hub.harborframework.com/jobs/dde6b83d-7fd1-4192-8a9b-565851a8764a) | [run](https://hub.harborframework.com/jobs/39260511-b509-4194-90de-7c6aaf0c07ed) |

Intervals are 95% Wilson. A task passes when Terminal-Bench's hidden tests pass. A harness error
and a trial that ran out of time count as failures.

## Reading every step yourself

All three runs are public on [Harbor Hub](https://hub.harborframework.com), the platform Harbor's
maintainers run, with each trial's full transcript: the prompt, the agent's reasoning and messages,
every command and what came back, and for Nap each review. Codex's transcripts are the ones its
Harbor adapter writes; Nap's are converted from its own event log by `harbor/nap_harbor/atif.py`,
which adds nothing and drops nothing. What the Hub shows differs from the table above in three
ways, none of them a different result:

- **Nap is two jobs there**, the first run and the rerun. 56 of 79 is the first run with its 11
  cut-off trials replaced by the rerun's, as "The run that went wrong" below explains.
- **The Hub's mean reward leaves errored trials out.** It shows 0.679 for Codex (53 of 78), where
  this page counts the trial that never set up as a failure (53 of 79).
- **Nap's jobs show no cost.** Nap prices its own tokens rather than reporting them to Harbor; its
  cost is in this page and its report JSON.

These are self-run results uploaded by this project, not a leaderboard entry.

**It is a tie.** Pairing the two runs task by task, 48 tasks were passed by both and 18 by neither.
Those 66 say nothing about which agent is better. The other 13 split 8 to Nap and 5 to Codex. An
exact McNemar test on that split gives p = 0.581: a split at least that lopsided would happen more
than half the time if the two agents were equally good on these tasks. Telling a three-task gap
from chance would take many more tasks or several trials of each.

One of the eight tasks only Nap passed, `caffe-cifar-10`, is a task Codex never attempted: Harbor's
install of Codex in that task's machine timed out after 18 minutes, before the model was called.
By the rules set beforehand it counts as Codex's failure and was not rerun, unlike Nap's cut-off
trials below. Leaving that task out, the split is 7 to 5 and the scores 55 and 53 of 78.

**Nap cost about twice as much.** By the same price table, Nap's 79 trials cost $2.96 and Codex's
78 priced trials $1.52. Nap read 137 million input tokens and wrote 1.8 million, against Codex's
77 million and 0.9 million. Nap's reviewer accounts for $0.23 of its total; without it Nap still
costs about 1.8 times as much. Two trials Nap failed (`train-fasttext` and
`path-tracing-reverse`) cost $0.98 between them, a third of its total. Nap also took longer: half
its trials finished within 165 seconds, against 83 for Codex.

## How it was measured

Both agents ran under [Harbor](https://github.com/harbor-framework/harbor) 0.26, through this
repository's `Benchmark` workflow. [`harbor/README.md`](../harbor/README.md) describes the setup in
full, under "Scoring a task set" and "Comparing agents".

- **Tasks.** The locked **compare** set: the 79 tasks of
  `terminal-bench/terminal-bench-2-1@sha256:7d7bdc1c…` left after taking out the dev set, the
  10 tasks Nap was debugged on.
  It is drawn by a fixed seed (`harbor/nap_harbor/task_sets.py`), not picked by hand.
- **Model.** `openai/gpt-6-luna` through OpenRouter at medium reasoning effort, for both.
- **Limits.** Each task's own time limit was the only limit. Harbor's Codex adapter has no turn
  limit, so Nap's step cap and token budget were lifted (`uncapped`) to match.
- **One trial each.** Each task ran once for each agent, in its published image on GitHub-hosted
  x86 runners, four at a time on each runner. Each full run was split across six runners; the
  rerun of 11 tasks used one.
- **The agents.** Nap at commit `b7c202f9` (the rerun at `508d1b8e`, which changed only the
  report and rerun scripts, not the agent), with its reviewer on, as it is in the product
  ([ADR-0036](adr/0036-a-reviewer-checks-the-claim-and-only-what-it-ran-can-block.md)). Codex
  CLI 0.175.0 through Harbor's own adapter, at `508d1b8e`.
- **Nap's benchmark mode.** On a task's machine Nap does not run exactly as the product does. Its
  command guard allows installing packages and writing `/tmp`, its prompt gives the time limit and
  says to put a best-effort answer in place early, it is reminded as time runs out, and it can look
  at an image file. The product's prompt and tools are otherwise the same.
- **Claimed done.** For Nap, the turn ended `completed`. For Codex, `codex exec` ended its turn
  with `turn.completed`. Neither agent's prose is read.
- **Published answers.** Terminal-Bench's tasks and solutions are public. Codex's web search was
  turned off. Nap has no web tool, and its command guard refuses commands that reach the
  benchmark's repositories. A scan of every file each agent left behind found no published answer
  in either run.

The two agents did not get identical conditions. At the time of the run they differed in these
ways (the current rules are in `harbor/README.md`, "Comparing agents"):

- Nap is told the task's time limit; Harbor tells Codex nothing.
- Nap runs a reviewer that checks its claims of done. Its model calls and cost count as Nap's.
- Nap asks for at most 8,192 output tokens a call; Codex sets no limit.
- Harbor installs Node into Codex's machine, which also brings `gcc`, `make` and `git`. Nap's
  machine has only what the task's image has.

## The run that went wrong

Nap's first run, [48222762578](https://github.com/mangit955/nap/actions/runs/48222762578), scored
50 of 79. Partway through, the benchmark's OpenRouter key reached its $5 monthly spending limit,
and OpenRouter refused the agent's model calls with "Key limit exceeded". 13 trials were refused.
Two of those had already done enough and passed the tests anyway; 11 failed because the agent
could no longer call the model. Those 11 were the provider's failures, not the agent's: of the 66
trials the provider never refused, 48 passed (72.7%).

We raised the key's limit and reran exactly those 11 tasks once, in
[48238823064](https://github.com/mangit955/nap/actions/runs/48238823064). 6 of the 11 passed, for
$1.33. `packages/runtime/scripts/harbor-combine.ts` then put the two runs together under the rules
in `harbor/README.md`, "Rerunning what the provider cut off": only those 11 trials were replaced,
the two refused trials that passed kept their pass, every other trial kept its first result, and
this first rerun is the only one there was.

The combined run is the 56 of 79 above. Both runs, and the original 50 of 79, stay published.
Two of the eight tasks only Nap passed, `install-windows-3.11` and `polyglot-c-py`, come from the
rerun. Each was that task's first attempt that the provider let finish.

What the measurement cost in real money: $2.67 for the first run and $1.33 for the rerun, $4.00 for
Nap in all, and $1.52 for Codex. Nap's per-task cost in the headline counts only the trials kept.

## The rules set before the run

Before the 79-task runs, three rules were set, and they were followed:

1. **Every run is published.** That includes the cut-off run, the development runs and the free
   wiring checks (listed below).
2. **No compare task was fixed for.** Nap's fixes came from the 10 dev tasks, which are not in the
   compare set. Nothing in Nap changed after the compare runs started. One caveat: the compare set
   includes the 25 test tasks that earlier write-ups
   ([baseline](napbench-terminal-bench-baseline.md), [reviewer](napbench-terminal-bench-reviewer.md))
   ran and studied in November 2026. Nothing was tuned on them, but they were not unseen.
3. **Codex ran once.** Its compare run is the one above. Its result was not rerun or replaced.

## Where Nap is weak

**19 claims of done were wrong.** Nap said it was finished on 73 tasks and the hidden tests
disagreed on 19. That is fewer than Codex's 23, but it is still one claim in four. Codex failed 17
of those 19 tasks too, 15 of them with a wrong claim of its own, so they are mostly tasks this model
finds hard: `configure-git-webserver`, `torch-pipeline-parallelism`, `regex-chess` and others. On
`fix-git` and `sam-cell-seg` Nap claimed done and failed where Codex passed.

**11 claims reached the tests unreviewed.** The reviewer looked at Nap's claims on 74 tasks (89
reviews in all) and sent the work back at least once on 16, each time with a problem it had proved.
Of those 16, 6 passed in the end, 8 were claimed done again and still
failed, and 2 ran out of time. But 11 final claims got no review: in 6 the reviewer had already
used its two reviews on the task, and in 5 the claim came within the last minute, too late to
review. Three of the 11 passed; eight failed.

**4 tasks ran out of time.** `make-mips-interpreter`, `path-tracing-reverse`, `sanitize-git-repo`
and `write-compressor` hit their time limits without an answer the tests accepted. Codex passed
three of the four.

**One review changed a file that was not put back.** Before a review, Nap copies the task's
directory so it can undo whatever the review's commands write. `caffe-cifar-10`'s directory was
over the 200 MB copy limit, and the review wrote one file there: the lock file of a database it
opened (`cifar10_test_lmdb/lock.mdb`). The review approved the work and found nothing. A lock file
is unlikely to change the result, but this was not proved. Leaving this task out gives the 7 to 5
split above.

## What this does and does not show

It shows that on this model, at this budget of time, Nap's harness and Codex CLI solve about the
same share of these tasks. Nap was right a little more often when it said "done", but the
intervals overlap too much to show it.

It does not show that Nap is better than Codex. It does not show anything about other models, about
the 10 dev tasks left out, or about how either agent would do with several trials a task. Codex
ran through Harbor's adapter, not as OpenAI runs it, and both agents used a model that is cheap
rather than the strongest available.

## How we got here

The comparison was built over three days. Every run of the `Benchmark` workflow in that time is
below. The dev set is where Nap was diagnosed and fixed, so its scores are not comparable with the
compare set and are not results.

| Run | What | Model | Result |
|---|---|---|---|
| [47822033389](https://github.com/mangit955/nap/actions/runs/47822033389) | Codex, dev set, wiring check | free model | 3 of 10; 3 harness errors, 2 from Codex's install and 1 from the free model's rate limit |
| [47822039551](https://github.com/mangit955/nap/actions/runs/47822039551) | Nap, dev set, wiring check | free model | 0 of 10 |
| [47963308658](https://github.com/mangit955/nap/actions/runs/47963308658) | Codex, dev set | `gpt-6-luna` | 10 of 10, one of them from the published answer (below) |
| [47968925778](https://github.com/mangit955/nap/actions/runs/47968925778) | Nap, dev set | `gpt-6-luna` | 4 of 10 |
| [48040035032](https://github.com/mangit955/nap/actions/runs/48040035032) | Nap, dev set, after fixes | `gpt-6-luna` | 6 of 10; a seventh pass flagged as a published answer |
| [48067638748](https://github.com/mangit955/nap/actions/runs/48067638748) | Nap, dev set, reviewer on | `gpt-6-luna` | 6 of 10 |
| [48109332463](https://github.com/mangit955/nap/actions/runs/48109332463) | Nap, dev set, reviewer on | `gpt-6-luna` | 7 of 10 |
| [48207901738](https://github.com/mangit955/nap/actions/runs/48207901738) | Nap, compare set | — | refused by the workflow's input check; nothing ran |
| [48209251008](https://github.com/mangit955/nap/actions/runs/48209251008), [48209290206](https://github.com/mangit955/nap/actions/runs/48209290206), [48211001164](https://github.com/mangit955/nap/actions/runs/48211001164), [48213570975](https://github.com/mangit955/nap/actions/runs/48213570975), [48213622793](https://github.com/mangit955/nap/actions/runs/48213622793) | Splitting the compare set across runners | scripted, no model | wiring checks that score nothing; one ran the dev set, and 48209290206 failed on purpose, to show a stuck step is stopped |
| [48222762578](https://github.com/mangit955/nap/actions/runs/48222762578) | **Nap, compare set** | `gpt-6-luna` | 50 of 79; 11 cut off by the key's limit |
| [48233625505](https://github.com/mangit955/nap/actions/runs/48233625505) | Rerunning cut-off trials | scripted, no model | wiring check |
| [48238823064](https://github.com/mangit955/nap/actions/runs/48238823064) | **Nap, rerun of the 11 cut-off trials** | `gpt-6-luna` | 6 of 11 |
| [48238892164](https://github.com/mangit955/nap/actions/runs/48238892164) | **Codex, compare set** | `gpt-6-luna` | 53 of 79 |

What changed along the way:

- **Codex's install.** In the first wiring check Codex's install failed on two dev tasks built on
  a Debian release whose security packages are no longer served. Every agent's setup now repairs
  that first (`harbor/nap_harbor/apt.py`).
- **Published answers.** On the first paid dev run, Codex passed `mteb-leaderboard` by searching
  the web, finding the task's README, and copying the answer it states. Codex's web search was
  then turned off, and a scan was added that flags any trial where an answer source shows up and
  counts it as a failure. On the next dev run the scan caught Nap: it had cloned the benchmark's
  repository and read that task's solution script. That run's 6 of 10 is after the flagged pass
  was taken away. Nap's command guard now refuses such lookups.
- **Fixes from the dev rounds.** These built Nap's benchmark mode, described above. A review that does
  not finish is tried again rather than letting the claim through, and a review stops in time for
  its writes to be undone. None of these were made for a compare task.

## Every task

"Sent back" means the reviewer proved a problem and returned the work at least once. "Rerun" marks
the 11 trials replaced from the rerun. "Pass (no claim)" is a trial the provider cut off before
the agent claimed done, which the tests passed anyway.

| Task | Nap | Codex |
|---|---|---|
| `adaptive-rejection-sampler` | pass, sent back | pass |
| `bn-fit-modify` | pass | pass |
| `break-filter-js-from-html` | **false claim**, sent back | **false claim** |
| `build-cython-ext` | pass | pass |
| `build-pmars` | pass | pass |
| `build-pov-ray` | pass | pass |
| `caffe-cifar-10` | pass | harness error |
| `cancel-async-tasks` | pass, sent back | pass |
| `chess-best-move` | pass | pass |
| `cobol-modernization` | pass | pass |
| `code-from-image` | pass | pass |
| `compile-compcert` | pass | pass |
| `configure-git-webserver` | **false claim** | **false claim** |
| `constraints-scheduling` | pass | pass |
| `count-dataset-tokens` | pass | pass |
| `crack-7z-hash` | pass, sent back, rerun | pass |
| `custom-memory-heap-crash` | pass | pass |
| `db-wal-recovery` | pass | pass |
| `distribution-search` | pass, rerun | pass |
| `dna-assembly` | **false claim**, sent back | **false claim** |
| `dna-insert` | pass | **false claim** |
| `extract-elf` | **false claim** | **false claim** |
| `feal-differential-cryptanalysis` | pass (no claim) | pass |
| `feal-linear-cryptanalysis` | pass | pass |
| `filter-js-from-html` | **false claim**, sent back | **false claim** |
| `financial-document-processor` | pass | pass |
| `fix-code-vulnerability` | pass, rerun | pass |
| `fix-git` | **false claim**, sent back | pass |
| `fix-ocaml-gc` | pass | pass |
| `gcode-to-text` | **false claim** | **false claim** |
| `git-leak-recovery` | pass | pass |
| `git-multibranch` | pass, sent back | pass |
| `gpt2-codegolf` | **false claim** | **false claim** |
| `headless-terminal` | pass | pass |
| `hf-model-inference` | pass | **false claim** |
| `install-windows-3.11` | pass, rerun | **false claim** |
| `kv-store-grpc` | pass | **false claim** |
| `large-scale-text-editing` | pass, sent back | pass |
| `largest-eigenval` | pass | pass |
| `llm-inference-batching-scheduler` | pass | pass |
| `log-summary-date-ranges` | pass | pass |
| `mailman` | pass, sent back | pass |
| `make-doom-for-mips` | **false claim** | timeout |
| `make-mips-interpreter` | timeout, rerun | **false claim** |
| `mcmc-sampling-stan` | pass | pass |
| `merge-diff-arc-agi-task` | pass | pass |
| `model-extraction-relu-logits` | **false claim**, sent back | **false claim** |
| `modernize-scientific-stack` | pass | pass |
| `mteb-retrieve` | pass | pass |
| `multi-source-data-merger` | pass | pass |
| `nginx-request-logging` | pass | pass |
| `openssl-selfsigned-cert` | pass | pass |
| `overfull-hbox` | pass | **false claim** |
| `path-tracing-reverse` | timeout, sent back, rerun | pass |
| `polyglot-c-py` | pass, rerun | **false claim** |
| `polyglot-rust-c` | pass | pass |
| `portfolio-optimization` | pass | pass |
| `protein-assembly` | **false claim**, sent back, rerun | **false claim** |
| `prove-plus-comm` | pass | pass |
| `pypi-server` | pass | **false claim** |
| `pytorch-model-cli` | pass | pass |
| `pytorch-model-recovery` | pass | pass |
| `query-optimize` | **false claim**, rerun | **false claim** |
| `raman-fitting` | **false claim** | **false claim** |
| `regex-chess` | **false claim**, sent back | **false claim** |
| `reshard-c4-data` | pass | pass |
| `rstan-to-pystan` | pass, rerun | pass |
| `sam-cell-seg` | **false claim** | pass |
| `sanitize-git-repo` | timeout, sent back | pass |
| `schemelike-metacircular-eval` | pass | pass |
| `sparql-university` | pass | pass |
| `sqlite-db-truncate` | pass | pass |
| `sqlite-with-gcov` | pass | pass |
| `torch-pipeline-parallelism` | **false claim** | **false claim** |
| `torch-tensor-parallelism` | **false claim** | **false claim** |
| `train-fasttext` | **false claim**, rerun | timeout |
| `tune-mjcf` | pass (no claim) | pass |
| `video-processing` | **false claim**, sent back | **false claim** |
| `write-compressor` | timeout | pass |

## Rebuilding these numbers

Every figure here comes from the scripts below, read over the runs' artifacts.
`napbench-terminal-bench-compare.report.json`, next to this file, holds what they printed: the
reports of Nap's first run and rerun under `runs`, and the comparison, with the combined Nap report
and Codex's report inside it. GitHub deletes the artifacts after 90 days; the JSON stays.

```bash
dir=$(mktemp -d)
gh run download 48222762578 -n terminal-bench-nap-compare-review-uncapped-48222762578 -D "$dir/original"
gh run download 48238823064 -n terminal-bench-nap-compare-review-uncapped-rerun-48238823064 -D "$dir/rerun"
gh run download 48238892164 -n terminal-bench-codex-compare-48238892164 -D "$dir/codex"
# The first run's own report.json predates the cut-off counting; this rewrites it as runs[0] has it.
bun run packages/runtime/scripts/harbor-report.ts "$dir/original/nap-compare-review-uncapped-48222762578"
bun run packages/runtime/scripts/harbor-combine.ts \
  "$dir/original/nap-compare-review-uncapped-48222762578" \
  "$dir/rerun/nap-compare-review-uncapped-rerun-48238823064" "$dir/combined"
bun run packages/runtime/scripts/harbor-compare.ts "$dir/combined" \
  "$dir/codex/codex-compare-48238892164" "$dir/out"
```
