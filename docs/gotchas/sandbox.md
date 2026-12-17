# Gotchas: Sandbox and storage

Read before touching `packages/sandbox`, `packages/storage`, snapshots, the desktop, the reaper.

- **A transport failure is not physical completion.** Computer input holds its project reservation until a matched scope-drain proof allows a conditional clear, and cleanup checks every key and button. See ADR-0018.

- **Chain mousemove and click in one xdotool call.** A separate mousemove to the pointer's current position can time out, and the click never happens.

- **Observe the DOM from `body`, not a prefix of the document**, falling back to the root and marking truncation: a page's head can fill the allowance before any visible content.

- **Classify debugger targets by URL.** Chrome's own UI (an omnibox popup) can be the first `page` target.

- **ffmpeg's `-fs` is a threshold, not the final size**: leave headroom below the output ceiling. Track the encoder's PID and start ticks; killing only its timeout monitor left it running.

- **No nested repetition in a base64 regex**: it overflowed on a valid maximum-size video. The protocol uses an alphabet check plus a length limit, tested at maximum size.

- **Chrome's `URLAllowlist` takes scheme, host and port, not a trailing `/*`**, which blocked the intended dev server.

- **An upload's announcement event is never the only index of its object.** An upload can succeed and its event append fail. Screenshot and recording keys are derived from the earlier tool call or `test.started`, which is drained before upload, and project deletion keeps the log until every object delete succeeds. Playback needs an available recording event, not only a test start.

- **A test recording that fails to start is logged, never shown; only the desktop start is retried.** Read the log's `error`, not `code` (nearly always `unavailable`). The begin is never retried, because a lost reply may still be spawning ffmpeg. A warm-up screenshot runs ffmpeg before the begin.

- **A thumbnail is taken only when the sandbox is known to be up: at a committed turn's end and at a resume that created one.** The thumbnail lane takes it after the lease. Its key is derived from the project id, so `deleteProject` removes it explicitly. Unset `NAP_CHROME_PATH` disables capture. The client's `<img>` needs `crossOrigin="use-credentials"`; `next/image` cannot carry the cookie.

- **E2B's contract differs from ours in three places.** `commands.run` throws on non-zero exit (the adapter returns it as data); `AuthenticationError` is not a `SandboxError`; an invalid id shape is a 400, not a 404.

- **E2B stops a command after 60s unless told, and aborting does not stop what it started.** Name a limit from `packages/shared/src/command-windows.ts`. Pass `stopOnGiveUp` to run the command in its own process group and signal the group. A stopped command exits non-zero, so check the signal before reading exit codes, and never infer a cancel from the error, which is `timeout` either way.

- **A backgrounded command redirects its whole group**: `(cd dir && exec nohup server) </dev/null >log 2>&1 &`. Otherwise the subshell holds E2B's output pipes and the call waits 60s and fails. Test such commands under `bash`; CI's `/bin/sh` is dash and passes the broken form.

- **The project template is published by hand (`bun run template:build`), never by a test.** It is outside our tsconfigs; only the integration suite typechecks it.

- **A desktop is started once per process, and a stretch checks it from files before taking any lock.** It answers `not_started` having sent nothing, and input is never resent. Don't move that check after the lock, and never infer `not_started` from a transport failure.

- **An `outdated` refusal is the build check working; republish the desktop image.** Don't set `DESKTOP_BUILD` to the published value or loosen the gate. A new driver import must join `DESKTOP_SOURCES`, which a test checks.

- **Editing the template's `scripts` takes a rebuild, and old projects keep the old manifest.** `@nap/verify` discovers checks by script name; nothing in the free suite can see the published image.

- **Template design changes move three things together:** `src/index.css` tokens, the template's `AGENTS.md`, and `TEMPLATE_FILES`. The `@/` alias is declared in both `tsconfig.json` and `vite.config.ts`. A Tailwind class naming a missing token compiles to nothing; `test/template-design.ts` checks the palette's contrast.

- **A turn's commit is one command; script it in fakes with `scriptGit` or `COMMIT_COMMAND`.** Its last line is a sha or `NOTHING_TO_COMMIT`, and anything else is an error, so a fake answering `""` fails loudly. The flag spellings keep tests' `/git rev-parse HEAD/` patterns from matching it.

- **A snapshot bundle travels as a file both ways and is always the whole history.** Fakes answer `BUNDLE_COMMAND` with `bundled(head, bytes)` and `RESTORE_COMMAND` with `restored(before, after)`. Incremental bundles were rejected: a restore would need the whole chain.

- **Anything from a model that reaches a command line is shell-quoted with `shellQuote`**, except `run_command`'s own command, which the safety guard judges. Test quoting by running hostile input through a real `sh`.

