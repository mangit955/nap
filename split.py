"""Builds the split from line ranges of the base files. Usage: python3 split.py <base-sha> (from the repo root).

Every moved line is copied from `git show <base>:<path>`; the only lines written here are the
new files' headers and imports, `export` added to names another file now reads, and the import
lines the moves make stale. Biome formats afterwards."""
import subprocess, sys

BASE = sys.argv[1]

def base(path):
    return subprocess.run(["git", "show", f"{BASE}:{path}"], capture_output=True, text=True, check=True).stdout.split("\n")

def lines(src, a, b):  # 1-based, inclusive
    return src[a - 1 : b]

def replace_once(text, old, new):
    assert text.count(old) == 1, (old, text.count(old))
    return text.replace(old, new)

def write(path, text):
    open(path, "w").write(text)

# --- schema.ts -> schema.ts + schema-github.ts -------------------------------------------------
P = "packages/db/src/schema.ts"
s = base(P)
assert s[660].startswith("export const githubConnectionStates"), s[660]
assert s[687].startswith("/** Disconnection retains the owner"), s[687]
assert s[818] == ");" and s[819] == "" and s[820].startswith("/** Retained until"), s[818:821]
kept = lines(s, 1, 660) + lines(s, 672, 687) + lines(s, 821, len(s))
moved = lines(s, 661, 671) + lines(s, 688, 819)
schema = "\n".join(kept)
schema = replace_once(schema, 'import type {\n  GitHubInstallation,\n  RepositoryFeedback,\n  RepositoryJob,\n} from "@nap/shared/github-protocol";\n', "")
schema = replace_once(schema, "  bigint,\n", "")
schema = replace_once(schema, "  foreignKey,\n", "")
schema = replace_once(schema, "\nconst createdAt = ", "\nexport const createdAt = ")
write(P, schema)
write("packages/db/src/schema-github.ts", "\n".join([
    "/**",
    " * The GitHub integration's tables: the connection handshake, installations, a project's linked",
    " * repository, the pull requests its jobs publish, the feedback read back from them, and the",
    " * webhook deliveries waiting to be processed.",
    " *",
    " * They sit apart from `schema.ts` only to keep each file small enough to read whole; it is one",
    " * schema, and `drizzle.config.ts` lists both files so drizzle-kit generates it as one.",
    " */",
    "",
    'import type {',
    '  GitHubInstallation,',
    '  RepositoryFeedback,',
    '  RepositoryJob,',
    '} from "@nap/shared/github-protocol";',
    'import { sql } from "drizzle-orm";',
    'import { bigint, boolean, foreignKey, index, integer, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";',
    'import { createdAt, projects, sessions, turnRequests, users } from "./schema.ts";',
    "",
] + moved) + "\n")

# --- postgres-turn-queue.ts -> + turn-queue-violations.ts --------------------------------------
P = "packages/db/src/postgres-turn-queue.ts"
q = base(P)
assert q[96].startswith("/** Postgres's unique violation") and q[107] == "" and q[108].startswith("/** The namespace"), q[96:109]
assert q[769] == "}" and q[770] == "" and q[771].startswith("/** Whether this failure is a message's id"), q[769:772]
kept = lines(q, 1, 96) + lines(q, 109, 770) + [""]
consts = lines(q, 97, 107)
fns = lines(q, 772, len(q))
queue = "\n".join(kept).rstrip("\n") + "\n"
queue = replace_once(queue, '} from "./schema.ts";\n', '} from "./schema.ts";\nimport { isSessionAlreadyLeased, isSubmissionTaken } from "./turn-queue-violations.ts";\n')
write(P, queue)
v = "\n".join([
    "/**",
    " * Which unique violations `postgres-turn-queue.ts` expects, and so treats as an answer rather than",
    " * an error: a worker losing the race for a session, and a message's id already taken by a retry.",
    " */",
    "",
] + consts + [""] + fns)
v = replace_once(v, "\nfunction isSubmissionTaken(", "\nexport function isSubmissionTaken(")
v = replace_once(v, "\nfunction isSessionAlreadyLeased(", "\nexport function isSessionAlreadyLeased(")
write("packages/db/src/turn-queue-violations.ts", v.rstrip("\n") + "\n")

# --- harbor-report.ts -> + harbor-report-markdown.ts --------------------------------------------
P = "packages/runtime/src/harbor-report.ts"
h = base(P)
assert h[461] == "" and h[462] == "/**" and h[463].startswith(" * The trials where the published answer"), h[461:464]
assert h[657] == "}" and h[658] == "" and h[659] == "/**", h[657:660]
assert h[814] == "}" and h[815] == "" and h[816].startswith("function renderReview("), h[814:817]
kept = lines(h, 1, 462) + lines(h, 660, 815)
moved = lines(h, 463, 659) + lines(h, 817, len(h))
report = "\n".join(kept).rstrip("\n") + "\n"
report = replace_once(report, 'import { SCRIPTED_MODEL } from "./harbor-task-args.ts";\n', "")
report = replace_once(report, "\nconst FAILURE_KINDS = {", "\nexport const FAILURE_KINDS = {")
report = replace_once(report, "\nconst RunRefSchema = ", "\nexport const RunRefSchema = ")
write(P, report)
write("packages/runtime/src/harbor-report-markdown.ts", "\n".join([
    "/**",
    " * A benchmark report written out as `report.md`: what `summarise` in `harbor-report.ts` found, in",
    " * the words and tables a reader sees. Nothing here counts; every figure comes from the report.",
    " */",
    "",
    'import type { z } from "zod";',
    "import {",
    "  type BenchmarkReport,",
    "  type CombinedRuns,",
    "  FAILURE_KINDS,",
    "  type FailureKind,",
    "  type RunRefSchema,",
    '} from "./harbor-report.ts";',
    'import { SCRIPTED_MODEL } from "./harbor-task-args.ts";',
    "",
] + moved).rstrip("\n") + "\n")
print("split written")
