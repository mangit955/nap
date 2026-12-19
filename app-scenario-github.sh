#!/bin/bash
# The GitHub half: the linked project's pull request, its pending /nap comment, and the follow-up
# turn that clicking "Ask nap to address feedback" queues. Usage: scenario-github.sh <repo-dir> <label> <projectId>
set -e
cd "$1"
L=$2
v() { bun run verify-nap "$@"; }
v goto "/p/$3"
v click --role button --name "Show right panel"
v click --role button --name "Toggle thread details panel"
v click --role button --name "Git action options"
v click --role menuitem --name "Pull requests"
v click --role button --name "Toggle thread details panel"
v click --role tab --name "Settings"
v wait --text "Rename the notes heading to Fixture notes" --loose --timeout 30000
v shot --label "$L-04-feedback-listed"
v click --role button --name "Ask nap to address feedback"
v wait --text "Follow-up accepted" --loose --timeout 30000
v wait --text "Done. The newest message I read was" --loose --timeout 90000
v shot --label "$L-05-feedback-turn"
echo "$L: github paths done"
