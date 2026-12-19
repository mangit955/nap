#!/bin/bash
# The same walk on any `verify-nap:up --github` fixture: bash scenario.sh <prefix>, from the repo root,
# with exactly one fixture up. Every capture is labelled "<prefix> NN <what>". Stops at the first failure.
set -euo pipefail
P="$1"
S="$(cd "$(dirname "$0")" && pwd)"
RUN="$(ls -td "$PWD"/.scratch/verify-nap-* | head -1)"
V() {
  local out
  if ! out="$(bun run verify-nap "$@" 2>&1)"; then echo "$out" | tail -4; exit 1; fi
  echo "$out" | grep -v '^\$ ' | grep -v '^url:' | tail -1 || true
}
CDP() { (cd apps/verify-nap && bun "$S/cdp.ts" "$RUN" "$@"); }
V resize --width 1440 --height 900
V signin
V goto /dashboard
V wait --role link --name "Seeded notes app" --loose
V wait --role link --name "Linked PR app" --loose
V shot --label "$P 01 dashboard and draft details"
CDP menu "Seeded notes app" "$RUN/evidence/$P-02-session-menu.png"
CDP select "Seeded notes app"
V wait --role toolbar --name "Selected sessions"
V shot --label "$P 03 bulk bar"
V press --key Escape
V wait --role toolbar --name "Selected sessions" --state hidden
V click --role link --name "Linked PR app" --loose
V wait --role region --name "Version Control"
V wait --role button --name "Changes, not counted yet"
V wait --role link --name "Pull request #10, open"
V shot --label "$P 04 linked project, inline details"
CDP button-menu "Branch nap/linked" "Branch" "$RUN/evidence/$P-05-branch-menu.png"
CDP button-menu "Git action options" "Git action options" "$RUN/evidence/$P-06-git-actions-menu.png"
V click --role link --name "Seeded notes app" --loose
V wait --role region --name "Chat"
V wait --role region --name "Workspace"
V fill --role textbox --name "Message" --value "Add a search box"
V click --role button --name "Send"
V fill --role textbox --name "Message" --value "Make it case-insensitive"
V click --role button --name "Send to the running turn"
V wait --text "Read at this step" --timeout 20000
V wait --role button --name "Stop" --state hidden --timeout 30000
CDP open-folds
V shot --label "$P 07 steer read and tool calls"
V fill --role textbox --name "Message" --value "/compact"
V click --role button --name "Send"
V wait --text "Context compacted" --timeout 30000
V wait --role button --name "Stop" --state hidden --timeout 30000
V shot --label "$P 08 compaction"
V resize --width 1000 --height 800
V wait --role region --name "Workspace" --state hidden
V click --role link --name "Linked PR app" --loose
V wait --role region --name "Chat"
V click --role button --name "Toggle thread details panel"
V wait --role dialog --name "Thread details"
V wait --role link --name "Pull request #10, open"
V shot --label "$P 09 popover details"
CDP button-menu "Choose where to open" "Choose where to open" "$RUN/evidence/$P-10-open-in-menu-in-popover.png"
V press --key Escape
V wait --role dialog --name "Thread details" --state hidden
V shot --label "$P 11 popover closed by Escape"
echo "scenario $P done"
