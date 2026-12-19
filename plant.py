"""Plants one change at a time in a copy of the head files and runs verify.ts on it; each must fail.
Usage (repo root): python3 plant.py <base-sha>"""
import os, re, shutil, subprocess, sys, tempfile
BASE = sys.argv[1]
HERE = os.path.dirname(os.path.abspath(__file__))
Q = "packages/db/src/postgres-turn-queue.ts"; V = "packages/db/src/turn-queue-violations.ts"
G = "packages/db/src/schema-github.ts"; SC = "packages/db/src/schema.ts"
R = "packages/runtime/src/harbor-report.ts"; M = "packages/runtime/src/harbor-report-markdown.ts"
# The split files and every file the change modified: verify.ts reads all of them from the copy.
FILES = sorted(set([Q, V, G, SC, R, M] + subprocess.run(["git", "diff", "--name-only", "--diff-filter=M", BASE, "--", "*.ts", "*.tsx"], capture_output=True, text=True, check=True).stdout.split()))
PLANTS = [
    ("queue: SQL `for update skip locked` -> `for update`", Q, "          for update skip locked\n", "          for update\n"),
    ("queue: claim attempts 4 -> 5", Q, "const CLAIM_ATTEMPTS = 4;", "const CLAIM_ATTEMPTS = 5;"),
    ("queue: a statement moved out of the steer transaction (tx -> this.#db)", Q, "        await tx.insert(turnRequests).values({", "        await this.#db.insert(turnRequests).values({"),
    ("queue: a word in a comment", Q, "// `for update skip locked` is what makes two janitors", "// `for update skip locked` is what lets two janitors"),
    ("violations: a submission key dropped", V, 'new Set(["turn_steers_pkey", "turn_requests_pkey"])', 'new Set(["turn_steers_pkey"])'),
    ("violations: cause-chain depth 8 -> 9", V, "depth < 8", "depth < 9"),
    ("violations: SQLSTATE changed", V, 'const UNIQUE_VIOLATION = "23505";', 'const UNIQUE_VIOLATION = "23503";'),
    ("schema-github: repository_jobs cascade -> set null", G, '.references(() => projectRepositories.projectId, { onDelete: "cascade" }),', '.references(() => projectRepositories.projectId, { onDelete: "set null" }),'),
    ("schema-github: index predicate", G, "= 'open'`", "= 'closed'`"),
    ("schema: createdAt loses its default", SC, ".notNull().defaultNow();\n", ".notNull();\n"),
    ("report: Wilson z 1.96 -> 1.95", R, "z = 1.96", "z = 1.95"),
    ("markdown: percent to two places", M, "toFixed(1)}%", "toFixed(2)}%"),
    ("markdown: a heading", M, '"## Review",', '"## Reviews",'),
    ("queue: the two predicates swapped by import aliases", Q, 'import { isSessionAlreadyLeased, isSubmissionTaken } from "./turn-queue-violations.ts";', 'import {\n  isSessionAlreadyLeased as isSubmissionTaken,\n  isSubmissionTaken as isSessionAlreadyLeased,\n} from "./turn-queue-violations.ts";'),
    ("report: its header doc edited", R, "What a Terminal-Bench job under Harbor found", "What a Terminal-Bench job under Harbor finds"),
    ("schema-github: users imported as projects", G, "turnRequests, users }", "turnRequests, projects as users }"),
    ("importer: github-store takes repositoryJobs aliased from another table", "packages/db/src/github-store.ts", "  repositoryJobs,\n} from \"./schema-github.ts\";", "  repositoryFeedback as repositoryJobs,\n} from \"./schema-github.ts\";"),
    ("markdown: two spaces inside a string", M, '"## Failures by kind"', '"## Failures  by kind"'),
]
caught = 0
for name, path, old, new in PLANTS:
    tmp = tempfile.mkdtemp()
    for f in FILES:
        os.makedirs(os.path.join(tmp, os.path.dirname(f)), exist_ok=True)
        shutil.copy(f, os.path.join(tmp, f))
    text = open(f"{tmp}/{path}").read()
    assert text.count(old) == 1, (name, text.count(old))
    open(f"{tmp}/{path}", "w").write(text.replace(old, new))
    r = subprocess.run(["bun", f"{HERE}/verify.ts", BASE, tmp], capture_output=True, text=True)
    hit = r.returncode != 0
    caught += hit
    line = next((l.strip() for l in r.stdout.splitlines() if "UNEXPLAINED" in l), "")
    print(f"{'CAUGHT' if hit else 'MISSED'}  {name}\n        {line}")
    shutil.rmtree(tmp)
# An order change: oldestFirst moved above findIn in the queue file.
tmp = tempfile.mkdtemp()
for f in FILES:
    os.makedirs(os.path.join(tmp, os.path.dirname(f)), exist_ok=True); shutil.copy(f, os.path.join(tmp, f))
t = open(f"{tmp}/{Q}").read()
a = t.index("/**\n * Where an id already landed"); b = t.index("/** `returning` carries no order")
blk = t[b:]; t = t[:a] + blk.rstrip("\n") + "\n\n" + t[a:b].rstrip("\n") + "\n"
open(f"{tmp}/{Q}", "w").write(t)
r = subprocess.run(["bun", f"{HERE}/verify.ts", BASE, tmp], capture_output=True, text=True)
hit = r.returncode != 0; caught += hit
print(f"{'CAUGHT' if hit else 'MISSED'}  queue: oldestFirst moved above findIn\n        {next((l.strip() for l in r.stdout.splitlines() if 'CHANGED' in l), '')}")
print(f"\n{caught} of {len(PLANTS) + 1} planted changes caught")
