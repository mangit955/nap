#!/bin/bash
# Regenerates the split from base and formats it: python3 split.py, prune unused imports, biome.
set -e
cd "$1"
python3 "$(dirname "$0")/split.py" "$PWD" "$2"
F="apps/web/src/chat/transcript.ts apps/web/src/chat/transcript-items.ts apps/web/src/chat/chat-transcript.tsx apps/web/src/chat/chat-transcript-items.tsx apps/web/src/workspace/thread-details.tsx apps/web/src/workspace/thread-details-rows.tsx apps/web/src/workspace/thread-details-git.ts apps/web/src/dashboard/session-list.tsx apps/web/src/dashboard/session-list-parts.tsx apps/web/src/dashboard/session-actions.ts"
bunx biome lint --only=correctness/noUnusedImports --write --unsafe $F >/dev/null 2>&1 || true
bunx biome check --write $F
wc -l $F
