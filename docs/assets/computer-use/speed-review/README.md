# Computer speed review: the chat and the Computer pane

Captured 2026-11-30 from `bun apps/api/scripts/computer-preview.ts` (the real web app, API, queue,
worker and Postgres, with a scripted model and a fake desktop) at `5b0a3ba6`, in a browser.

- `01-finished-turn-one-line-no-card.png`: the seeded turn opened. Its computer call is one
  work-log line ("Used computer - 2 actions and changed 1 file"). The seeded screenshot used to
  be a full-width card under it.
- `02-live-test-one-line.png`: **Test the app** running. The call in progress is one line ("Used
  computer - 3 actions"), and the screenshot it took has not split it.
- `04-pane-newest-frame-under-failure.png`: the Computer tab after the test. The preview has no
  live VNC, so the live view fails. The newest screenshot now stays under "Failed to connect /
  Retry", where an empty frame used to be.
