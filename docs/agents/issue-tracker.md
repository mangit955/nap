# Issue tracker: GitHub

Issues live in `mangit955/nap`. Use `gh`, which finds the repo from the clone.

## Conventions

- **Create**: `gh issue create --title "..." --body-file - <<'EOF'` for a multi-line body. A skill's
  "publish to the issue tracker" means this.
- **Read**: `gh issue view <n> --comments`. A skill's "fetch the relevant ticket" means this.
- **List**: `gh issue list --state open --json number,title,body,labels,comments`, with `--label`
  and `--state` filters.
- **Comment**: `gh issue comment <n> --body "..."`. **Label**: `gh issue edit <n> --add-label "..."`
  / `--remove-label "..."`. **Close**: `gh issue close <n> --comment "..."`.
- Issues and PRs share one number space, so a bare `#42` may be either: try `gh pr view 42`, then
  `gh issue view 42`.

**PRs as a request surface: no.** _(`/triage` reads this flag. Set it to `yes` to triage external
PRs too, with the `gh pr` equivalents of the commands above, skipping authors whose
`authorAssociation` is `OWNER`, `MEMBER` or `COLLABORATOR`.)_

## Wayfinding operations

Used by `/wayfinder`. The **map** is one issue; its **children** are the tickets.

- **Map**: an issue labelled `wayfinder:map`, holding the Notes / Decisions-so-far / Fog body
  (`gh issue create --label wayfinder:map`).
- **Child ticket**: linked to the map as a GitHub sub-issue (`gh api` on the sub-issues endpoint),
  labelled `wayfinder:<type>` (`research`/`prototype`/`grilling`/`task`), assigned to whoever
  claims it. Where sub-issues aren't enabled, list the child in the map body's task list and put
  `Part of #<map>` at the top of the child.
- **Blocking**: GitHub's native issue dependencies:
  `gh api --method POST repos/<owner>/<repo>/issues/<child>/dependencies/blocked_by -F issue_id=<id>`,
  where `<id>` is the blocker's database id (`gh api repos/<owner>/<repo>/issues/<n> --jq .id`),
  not its `#number` or `node_id`. `issue_dependencies_summary.blocked_by` counts open blockers,
  the live gate. Where dependencies aren't available, put `Blocked by: #<n>, #<n>` at the top of the
  child. A ticket is unblocked when every blocker is closed.
- **Frontier query**: the map's open children, minus any with an open blocker or an assignee;
  first in map order wins.
- **Claim**: `gh issue edit <n> --add-assignee @me`, the session's first write.
- **Resolve**: `gh issue comment <n> --body "<answer>"`, then `gh issue close <n>` (a ticket
  resolved by a PR closes at merge through `Closes #<n>` instead), then append a pointer (gist and
  link) to the map's Decisions-so-far.
