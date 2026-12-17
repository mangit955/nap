# Gotchas: Web and UI

Read before touching `apps/web`: components, the landing page, browser checks.

- **A `.test.ts` under `apps/web` runs in Node with no DOM; web tests are `.test.tsx` even without JSX.** No `web` test can open a real WebSocket (undici's `Event` breaks jsdom's `EventTarget`), so `useEventStream` takes a socket factory.

- **One event-stream subscription per workspace, held by `useSessionLog`.** Each `useEventStream` call is its own socket. `resume-flow.test.tsx` counts sockets, including global ones through `sockets().countGlobalToo(vi.stubGlobal)`.

- **What a project is doing is `projects/project-phase.ts`, a pure function whose clause order is the contract.** Its cases are single frames jsdom cannot show, so only its own test guards them.

- **jsdom parses `<dialog>` but implements neither `showModal` nor `close`;** stub both to toggle `open`. The stub hides the focus trap, Escape and inert backdrop, which are the reasons to use a real `<dialog>` at all. Close on backdrop click with native `closedby="any"`, not a click handler.

- **Build fixture events once and reuse them when a test compares two renders.** Fresh events renumber `seq`, so the preview's frame key moves on every rerender.

- **Check the markup can hold the assertion.** One text node per `<pre>` defeats per-line `getByText`; `<summary>` has no role (query the `<details>`' `group`); `role="log"` on a `<ul>` orphans its `listitem`s.

- **Shiki splits a highlighted line into token `<span>`s, so `getByText` finds none.** Assert on a container's `textContent`.

- **Every failure's wording lives in `apps/web/src/errors/failure-copy.ts`.** It is a `Record` over the reason union, so a new reason fails typecheck. Retry is offered only when the copy says `recovery: "retry"`, and only with that turn's own user message, which `buildTranscript` folds onto the turn-end item. A refused social sign-in shows neither the raw code nor the provider's description.

- **Behind the `/backend` proxy:** both ends pass `…/backend/api/auth` to better-auth explicitly; caching is off for `/backend/*`; `/ws` stays on Render's host with a stream ticket, because Vercel does not forward upgrades.

- **A sign-in that answers 200 is not proof of a session.** `LiveSignIn` asks `sessionSurvived` before navigating, detecting the dropped cookie rather than the browser. The check fails open, and an HTTP error is a blip, not a dropped cookie. Release the held button on a `pageshow` with `persisted` true.

- **The rim light (`apps/web/src/glow/`) has traps CSS will not report.** Every animated angle must be a registered `@property` in `globals.css`, or the gradient jumps. `use-pulse.ts` restarts by writing `data-playing` false, then true two `requestAnimationFrame`s later. A palette roll writes rim properties only (`palette.test.ts`). It is checked by eye.

- **`background-clip: text` shows nothing when the clipped text animates.** Put the clip and the animation on different elements.

- **Check animations in a real browser over CDP, not with `--virtual-time-budget`**, which does not advance CSS animations and shows every element holding its first frame.

- **The transcript is folded twice (`transcript.ts`, then `timeline.ts`), and every group or fold id is the key of the item it opened with.** Keying to the newest member snaps an open group shut mid-turn. The live row's id is fixed. A command exiting non-zero is `ok: true`; use `entryFailed`. Expanders are buttons with `aria-expanded`; `expandAll` opens them in tests.

- **`useTranscriptScroll` compares against the previous scroll height, in a `useLayoutEffect` triggered by one `signal` value.** Tests define `scrollHeight`, `clientHeight` and `scrollTop` and drive the real sequence.

- **A sent message is held at the top by end space sized each pass, not by a scroll lock.** The rules are in `chat/transcript-scroll.ts`. Chrome's scroll anchoring and floor clamping move `scrollTop` without a reader scrolling. Prompt bubbles carry `data-turn-prompt`.

- **The transcript attributes messages by `turnId`, never by position.** A turn's prompt is logged before the `turn.started` saying who wrote it. With no `turn.started` in view, a message is the user's.

- **A turn boundary is a plain `<div>`, not `role="separator"`**, which is for widgets (the pane splitter). An `aria-label` is not text content.

- **Anything that clips is `position: relative`**, because a static clipping box does not contain an absolutely positioned `sr-only`. `useDocumentScrollLock` clamps `html` and `body` while a shell is mounted.

- **State that must survive a move between pages lives in `app/(app)/layout.tsx`**, because Next remounts a page whose segment changed. The workspace's reset is `key={projectId}` on `AppShell`, which `project-switch.test.tsx` guards. A page reaches the frame through `useAppFrame`. Every in-app sidebar caller passes `onSelectProject`; without it a row is a plain link and a full document load. Run `bun run verify-nap:frame-check` after changing the frame or bumping `next`.

- **The sidebar switches projects with `history.pushState`, so read the project from the pathname (`useOpenProjectId`), never from params**, which keep naming the first project.

- **The dashboard enters the workspace at static `/p/new`, then `replaceState`s to `/p/<id>`.** The way in is recorded in `workspace/workspace-entry.ts`, and the record is not cleared after. Check `window.location`, not `usePathname`, which lags. `next dev` runs effects twice, so take a failed start's reason only from an uncancelled effect.

- **The composer's glide into the workspace is a FLIP (`useSendGlide`), because neither kind of view transition survives Next's navigation.** React's `<ViewTransition>` never calls `startViewTransition` for this `router.push`, and a hand-made `document.startViewTransition` stalls the navigation. Only a frame at `/p/new` entered by a start plays it, within a second of the send. A frame leaving mid-glide hands over its drawn box and progress. Only the composer moves, its translate clamped to every clipping box; overflow is never touched. A `ResizeObserver` re-aims until it lands. The starting view's panel layout is never saved and is handed to the project (`handOverPanelLayout`). Read a probe's transform after paint.

- **A remembered project's log (`hooks/remembered-logs.ts`) is drawn only by the transcript, never handed to `events`.** Doing so points the preview at a swept sandbox and replays old events as news; `use-session-log.test.tsx` fails if any fold reads it. Sign-out and delete clear it; `testing/setup.ts` clears it after each test.

- **Account data and known project records are tab-wide module state.** Every key change goes through `keyChanged`. Running, put away or gone always comes from the record, never the cached list. Sign-out empties both and closes `/ws/account`.

- **Refresh keys count only events after the replay (`hooks/after-replay.ts`), unless a replayed notice is under a minute old.**

- **A folder under `app/` starting with `_` is private and never routed.** A throwaway route for looking at panes against fixtures must not be one.

- **Replies fade in by `@starting-style`, so what fades is what React inserts.** Key a folded passage to the `seq` it opened with; a passage is live when it is the last item, nothing more. The lit "Thinking" label comes from `data-spotlight-text` via `::after`, not a second text node.

- **Scale a fixed design space with `useSpaceScale`, never `scale: calc(100cqw / 880)`**, which is invalid, and whose Tailwind arbitrary forms compile to no rule. Read computed styles over CDP when a layout looks right without reason.

- **Start visible; hide only once something can bring it back.** A still frame (server HTML, reduced motion, no JavaScript) must not write state only an animation clears. `useReveal` follows this; `landing-css.test.tsx` checks reduced-motion rules.

- **The landing demos use the product's real components; turn off product behaviour with a `ShowcaseContext` field (`ui/showcase.ts`), never CSS aimed at product markup.**

- **`getByText` sees inside `aria-hidden`.** Assert hidden-ness with `closest("[aria-hidden='true']")`, or query by role.

- **The sidebar draws pending actions as a queue folded over the server's list (`projects/navigation-overlay.ts`), never by editing rows.** Writes go one at a time, reading the revision confirmed when sent. A settle is stamped no earlier than the row's newest request.

- **`min-w-0` lets a flex item shrink to nothing while its text still paints.** Only `sidebar-drag.integration.test.ts`, which measures painted chips from 208 to 420px, catches overlaps; jsdom lays nothing out.

- **Sidebar dragging has four browser-only fixes; keep each.** A modifier anchors the row to its top, read in `onDragStart`. No `DragOverlay`. `overflow-clip` on the list. Drop targets are re-measured every 50ms by `DroppableMeasurements`, never dnd-kit's own timer, which outlives unmount. `swallowNextClick` stops the link after a drop. dnd-kit's `CSS` shadows `CSS.escape`.

- **The drag layer is a dynamic `import()`, so `preloadDrag` starts it before rows draw.** Late arrival remounts rows and drops focus.

- **On touch a lifting finger fires `pointerleave` before the click**, so the session menu ignores touch pointer-leave and a submenu owner only opens. Test at a real 390px with touch emulation and `mobile: false`.

- **The preview's frames are keyed by identity, never by role, and never reordered.** Either reloads the frame. jsdom fires no iframe `load` and applies no stylesheet, so a frame's hidden and loaded styles are inline.

- **The event stream commits in batches.** A replay commits at `ready`; a live event lands after `LIVE_BATCH_MS`, so wait or advance timers. A render-count assertion delivers one frame per `act`. The first file listing is immediate; later ones wait `LISTING_DEBOUNCE_MS`.

- **Polls run on `hooks/poll-loop.ts`: one read at a time, none while hidden.** The socket cannot replace the idle activity read, since a queued request writes no event. New events bring the read forward with `soon`, never restart it. An unchanged answer must not set state. `testing/page-visibility.ts` fakes visibility.

- **React Compiler silently skips some components and silently changes impure ones it compiles.** A clock read during render is cached once per mount, and discarded state set on a timer no longer re-renders. `test/react-compiler-purity.test.ts` catches direct reads but not reads in helpers such as `relativeTime`. Web tests run compiled code.

- **Glass edges are T3 Code's flat hairlines, one `--*-rim` token per surface.** A top catch-line belongs only on the composer and dialogs.

- **Two Tailwind utilities for one property on one element: generated CSS order decides.** Keep a property's utilities in one place per state, as the session menu's `TONE` does.

- **The turn minimap finds bubbles by `data-turn-prompt`, and a click scrolls through `useTranscriptScroll`'s `jump`, never a bare `scrollTo`.** A jump ends when `scrollTo`'s promise says it arrived, never by guessing from inputs. Only where `scrollTo` returns no promise does 150ms without a `scroll` event stand in, and a busy main thread can end a jump early there. Lit ticks are written to the DOM from a rAF-throttled listener, not state.

- **Links inside the app are `next/link`.** `<Link>` cancels the click in React's handler, so a document listener must use the capture phase; nothing under `app/settings/` may read the request (`app/settings-static.test.ts`). The exception is `dashboard/draft-rows.tsx`, a plain anchor on purpose: a `<Link>` to the route already open does not remount it, and the composer reads `?draft=` only on mount.
