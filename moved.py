"""Counts added lines git marks as moved, per split, and prints the rest. Usage: python3 moved.py <base> <head>"""
import re, subprocess, sys
base, head = sys.argv[1], sys.argv[2]
GROUPS = [
    ["packages/db/src/schema.ts", "packages/db/src/schema-github.ts"],
    ["packages/db/src/postgres-turn-queue.ts", "packages/db/src/turn-queue-violations.ts"],
    ["packages/runtime/src/harbor-report.ts", "packages/runtime/src/harbor-report-markdown.ts"],
]
ANSI = re.compile(r"\x1b\[[0-9;]*m")
for files in GROUPS:
    out = subprocess.run(["git", "diff", "--color=always", "--color-moved=plain", "--color-moved-ws=allow-indentation-change", base, head, "--", *files], capture_output=True, text=True).stdout
    moved, rest = 0, []
    for raw in out.splitlines():
        plain = ANSI.sub("", raw)
        if not plain.startswith("+") or plain.startswith("+++"):
            continue
        # git paints a moved addition in bold magenta/cyan, a plain one in green.
        if raw.startswith("\x1b[1;35m") or raw.startswith("\x1b[1;36m"):
            moved += 1
        else:
            rest.append(plain)
    print(f"== {' + '.join(files)}: {moved + len(rest)} added, {moved} moved, {len(rest)} not moved")
    for line in rest:
        print("   " + line)