- **A bound port is not a loadable preview.** Wait on `waitForPreview`, which polls the public URL for 200; `getPreviewUrl` only composes an address.

- **A new sandbox's `preview.ready` is started, never awaited, and the sink keeps it in bounds.** It precedes the first ending emitted after it, settles before verification, and nothing is written after the runtime returns (`sink.settle()` in a `finally`). Only the creating call waits the full timeout; a running, unannounced sandbox gets `PREVIEW_RECHECK_MS`. A cold open settles its announcement under its lease, so a message sent meanwhile waits up to `PREVIEW_TIMEOUT_MS`: a known cost, which dropping the settle would turn into a write after the lease. Assert the rule (`testing/preview-announcement.ts`), not its log position.

- **A snapshot that is missing falls back to the template; a store that cannot be reached fails the open.** Falling back on an outage lets the next teardown snapshot emptiness over good work.

- **A reopen skips the install only when a key proves the dependencies match.** The key hashes the committed install inputs and toolchain. Installs use `--backend=copyfile`. An archive is made only from an install a restore ran, never from a live turn's `node_modules`. Fakes answer `INSTALL_COMMAND`, `OFFLINE_INSTALL_COMMAND`, `ARCHIVE_COMMAND` and `PACKAGE_ARCHIVE_COMMAND`. `storeArchive` never rejects, so tests await `dependencyCacheWrite`. See ADR-0032.

- **E2B kills a sandbox five minutes after creation unless kept alive.** Create with `timeoutMs` and pass `keepAliveMs` to `resume`; never a separate `extendTimeout`, which `acquire-sandbox.test.ts` rejects. A wrapper forwarding `resume` must forward its options.

- **A visible tab viewing a project is activity, recorded as `projects.viewed_at`.** Not the socket being open (background tabs answer pings), not `updated_at` (the keep-warm cap is measured from it), and not `extendTimeout` (it can shorten a deadline).

- **The E2B handle cache drops a handle on `not_found` or `timeout`, and is capped at `HANDLE_CACHE_LIMIT`.** A reconnect sends the SDK's five-minute keep-alive, so the thumbnail lane can extend a sandbox. The reaper's idle threshold must stay below the sandbox TTL; `env.ts` refuses to boot otherwise.

- **The reaper destroys only E2B sandboxes it can account for as ours and orphaned.** A failed read of the reference set returns at once; nothing younger than five minutes is touched; a sandbox with no `projectId`, or one this database has never heard of, is left alone (`harness --real` shares the account).

- **R2 errors map by name and status, and `not_found` and `unavailable` stay apart.** Restore falls back on the first and refuses on the second. The SDK sets no timeouts: `createR2Client` sets them, plus per-operation deadlines, because Bun 1.3.13 ignores the idle limit. `expectContinueHeader: false` is required. `r2-client-timeouts.test.ts` uses a real socket.

- **In the E2B base image `/usr/local/bin` precedes `/usr/bin`**, so tooling installed to `/usr/bin` must be relinked.

- **Deleting a project destroys sandbox, then objects, then rows.** Snapshot rows are the only index of the objects. Stop before the database if any object delete fails; a retry is safe.

- **A committed turn snapshots at its end; a failed snapshot never fails the turn or shows.** `tearDownProject` reuses an unchanged snapshot, but a failing `latestFor` falls through to capture.

- **Destroying a sandbox appends `preview.stopped` to every session of its project; resuming is a queued request under the lease.** Resume failures are a `system.notice`, never `turn.failed`. Open applies the same sandbox quota as a turn.

- **Opening a project is the only thing that continues a job, and `continuationFor` is pure.** The restored workspace's HEAD outranks the log's sha. A round begun and never answered is finished, not begun again (`announce: false`); a job left `repairing` is repaired from the recorded failure. Open resolves model access like a turn.

- **A test writing to the real bucket deletes every key it wrote**, collected from `snapshots.listFor`. Orphans are found only by joining `ListObjectsV2` against `snapshots`.

- **On the sandbox, `/bin/sh` is dash: write `kill -TERM "-$pid"`, never `kill -TERM -- -PID`.** Test shell scripts on Debian too (`node:24-bookworm`); `setsid` is absent on macOS.

- **List a project with `SandboxManager.listTree` once, never a `listFiles` walk or an `exec`.** Git lists tracked and untracked in two calls, tracked first, and subtracts paths deleted on disk. Output reaching the 1MB ceiling is a failure, not a listing.

- **What the agent loop does on every tool call uses a port method that answers "missing", never `exec`.** `InMemorySandboxManager` throws on unscripted commands.

- **A file outside `/home/user/app` is gone when the sandbox is replaced**; snapshots hold only the project's git history. Treat such state as a cache regenerated from events, as compaction history is. See ADR-0021.
