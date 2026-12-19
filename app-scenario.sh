#!/bin/bash
# Drives one verify-nap fixture (started with --github) through the paths this PR's moved code
# serves: the Postgres turn queue (a follow-up, a steer read mid-turn, a stop) and the GitHub
# tables (the linked project's pull request, its pending feedback, the follow-up it queues).
# Usage: scenario.sh <repo-dir> <label>; run from anywhere, after `verify-nap:up --github` is ready.
set -e
cd "$1"
L=$2
v() { bun run verify-nap "$@"; }
v doctor
v signin
v fill --role textbox --name "API key" --value "sk-or-v1-verify-nap-fixture-key-FAKE" || true
v click --role button --name "Save key" || true
v wait --role link --name "Seeded notes app" --loose --timeout 60000
v click --role link --name "Seeded notes app" --loose
v wait --role textbox --name "Message" --timeout 60000
# Follow-up and a steer read mid-turn: claim, lease, steer admission, take, settle.
v fill --role textbox --name "Message" --value "Add a search box"
v click --role button --name "Send"
v fill --role textbox --name "Message" --value "Make the search box case-insensitive"
v click --role button --name "Send to the running turn"
v shot --label "$L-01-steer-waiting"
v wait --text "Read at this step" --timeout 20000
v wait --role button --name "Stop" --state hidden --timeout 30000
v wait --text "Done. The newest message I read was" --loose --timeout 30000
v shot --label "$L-02-steer-read"
# Stop: requestCancel on the leased request.
v fill --role textbox --name "Message" --value "Add tags"
v click --role button --name "Send"
v click --role button --name "Stop"
v wait --role button --name "Stop" --state hidden --timeout 15000
v wait --text "You stopped this turn." --timeout 15000
v shot --label "$L-03-stopped"
echo "$L: queue paths done"
