# packages/sandbox

Rules for every edit here. Before touching E2B, snapshots, the desktop or the reaper's destroy
path, list the rest with `bun run gotchas sandbox` and read the ones that touch your change.

- **Model text that reaches a command line is quoted with `shellQuote`**, except `run_command`'s
  own command, which the safety guard judges. On the sandbox `/bin/sh` is dash.
- **The agent loop's per-call work uses a port method that answers "missing"**, never `exec`; list
  a project with `SandboxManager.listTree` once.
- **E2B stops a command after 60s unless told, and kills a sandbox five minutes after creation
  unless kept alive.** Aborting a command does not stop what it started.
- **A snapshot bundle is always the whole history**, and a failed snapshot never fails the turn.
- **The reaper destroys only sandboxes it can account for as ours and orphaned.**
- **`template/` is the user project's template, published by hand** (`bun run template:build`),
  never by a test; its `AGENTS.md` is a design brief for user projects, not for this repo. A
  template change moves the prompt's facts with it (`bun run gotchas model template`).
- **A bound port is not a loadable preview.**
