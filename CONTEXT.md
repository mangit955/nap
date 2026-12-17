# Context

The words this codebase uses for the things it is about: one concept, one name. Each entry says
what the thing is, what it is not, and where it is decided. Why things are shaped this way lives in
the ADR or doc an entry cites, and in `docs/gotchas/`. Add a term when it is actually resolved
(`docs/agents/domain.md`). Retired NapBench terms (Judge, Run configuration, Harness identity,
Product half, Comparison, Route…) are defined in this file at tag
[`pre-slim-2026-12`](https://github.com/mangit955/nap/blob/pre-slim-2026-12/CONTEXT.md#napbench-terms-still-in-use).

## Projects and sessions

**Project**: what a user is building: a name, an owner, files, and at most one sandbox serving it
at a time. Outlives every sandbox it had.

**Session**: one conversation about a project. The workspace opens the project's newest one, so a
link never names a session.

**Name source**: where a project's name came from: `seed` (the first prompt, `titleFromPrompt`),
`model` (a title written later, or by **Regenerate title**) or `user`. Nothing automatic replaces a
`user` name, and a rename beats a title still being written (ADR-0031).

**Settled**: a session the reader has finished with, on the Settled shelf. The reader's
bookkeeping, not a fact about the work: a new request un-settles it, and a running turn cannot be
settled. The API, the store and the reorder `section` call it **done** (`navigation.doneAt`) on
purpose, since renaming a persisted field changes no behaviour; the web maps it in `shelveSessions`.
Not a **Verdict**, not a closed **Job**: a session can be settled with red checks.

**Auto-settle**: the reaper settling a session for its owner: after N quiet days, or when its pull
request merged (`pull_request_merged_at`) after its last turn. Both are owner settings, off by
default. Never a pinned, snoozed, archived or busy session; an ended snooze counts as activity.
Un-settling stamps `auto_settle_floor`, and nothing at or before it settles the session again.

**Woke**: a snooze that ran out on a session nobody has looked at since; shown in the inbox until
opening or dismissing it moves the read watermark past the wake. Never stored: `snoozedUntil` in the past and `readAt` before it.

**Session usage**: tokens a session spent on its completed turns, the project's title and its
returned reviews (outside any turn) (`@nap/shared/session-usage`). Compactions and helpers are inside their turn's total; a
failed turn writes no total and is left out whole. Tokens, not money: the log does not say which model each turn ran on.

**Put away**: a project whose sandbox was destroyed on purpose, its work kept in a **snapshot**.
Not an error and not empty. Opening one starts nothing until a message or **Resume** (ADR-0037).

**Phase** (of a project): *opening*, *idle*, *starting*, *running*, *put away* or *failed*, decided
by `projects/project-phase.ts` from the record, the log and any request in flight. Not the record's
`status` column (one input), and not a **Job**'s phase.

## Turns, jobs and verification

**Turn**: one exchange in a session: a prompt, what the agent does, and exactly one terminal event
(`turn.completed` or `turn.failed`). The unit of budgets, cancellation and commits. The prompt
comes from the user or from failed verification: a repair is a turn. `turn.completed` is the
model's *claim* of done, not the system's finding (ADR-0006).

**Job**: one objective, the durable unit of work across turns: what was asked, its phase, what
was verified, repairs left. Folded from the session's events by `foldJobs` (`@nap/shared`); no
table. Open while *working*, *verifying* or *repairing*; closed as **verified**, **unverified** (no
files changed), **exhausted** (repairs spent, checks red), **abandoned** (cancelled, refused, or an
errored verdict) or *superseded*. Not a benchmark **task** (ADR-0006).

**Verification**: what the system finds, against what the model claims. A turn that changed the
workspace is committed, then the project's checks run, cheapest first, stopping at the first
failure. Pass makes the commit a **checkpoint**; fail opens a repair turn. Bounded by attempts.
App tests and the `computer` tool never change the checkpoint.

**Check**: one command run in the sandbox that *passed*, *failed* or was **absent**. Absent is not
failure: a project with no `test` script has not failed its tests. Discovered from the project,
never declared by the model. Owned by `@nap/verify`; the triple lives in `@nap/shared` (ADR-0007).

**Check output**: what a failed check printed, kept beside its exit code, only on failure. Each
stream has its own budget and keeps its **tail** (the reason comes last, and stdout must not push
out stderr), and says whether it was truncated.

**Verdict**: what a whole run of checks came to: **passed**, **failed** or **errored**. Errored
means nothing was learned about the project (sandbox refused, timeout, cancel, unreachable
preview). An errored run is never written as a verification (`verification.completed` carries no
verdict, and an all-absent one folds to `verified`); the job ends **abandoned**. Comes from
`runChecks` in `@nap/verify` and is never persisted itself.

**Checkpoint**: a *verified* commit. "Is the project valid now" is `HEAD == last checkpoint`.
Every completed turn commits; only a verified one checkpoints. Not a **Snapshot** (where the work is
kept) and not a **compaction checkpoint**.

**Review**: a second model's check of a job's work against what was asked, after checks pass and
before an imported repository's job is published (ADR-0036). Reads and runs, never edits. Only a
**proved** problem (quoted from a command it ran) opens a repair, as a failed `review` check; the
rest are notes. Not a **Helper**. Its cost is `review.completed`, counted in **Session usage**.

**Job brief**: the `<job>` section of the **turn context**: the objective and the verification
failures already seen, oldest first (`renderJobBrief`, `@nap/context`).

**Continue**: what an open job does when somebody next presses Resume. Not **resume**, which
brings a put-away project's sandbox back (`resumeSession`). Nothing continues a job unwatched; a
new message instead closes it as *superseded* (`job.completed { outcome: "superseded" }`) unless
the log already answers it (`closingForNewJob`).

**App test**: a user-approved, system-prompted turn exercising the latest completed job on its
**Computer**. Goal and source commit in `test.started`; assertions declared before input, judged
after a fresh screenshot. Never changes the checkpoint; a failed assertion offers a repair, never
starts one.

**Goal**: what an app test is judged against: usually the job's objective. A job opened by **Fix
it** has the repair prompt as its objective and keeps the failed test's goal, copied from its
`test.started`.

**Test recording**: a video of one app test with timeline annotations. It shows what was tried; it
does not prove an assertion.

## The agent

**Turn context**: what changes per turn (file listing, **skill** listing, **job brief**, memories),
sent at the end of the turn's message so the system prompt stays a cacheable prefix
(`turnContext`, `@nap/context`, ADR-0024). _Avoid_: system prompt, for any of it.

**Stale** (of a past turn): finished, so its tool traffic is emptied from the first build after it
ended, whatever the budget (ADR-0011, ADR-0024). Kept: prose, small arguments, a whole question.
Not **truncation**, the `ContextEngine`'s ladder when a context does not fit.

**Compaction**: replacing older conversation with a summary while keeping the transcript. A
**compaction checkpoint** is the saved summary and its boundary, and says nothing about code.
_Avoid_: checkpoint without the qualifier; deleting history.

**Compaction history**: what summaries replaced, as a plain-text file in the sandbox, entries named
by event number. Derived from the events and rebuilt when missing (ADR-0021). _Avoid_: history file
without the qualifier; transcript.

**Toolset**: the tools one turn is *offered*, chosen from facts about the turn, never preference
(ADR-0020). Not `TOOL_NAMES`, the closed list the log accepts. A tool outside it is refused and the
attempt logged.

**Tool kind**: what a tool is for: read, edit, search, execute, plan, ask, delegate or computer.
A new tool needs a kind.

**Plan**: the agent's visible checklist, replaced whole on change (`plan.updated`). Per turn;
unrelated to a **Job**.

**Plan mode**: a turn asked to plan, not build. It may only look, opens no job, commits nothing and
ends on a **proposed plan**. Chosen per prompt and carried on its turn request, never a setting
(ADR-0025).

**Proposed plan**: a plan mode turn's ending (`plan.proposed`): title and Markdown body. Its fate
(*awaiting*, *approved*, *revised*, *superseded*, *interrupted*) is never stored; it is folded from
the next message by `@nap/shared/plan-mode`.

**Approval**: a prompt naming the plan mode turn it approves. It opens the job that carries the
plan out. Approving a plan no longer awaiting does nothing.

**Steer**: a message sent while a turn runs, joining that turn at its next **step boundary**
(`steer.applied`). Not a turn request, though one with its id becomes the next turn if unread.
A stopped or orphaned turn offers its unread steers back (`steer.dropped`) (ADR-0028).

**Step boundary**: the only place a turn takes anything new in: between model calls once a tool
batch is answered, or when the model stopped with room left to answer. Never inside a batch.

**Skill**: a project folder holding a `SKILL.md`, listed by name and description in the turn
context and loaded with the `skill` tool. Found under `.nap/skills/`, `.agents/skills/` or
`.claude/skills/`. Guidance, never a grant: `allowed-tools` only narrows (ADR-0029). _Avoid_: rule
(directory rules are `AGENTS.md`/`CLAUDE.md`), prompt.

**Question**: a multiple-choice question a turn ends on (`agent.question`). Its answer is the
person's next message.

**Helper**: a smaller model loop a turn hands one task to: *explore* reads and searches, *general*
may also edit and run. Spends the turn's budget and ends with it. Called a subagent in code (`run_subagent`).

**Model line**: a family a vendor keeps shipping (Sol, Opus, Muse Ember); what a person picks. A
turn runs the line's **version**, the newest matching id OpenRouter lists, unless pinned
(`@nap/shared/model-lines`). The version is what is queued, billed and logged. The free tier's
model belongs to no line. **Effort** is chosen beside it.

**Media attachment**: a named reference on a user message: one prepared JPEG, or sampled video
frames with timestamps, travelling with the turn request and event (ADR-0015).

**Background shell**: a command left running, read, typed into and stopped by id over later calls;
outlives the turn, dies with the sandbox.

## Queue and processes

**Turn request**: a durable, queued intent to execute: one row in `turn_requests`, kind `turn`,
`resume`, `publish` or `test`. *queued* → *leased* → *done*, *failed* or *orphaned*, with no path back to
queued. Not a **Job**. Carries whether the asker pays, never their key. A repair is its own turn
under the executing request's lease (ADR-0009, ADR-0017, `docs/scaling-design.md`).

**Session activity**: whether a session has work waiting or executing. The browser observes it and
grants nothing (ADR-0017).

**Lease**: a worker's time-bounded, exclusive claim on a session, enforced by a partial unique
index. Renewal is conditional on request id, owner and state; zero rows means abort now. Losing a
lease never requeues. The in-process `SessionQueue` remains only a second, local line.

**Janitor**: closes out a turn request whose worker never came back, after the lease's **grace
window** (a fence, not a timeout): marks it *orphaned* and closes its unfinished turns. Never
requeues, never closes the job. Not the **reaper**.

**Role**: which part a process plays: **API pod** (serves, executes nothing), **worker** (claims
leases, executes turns) or **reaper** (sweeps). Same composition per role; `all` is the three in
one process. Names a process's job, never a build or image.

**Sweep lock**: the session-level advisory lock, on a connection of its own, that makes the reaper
one sweeper during a rolling update; a process without it does nothing that tick. It
guards the idle sweep and the **GitHub sweep** only; the janitor is safe twice and unguarded.

**Busy**: whether any of a project's sessions holds a lease now (`TurnQueue.anyLeased`), asked by
close, delete and the idle sweep. A filter, not a lock: a turn starting just after loses its
sandbox and restores from the snapshot the sweep took, which beats a wedged sweep blocking turns.

**Viewer**: someone with the workspace open in a *visible* tab (`projects.viewed_at`). Activity,
not busy: it holds off the idle sweep and pushes back the provider's deadline, for at most
`NAP_VIEWER_KEEP_WARM_MINUTES` past the project's last real activity, but never stops a close or
delete. A connected socket alone is not a viewer.

**Drain**: a worker between `SIGTERM` and exit: stops claiming, keeps renewing, waits for running
turns up to the **drain timeout**, then aborts the rest cleanly (jobs *abandoned*). Not
cancellation.

## Events and the browser

**Event**: one durable, ordered fact about a session, identified by `seq`. Appended before it is
published, never the other way round.

**Fanout**: delivering a persisted event to the API pods with subscribers. A notification is a
wake-up carrying `{sessionId, seq}`, never a payload; the durable log is the delivery (ADR-0010).

**Cancel wake-up**: a notification that a request's `cancel_requested` was committed, telling its
worker to renew now. Names a request, cancels nothing itself (ADR-0023).

**Claim wake-up**: a notification that a request may be claimable. Carries and claims nothing
(ADR-0027).

**Session list notice**: a notification that a user's session cards changed, carrying only the
owner's id; tabs reread `GET /sessions` (`@nap/shared/ports/session-list-channel`).

**Session log**: a session's events as one client holds them: one socket, one `seq`, many views.
`useSessionLog`, one per workspace. Not the `EventStore`.

**Transcript**: the conversation a reader sees, folded from a session log by `chat/transcript.ts`
in `apps/web`. A derived view, never state (ADR-0008).

**Replay**: a real session's log kept in `apps/web/src/replay/recordings/` and played at
`/replay/<slug>`, with the starting files, each changed file and static builds standing in for
the preview. Starts no sandbox and calls no model; real sessions only. Not the socket's
catch-up, which the stream code also calls a replay (`useEventStream`, `SessionLog.replayed`).

## Sandboxes and capacity

**Sandbox**: the isolated machine a project is written into and served from. Reclaimable at any
time, so a `preview.ready` in the log never means something is running.

**Snapshot**: the archived filesystem of a put-away project; what a restore rebuilds from.

**Dependency archive**: what a restore's install left, stored beside the snapshot under an exact
key. A cache, used only on an exact match. Not part of the snapshot (ADR-0032).

**Sandbox reservation**: a row holding one slot of the deployment's sandbox ceiling, from before
creation until the sandbox is gone: *reserved*, then *active*, both occupying capacity. The
authoritative ceiling; the API route's count at admission is only a cheap refusal. Never a quota.
A sandbox whose reservation was reclaimed mid-creation is **uncounted** (running and billed, with
no row), the one state the ceiling cannot see, so it is destroyed.

**Turn allowance**: how many turns one person may start in a rolling hour, one `turn_rate_events`
row per accepted turn; a refused attempt records nothing, and `Retry-After` is when the oldest row
leaves. One for each tier, *free* and *paid*, never shared. An allowance is what a person may spend; a
*ceiling* is what the deployment may run at once.

**Reconciliation**: the reaper giving back capacity no ordinary path returned: dead reservations,
reclaimed sandboxes, and unreferenced sandboxes past a grace window. Only the last destroys
anything. Not a **PR refresh**.

**Thumbnail lane**: where a project's picture is taken, after the turn gives its lease back.
Best-effort; never keeps a sandbox alive or makes a session busy (ADR-0022).

**Preview**: the user's app, running in a sandbox at a URL announced by `preview.ready`. The
announcement's `seq`, not its URL, identifies which preview.

**Computer**: the desktop inside a project's sandbox (`SandboxDesktop`), driven by the `computer`
tool (ADR-0018, `docs/computer-use.md`).

**Input scope**: one single-use ownership of a Computer's input, reserved durably before dispatch:
lazily by a model attempt, once by an owner batch. Unknown completion keeps the project's admission
fence until a matching remote drain proof clears it. Closing a scope permanently revokes delayed
input for it. Recovery never replays input or destroys source.

**Abandoning a Computer**: the owner's way out when a held input scope never proves its drain:
after one more failed drain attempt the reservation is deleted, the project forgets the machine,
and the next turn restores the last snapshot onto a fresh one. Unlike *closing*, it takes no
snapshot, so changes since the last one are lost (even a committed turn's), and every session of
the project gets a notice in its log.

## GitHub and the web edge

**Installation**: one GitHub App installation, bound to the Nap owner who connected it; the UI
says **GitHub connection**. Only a GitHub 404 marks it *removed* (`docs/github-integration.md`,
ADR-0033).

**Repository job**: the GitHub side of a job in an imported project: its `nap/<job-id>` branch,
commits and pull request. A row in `repository_jobs`.

**Publication**: pushing a repository job's *verified* commit and opening or finding its draft pull
request, under the session's lease. Never a force-push, never an unverified commit.

**PR refresh**: rereading one repository job's pull request and recording what it found, including
**PR feedback**. Not reconciliation.

**PR feedback**: a failed check or a `/nap <instruction>` comment, held *pending* until the owner
approves it into a turn request. A webhook never starts a turn.

**Webhook inbox**: the table signed GitHub deliveries land in, read by the **GitHub sweep**. An API
pod never calls GitHub for a webhook.

**GitHub sweep**: the reaper's third timer, behind the sweep lock: drains the webhook inbox, then
refreshes stale pull requests. Only when a GitHub App is configured.

**API proxy path**: `/backend` on the web origin, forwarded to the API; `NAP_API_URL` is this
address, so the session cookie is first-party.

**Stream ticket**: a one-minute signed proof of who is opening one session's `/ws`, carried in the
query string to the API's own host. Worth nothing on any other route.

## Public benchmarks

Measuring Nap's agent on benchmarks others wrote (Terminal-Bench, under Harbor); see
`harbor/README.md`.

**Task**: one benchmark's specification of work to be repeated. Not a **Job**, which is work done
once; the two keep different names.

**Run**: one Benchmark workflow execution over a task set: one trial per task, each a Nap session
of turns. Never say run for a turn, or session for a run.

**Trial**: one task within a run, as Harbor sees it, with a `<trial>/` folder of its own. A **job
directory** is a run's folder: its `lock.json` and one folder per trial, with the file names
`harbor/README.md` lists.

**Reward**: Harbor's verdict on one trial, 1 or 0 from the task's hidden tests
(`verifier/reward.txt`). A trial with no reward is left out of claimed-done and counted beside it.

**Task set**: a locked, seeded draw of a benchmark's task ids. **Test** is reported and never tuned
against; **dev** is disjoint. A new draw is a new set.

**Claimed done**: a trial whose turn ended `turn.completed`, set against the hidden tests' reward.

**Provider cut-off**: a trial refused by the provider on billing grounds; reported apart, still a
failure in the headline. Not a rate limit.

**Rerun**: a run of some tasks of a set, named `-rerun`, replacing cut-offs. **Combined run**: a
run with only its cut-offs replaced by a rerun's trials (`harbor-combine.ts`).

**Task machine**: the machine a benchmark built for one task, where Nap's agent runs (`machine:
"task"`). Not a **Sandbox**; its command guard refuses only what would end the machine.
