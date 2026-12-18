"""Checks the split moved code rather than rewriting it.

Every top-level declaration (with its doc comment) in the new files, and every member of the
class that stays, must occur in the original file, compared as tokens (whitespace and
formatter-only trailing commas ignored), after only these rewrites of the original:
  `this.#field` -> `core.field`, `this.#method(` -> `method(core,` (or `method(` when the method
  takes no core), the method header `async #m(` -> `async function m(core: RuntimeCore,`,
  `#m` in backticks -> `m`, and the renames open->openScope, continue->continueJob,
  attempt->runAttempt; `export ` is ignored.
Prints every declaration that fails, and what of the original no declaration accounts for.
Usage: python3 verify.py <base-ref>
"""
import re
import subprocess
import sys

BASE = sys.argv[1] if len(sys.argv) > 1 else "HEAD"
DIR = "packages/runtime/src/"
SRC = DIR + "single-agent-runtime.ts"
NEW = ["single-agent-runtime", "runtime-core", "resume-session", "app-test-turn", "message-turn",
       "job-loop", "turn-attempt", "project-steps"]
FIELDS = {"options", "now", "newTurnId", "previewPort", "previewTimeoutMs", "previewRecheckMs",
          "sandboxTtlMs", "restore"}
RENAME = {"open": "openScope", "continue": "continueJob", "attempt": "runAttempt"}
NO_CORE = {"closeSteering", "steeringFor"}
# The class keeps these, so the original's calls to them stay as they are.
KEEP = {"runTurn", "resume", "queue"}

old = subprocess.run(["git", "show", f"{BASE}:{SRC}"], capture_output=True, text=True, check=True).stdout


def drop_imports(text):
    return re.sub(r"^import [^;]*;\n", "", text, flags=re.M)


def rewrite_old(text):
    out = []
    for line in text.split("\n"):
        line = re.sub(r"this\.#(\w+)\(", lambda m: m.group(0) if m.group(1) in KEEP else (
            f"core.{m.group(1)}(" if m.group(1) in FIELDS else
            f"{RENAME.get(m.group(1), m.group(1))}(" + ("" if m.group(1) in NO_CORE else "core, ")), line)
        line = re.sub(r"this\.#(\w+)", lambda m: f"core.{m.group(1)}" if m.group(1) in FIELDS else m.group(0), line)
        h = re.match(r"^  (async )?#(\w+)\(", line)
        if h and h.group(2) not in KEEP:
            name = h.group(2)
            line = (f"  {h.group(1) or ''}function {RENAME.get(name, name)}(" +
                    ("" if name in NO_CORE else "core: RuntimeCore, ") + line[h.end():])
        line = re.sub(r"`#(\w+)`", lambda m: f"`{RENAME.get(m.group(1), m.group(1))}`", line)
        out.append(line)
    return "\n".join(out)


def norm(text):
    # The class reaches the moved code through `this.#core`, as the moved code reads `core`.
    text = text.replace("this.#core", "core")
    text = re.sub(r"\bexport\s+", "", text)
    text = re.sub(r"\s+", "", text)
    return re.sub(r",(?=[)\]}>])", "", text)


O = norm(rewrite_old(drop_imports(old)))


def declarations(text):
    """Top-level declarations, each with the comment block above it."""
    lines = drop_imports(text).split("\n")
    decls, cur = [], []
    in_comment = False
    for line in lines:
        starts = re.match(r"^(/\*\*|//|export |async |function |type |const |class )", line)
        if starts and not in_comment and cur and not cur_is_comment_only(cur):
            decls.append("\n".join(cur))
            cur = []
        cur.append(line)
        if line.startswith("/**") and "*/" not in line:
            in_comment = True
        if in_comment and "*/" in line:
            in_comment = False
    if cur:
        decls.append("\n".join(cur))
    return [d for d in decls if d.strip()]


def cur_is_comment_only(cur):
    return all(re.match(r"^\s*(/\*\*|\*|//|$)", x) for x in cur)


def class_members(text):
    """The class's members, split at two-space-indented comment or declaration starts."""
    body = text.split("export class SingleAgentRuntime implements Runtime {", 1)[1]
    members, cur, in_comment = [], [], False
    for line in body.split("\n"):
        starts = re.match(r"^  (/\*\*|readonly |constructor|async |[a-zA-Z#]+\()", line)
        if starts and not in_comment and cur and not cur_is_comment_only(cur):
            members.append("\n".join(cur))
            cur = []
        cur.append(line)
        if line.strip().startswith("/**") and "*/" not in line:
            in_comment = True
        if in_comment and "*/" in line:
            in_comment = False
    # The class's own closing brace is not a member.
    members.append("\n".join(cur).rstrip().removesuffix("}"))
    return members


remaining = O
failures = []
pieces_all = []
for name in NEW:
    text = open(DIR + name + ".ts").read()
    # The file's own header comment is new by design: skip the first comment block.
    if name == "single-agent-runtime":
        head, cls = text.split("export class SingleAgentRuntime", 1)
        pieces = declarations(head) + class_members("export class SingleAgentRuntime" + cls)
    else:
        text = re.sub(r"^/\*\*.*?\*/\n", "", text, count=1, flags=re.S)
        pieces = declarations(text)
    pieces_all += [(name, piece) for piece in pieces]
for name, piece in sorted(pieces_all, key=lambda p: -len(norm(p[1]))):
        n = norm(piece)
        if not n:
            continue
        if n in remaining:
            remaining = remaining.replace(n, "\u2588", 1)
        elif n in O:
            failures.append((name, "appears twice", piece))
        else:
            failures.append((name, "not in the original", piece))

print(f"declarations checked; {len(failures)} not found verbatim:")
for name, why, piece in failures:
    print(f"\n--- {name}.ts ({why}) ---\n{piece}")
left = [x for x in remaining.split("\u2588") if x]
print(f"\n{len(left)} stretches of the original not accounted for:")
for x in left:
    print("  ", x[:300] + ("…" if len(x) > 300 else ""))
