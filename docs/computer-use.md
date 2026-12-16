# Computer use implementation and free checks

The rollout decisions are in [ADR-0018](adr/0018-the-agent-gets-a-computer.md). The [map](https://github.com/mangit955/nap/issues/137) tracks completed and deferred work.

## App test backend

The owner posts a completed job ID and an allowed image-capable model to `POST /sessions/:sessionId/tests`. Arbitrary prompt fields are rejected. Admission uses the same credential resolver, ceilings and queue as ordinary turns. The durable queue stores kind `test` and the approved job ID; the worker reopens credentials and carries cancellation under the ordinary session lease.

Under that lease, runtime confirms the latest job is completed at its checkpoint, actual sandbox HEAD matches, and tracked/untracked source is clean. It reads the full job diff, including repair commits, and constructs a bounded source-informed test prompt. `test.started` records the goal and source commit. The prompt is not stored as a historical user request, because those are protected against eviction and compaction. The existing system prompt is unchanged. Active-test compaction reintroduces the generated prompt as the current request; ordinary continuations still recover their prompt from durable history.

App tests offer source-reading tools and the image-gated computer. The executor also refuses invented write/edit/command calls. These turns have a separate budget, perform no git commit, and never enter deterministic arbitration or automatic repair. Their assertions do not advance a checkpoint.

`AppTestRun` is the assertion ledger. Setup precedes test chapters. An assertion first records an ID, expectation and `untested` result. Computer input requires a pending expectation. A verdict must match that ID and expectation in the current chapter, follow input, and follow a newer stored screenshot. `test.annotation` carries the annotation and its time in milliseconds: on the recording's clock while one runs, otherwise elapsed since the test started. `test.completed` carries distinct assertion counts and whether execution completed or was interrupted. These sequence guards cannot establish whether a model's visual judgement is true; that is a question for a measurement, not for the runtime.

Cancellation preserves untested assertions and closes the test as interrupted. The janitor does the same after a lost worker, reading durable annotations and avoiding duplicate terminals on a later sweep. It does not requeue the test. A failing assertion never invokes a repair callback.

## Fix it

**Fix it** sends an ordinary prompt to `POST /sessions/:sessionId/turns`, built in the browser from the test's goal and its failed expectations, plus `fixesTest`: the test's turn ID. Admission refuses it with a plan or `/compact`, and refuses a test that is missing, still running or failed nothing. The queue stores `fixesTest` beside the prompt. Under the lease, the runtime checks the test again and reads its goal from that test's `test.started`. It never takes the goal from the prompt. The job it opens keeps the repair prompt as its `objective` and writes that goal as `goal` on `job.started`.

A test targets the newest job and is judged against that job's `goal`. Old logs have no `goal` on `job.started`, so the fold falls back to the objective. For repairs carrying `fixesTest`, each retest keeps the goal recorded by the first test, however many repairs come between. Already-contaminated goals in old logs are not backfilled. Old browser tabs need a reload to send the marker and read the new fields; see the [app test goal rollout](DEPLOY.md#app-test-goal-rollout). Before this, the retest read the repair prompt as its goal, and each further Fix it nested the previous instructions one level deeper (#194). `user.message` carries `fixesTest` too, so retrying a failed Fix it repairs the same test. `app-test-goal.test.ts` runs test, Fix it and retest twice through the real runtime and checks the goal each test is given.

## Try the local app

```sh
bun apps/api/scripts/computer-preview.ts
```

Open `http://localhost:3037/sign-in` and sign in as `reader@computer.test` with password
`Computer-preview-42`. Open **Computer playground** from the dashboard. Its seeded history
includes a screenshot; clicking that card opens the Computer tab. Try **Test the app**, then
**Fix it**, then test again. The scripted first test fails and a test after another editing
turn passes. These outcomes demonstrate the event and UI flow, not a model finding a bug.

This starts the real web app, email authentication, API routes, queue, worker, runtime,
WebSocket and a fresh migrated Postgres container. The model, desktop, sandbox and object
store are fakes; no cloud clients are booted. API keys are refused in this preview. The Browser
tab serves a small local notes app; Computer images are synthetic fixture pixels. Live desktop
input and recording remain unavailable.

Ports are 3037 (web), 3038 (API), and 3039 (synthetic app). Stop any other Next dev process for
this checkout first, because Next holds a lock on its dev output. Ctrl-C stops these services
and removes the disposable database; local changes and accounts from that run are lost.

The desktop is injected through `composeNap`, and production boot (`apps/api/src/boot.ts`)
composes the E2B desktop adapter unconditionally, so a deploy turns it on. A composition test
was seen failing without that wire. The preview provider has a collected unit
suite and all scripts belong to the API TypeScript program. No dependency or CI glob changed.

## Free reproduction

```sh
bunx vitest run --project unit packages/runtime/src/app-test-runtime.test.ts
bunx vitest run --project unit packages/runtime/src/app-test-run.test.ts packages/runtime/src/test-prompt.test.ts
bunx vitest run --project db packages/db/src/postgres-turn-queue.db.test.ts packages/db/src/postgres-event-store.db.test.ts
bun run harness "Exercise the computer tool"
```

The runtime test composes the real runtime, context seam, agent loop, tool executor and object-store flow with a scripted model and fake desktop. It records passing and failing tests, rejection of changed source/approval/model, cancellation, action/observation sequencing, no commit and no automatic repair. The harness command exercises ordinary computer use, not an app test. All are free; database suites use a throwaway local Postgres container.

The new queue kind needs the generated `0013_chunky_midnight.sql` migration. Database tests exercise it through a freshly constructed adapter. Deliberately replacing its ALTER with `SELECT 1` makes app-test enqueue fail. Removing expectation/observation and source-write guards also makes their tests fail. All mutations were restored.

Every new event has schema parsing, issue-path, discriminant and JSON round-trip coverage plus Postgres round trips. Logging, harness formatting, and transcript event tables include the new types. New suites are collected in the unit project and package TypeScript programs. No package dependency, architecture table, hook or CI glob changed. At the time, the benchmark's editing-only test doubles rejected app-test requests and the runtime imported no benchmark code; NapBench has since been retired (tag `napbench-v1`).

## Desktop builds

The desktop image and the runtime that drives it are deployed separately, so the adapter refuses
to drive any machine whose image is not its own build. `DESKTOP_BUILD`
(`packages/sandbox/src/desktop-build.ts`) hashes the start script, the repository modules the
driver bundle inlines, and the desktop package-install command. It does not attest bundled
third-party dependency versions, the builder, or installed system/browser binary versions. Preparing the
template writes it into the image; every driver command first compares the two and, on a
difference, runs nothing and returns `outdated`. The agent is told its computer is unavailable
and why, the Computer pane shows its unavailable state, and owner input is refused as on a
machine without scoped input. Source work can continue when the project has no held computer
reservation.

That covers both ways a machine ends up behind: a deploy ahead of the published template, and a
machine created before the last publication. Republish for the first; close and reopen an
unreserved project for the second once the template is current. A held input reservation is an
exception: the new runtime cannot drain its old-image scope, so turns and project closure stay
blocked. Complete the [controlled desktop build rollout](DEPLOY.md#deploy-a-desktop-build-change)
with the matching old reaper before replacing it.

Changing any of those sources fails `desktop-build.test.ts` until `DESKTOP_BUILD` is updated,
and publication refuses a prepared image whose build is not this checkout's. The deploy order is
in [DEPLOY.md](DEPLOY.md#release-production).

## Verified on a VM

On 2026-11-07 the template was republished from `e35c80cd` (E2B build
`7961b3ba-59c8-4dc8-8f95-9a270e320ff3`, `DESKTOP_BUILD` `a89efce5…`, Chrome 156.0.8078.47) and one
VM ran a full turn and an app test. It ran under the production composition (`bootNap`: the API
and worker processes, a Postgres event bus, the E2B desktop adapter and the R2 object store) with
`anthropic/claude-sonnet-5` on the account's own OpenRouter key; only the database was a local
throwaway. The image's build file matched, so the gate let every command through.

- The build turn made a kanban app (16 tool calls, 201,565 input and 6,438 output tokens, 109 s);
  typecheck and build passed and the job completed as `verified`.
- The app test started the desktop, took four screenshots, recorded two assertions and passed both
  (82,779 input and 1,353 output tokens, 43 s). Annotation times fell on the recording's clock.
- Screenshots and the 44.6-second H.264 recording were stored in R2 and served back through the
  owner routes, the recording by byte range; a seek decoded. Chrome's `--no-sandbox` warning bar
  is gone from the recording.
- The owner stream route returned credentials, and its WebSocket answered `RFB 003.008` through the
  sandbox's public proxy. Owner input while idle applied three actions.
- Deleting the project removed all nine of its R2 objects and destroyed the VM.

**One GiB had almost no headroom, so the machine is now 2 GiB.** E2B's per-VM metrics (one sample
every five seconds) put peak use at 915 MiB of the 976 MiB the guest saw, during the app test, with
the Vite dev server (369 MB RSS), Chrome (about 330 MB across its processes) and the recorder
running. After the test 145 MiB was available, with no swap. No process was killed, but this was a
small app. The template was republished the same day at `DESKTOP_MEMORY_MB` (2,048 MB, build
`5a818218`, same desktop build); a fresh machine from it reports 1,982 MiB to the guest, about a
gigabyte above that peak. The full run was not repeated at the new size until the run below.

### On the hosted deployment, at 2 GiB

On 2026-11-14 the operator recorded all three production services at `f9b123e9` and
republished the template from that commit. The archived artifacts confirm publication and the
deployed-endpoint workflow, but do not include the Render metadata needed to independently
confirm each service revision. E2B build `5429d9bf-4738-49ce-8f79-c6f4f6ef6e5c` kept
`DESKTOP_BUILD` `a89efce5…`, 2 vCPUs and 2,048 MB. Every layer came from the build cache.
Because the desktop build did not change, no machine became `outdated` and the reservation
drain in [DEPLOY.md](DEPLOY.md#deploy-a-desktop-build-change) did not apply.
The [sanitized run evidence](https://github.com/mangit955/nap/blob/pre-slim-2026-12/docs/assets/computer-use/hosted-run-20261114.md) records the archived
results and their limits.

A script drove the public deployment through the web origin's `/backend` path and the API's
WebSocket as a throwaway demo identity. Production's own worker ran the turns,
on `openai/gpt-5.6-luna` (the deployment's free-tier model, on its own key), with R2 object
storage and a VM from the new build.

- The build turn made a kanban board (16 tool calls, 117,510 input tokens of which 104,834 were
  cache reads, 3,809 output, 92 s). The agent opened the desktop itself to look at its work. That
  first cold start took 35 s from `starting` to `ready`. Typecheck and build passed and the job
  completed as `verified`.
- The app test took six screenshots, recorded four assertions and passed all four (80,180 input
  and 1,805 output tokens, 48 s). Each later computer call found the desktop ready in about a
  second. Annotation times ran from 14.6 s to 44.8 s, on the clock of the 50.1-second recording.
- The owner screenshot route returned the stored JPEG. The recording, H.264 at 1024×768, was
  served by byte range (`206`) and in full from R2, and a seek to its midpoint decoded.
- The owner stream route returned credentials, and the WebSocket answered `RFB 003.008` through
  the sandbox's public proxy. Owner input while idle applied all three actions.
- The delete endpoint reported ten R2 objects removed and the VM destroyed. Follow-up checks
  found the test turn's six screenshot keys absent, and E2B's sandbox lookup failed after the
  kill. The build turn's screenshot and the recording were not among the checked keys, so their
  removal rests only on the delete endpoint's count of ten. A complete prefix listing was not retained in the archived evidence.

E2B's per-VM metrics, sampled every five seconds, put the largest recorded sample at
973 of the 1,983 MiB the guest saw. The sample came during the test, as the page reloaded with
the recorder running. About 3.7 seconds later `free`
inside the VM reported 972 MiB used and 1,009 MiB available. The largest processes were the
Vite dev server (451 MB RSS), Chrome (eight processes between 72 and 271 MB; RSS counts shared
pages more than once, so the sum overstates them), Xvfb (83 MB) and ffmpeg (70 MB). The sampled
peak was 3 MiB below the 976 MiB observed in the earlier 1-GiB guest. This 2-GiB run does not
establish whether the same workload would fit or fail at 1 GiB, and five-second samples do not
capture an instantaneous maximum. The app was still small, and no run establishes capacity for
larger ones.

Captured usage and the driver's price constants put model cost at an estimated US$0.016
(build $0.009, test $0.007). The VM ran for under four minutes, estimated at roughly another
US$0.01 of E2B time. These estimates are not provider invoices.

## How fast a computer call is

On 2026-11-30 the scripted app test ran on real E2B machines before and after the runtime stopped
paying for the desktop on every call, three apps twice each, six runs a side, all passed:

```sh
bun run computer:reliability --e2b --allow-spend --max-spend=0.05 --runs=2                    # before
bun run computer:reliability --e2b=nap-perf-scratch --allow-spend --max-spend=0.05 --runs=2   # after
```

The `--e2b` flag and the timing summary came in with this change, so the before run used them
with nothing else changed: the runtime, agent and driver were `main` at `70fd5246`, against the
published template (`DESKTOP_BUILD` `a89efce5…`). That cannot be rerun from today's `main`, whose
runtime drives a newer desktop build and refuses the old template as `outdated`. The after run
used the change against a scratch template built from its desktop sources under another alias
(`a0a86366…`, E2B build `b3e63915`). The spend cap counts model spend only, which the scripted
model has none of; it does not bound E2B machine time. Medians, read from each run's events by
`computer-reliability-timing.ts`:

| From the events | Before | After |
|---|---|---|
| The test turn, `turn.started` to its end | 9.1 s | 5.3 s |
| A run's first computer call, call to result | 2.2 s | 1.2 s |
| Every later call, pooled: an annotated click, then an annotation-only verdict | 3.3 s | 2.1 s |
| The whole test, `test.started` to `test.completed` | 26.8 s | 22.3 s |
| `test.started` to the recording starting: preview check, desktop start, encoder warm-up | 15.3 s | 15.0 s |

A separate probe of single operations on one machine each, five samples a side, put a bare exec
at about 0.3 s from the worker, a warm run of the start script at 1.18 s before and 0.53 s after,
and a cold one at 11.8 s both times. The events cannot show those on their own.

What changed: every call used to run the start script, then one exec per action and one for the
screenshot. Now the coordinator remembers a started desktop and the driver's `run` op does a
call's actions and its screenshot in one process ([sandbox gotchas](gotchas/sandbox.md)). A
turn on an image model starts the desktop as it begins, so an ordinary turn's first look usually
finds it up; a scripted test looks at once, so these numbers do not show that. The cold start is
unchanged, and so is each annotation's read of the recording clock (about 0.35 s). Model time is
not in these figures: the scripted model answers at once.

## How often it passes

[computer-use-reliability.md](computer-use-reliability.md) runs "Test the app" 10 times on each of three
correct apps on the local desktop, classifies every failure, and records the fix for the most common
one. Run it again with `bun run computer:reliability`.

## A free image model

`nvidia/nemotron-3.5-super-vl:free` is on the image-model list, so a turn on it is offered the
`computer` tool and image attachments. It takes effect only where a deployment names it as its
free tier's `NAP_FREE_MODEL`; every model line takes images on its own (`ModelLine.images`). It read a marker from a screenshot placed inside a tool result through
OpenRouter's Messages route, which is the shape the computer tool sends.
`inclusionai/ling-3.2-flash:free` and `particle-ai/particle-1:free` passed the same check and were
not added.

That check is all it passed. Its one "Test the app" run, on 2026-11-15 against a correct cart on
the local Docker desktop, failed: it recorded a plan and two assertions, then spent 22 calls trying
to replace "1" with "3". It held Control and pressed `a` as two separate actions, sent its action
list as a string, and invented an `overwrite` option, and it ran out of turn budget after 281 s
with both assertions untested. That is one observation, not a pass rate.

## Current limits

Machines from a different desktop build report `outdated`. Projects without a held reservation
can close and reopen once the template is current; held scopes require the controlled rollout
above. Desktop behavior, screenshot bytes and model responses in the free checks are fakes. The
app test cards and explicit Fix it UI are separate from the backend.

Actual Computer pane and work-log browser evidence is under [panel review](https://github.com/mangit955/nap/blob/pre-slim-2026-12/docs/assets/computer-use/panel-review/README.md) and [work-log review](https://github.com/mangit955/nap/blob/pre-slim-2026-12/docs/assets/computer-use/work-log-review/README.md). The standalone mockup is design evidence, not proof of the live desktop or recording transport.

Backend gates passed: full tests, typecheck and lint. The existing CSS specificity warning and stale browser-data notice remain unchanged. The app-test runtime, ledger, prompt and target suites appear in `vitest list --project unit`. The 2026-11-07 run used the production composition with a local throwaway database. The 2026-11-14 run exercised the hosted production endpoints at 2 GiB, for one small app.
