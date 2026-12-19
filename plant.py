"""Plants one change at a time in the working tree, runs verify.ts, expects it to fail, restores."""
import subprocess, sys
root = sys.argv[1]; verify = sys.argv[2]
W = "apps/web/src/"
plants = [
  ("header deleted", W+"chat/transcript.ts", "/**\n * Turning an event log into the things a reader sees.", "/**\n * Turning an event log into things."),
  ("class name", W+"workspace/thread-details-rows.tsx", 'className="t3-td-row" data-locked=""', 'className="t3-td-rows" data-locked=""'),
  ("JSX copy", W+"chat/chat-transcript-items.tsx", "Send again", "Send it again"),
  ("dep array", W+"workspace/thread-details-rows.tsx", "}, [open, onClose, anchor]);", "}, [open, anchor]);"),
  ("toast verb in sessionActions", W+"dashboard/session-list-actions.ts", '"Archived",', '"Archive",'),
  ("two hooks swapped in SessionList", W+"dashboard/session-list.tsx",
     "  const [renamingId, setRenamingId] = useState<string>();\n  const [dialog, setDialog] = useState<SessionDialogRequest>();",
     "  const [dialog, setDialog] = useState<SessionDialogRequest>();\n  const [renamingId, setRenamingId] = useState<string>();"),
  ("a row's key", W+"dashboard/session-list.tsx", "        key={row.projectId}\n        id={row.projectId}", "        key={row.name}\n        id={row.projectId}"),
  ("UNLANDED_STEERS", W+"chat/transcript-items.ts", '  "undelivered",\n]);', ']);'),
  ("COPIED_MS", W+"chat/chat-transcript-items.tsx", "COPIED_MS = 1600", "COPIED_MS = 1601"),
  ("working", W+"dashboard/session-list-actions.ts", 'row.activity === "queued"', 'row.activity === "waiting"'),
  ("a comment", W+"workspace/thread-details-git.ts", "The project's repository and jobs, for the card alone.", "The project's repository and jobs."),
  ("call argument", W+"dashboard/session-list.tsx", "sessionActions({ onApply, byId, now, onDelete })", "sessionActions({ onApply, byId, now: Date.now(), onDelete })"),
  ("import retargeted", W+"chat/chat-transcript-items.tsx", 'import { Check, Monitor } from "lucide-react";', 'import { CheckCheck as Check, Monitor } from "lucide-react";'),
  ("inline vs popover", W+"workspace/thread-details.tsx", 'useState<DetailsPresentation>("popover")', 'useState<DetailsPresentation>("inline")'),
  ("use client dropped", W+"workspace/thread-details-rows.tsx", '"use client";\n', ''),
  ("re-export dropped", W+"chat/transcript.ts", 'export { UNLANDED_STEERS } from "./transcript-items.ts";\n', ''),
  ("reworded comment edited further", W+"chat/transcript-items.ts", "apart in the fold (`transcript.ts`) rather", "apart in the fold rather"),
  ("a word in a rewrapped comment", W+"chat/transcript-items.ts", "a fact about the log, and it is the whole", "a fact about the log, and it is most"),
  ("fold order", W+"chat/transcript.ts", "        stepsById.set(step.toolCallId, step);\n        openStep = step;", "        openStep = step;\n        stepsById.set(step.toolCallId, step);"),
]
before = subprocess.run(["git", "diff", "HEAD"], cwd=root, capture_output=True, text=True).stdout
caught = 0
for name, path, old, new in plants:
  full = f"{root}/{path}"
  text = open(full).read()
  assert text.count(old) == 1, (name, text.count(old))
  open(full, "w").write(text.replace(old, new))
  r = subprocess.run(["bun", verify, "f3a5e483"], cwd=root, capture_output=True, text=True)
  open(full, "w").write(text)
  hit = [l for l in r.stdout.splitlines() if l.startswith(("DIFFERS", "IMPORT", "ONLY", "R1:"))]
  ok = r.returncode != 0
  caught += ok
  print(f"{'CAUGHT' if ok else 'MISSED'}  {name}: {hit[0] if hit else ''}"[:170])
print(f"{caught} of {len(plants)} planted changes caught")
r = subprocess.run(["git", "diff", "HEAD"], cwd=root, capture_output=True, text=True)
print("working tree unchanged by the run:", r.stdout == before)
