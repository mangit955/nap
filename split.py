"""Splits packages/runtime/src/single-agent-runtime.ts by moving whole blocks, mechanically.

Run from the repo root with the original file at HEAD. Each block is a range of the original's
lines. Class methods become module functions by exactly these rewrites, nothing else:
  - the method header `async #name(` becomes `export async function newName(core: RuntimeCore, `
    (no `core` when the body never reads `this.#`),
  - `this.#field` becomes `core.field`,
  - `this.#method(` becomes `newMethod(core, ` (or `newMethod(`),
  - a backticked `#method` in a comment becomes `newMethod`,
  - the body is dedented by two spaces.
Biome then reformats; verify.py checks the result against the original token for token.
"""

import re
import subprocess
import sys

SRC = "packages/runtime/src/single-agent-runtime.ts"
DIR = "packages/runtime/src/"
old = subprocess.run(["git", "show", f"HEAD:{SRC}"], capture_output=True, text=True, check=True).stdout
L = old.split("\n")


def lines(a, b):
    return L[a - 1 : b]


FIELDS = ["options", "now", "newTurnId", "previewPort", "previewTimeoutMs", "previewRecheckMs",
          "sandboxTtlMs", "restore"]
RENAME = {"open": "openScope", "continue": "continueJob", "attempt": "runAttempt"}

# (method, start line incl. its doc, end line, destination)
METHODS = [
    ("open", 433, 454, "runtime-core"),
    ("scopeFor", 456, 469, "runtime-core"),
    ("resumeLogged", 471, 558, "resume-session"),
    ("continue", 560, 691, "resume-session"),
    ("closeLeftOpen", 693, 719, "resume-session"),
    ("closeInterrupted", 721, 756, "resume-session"),
    ("workspaceHead", 758, 777, "resume-session"),
    ("runAppTest", 779, 913, "app-test-turn"),
    ("runTurnLogged", 915, 934, "message-turn"),
    ("closeSteering", 936, 981, "message-turn"),
    ("runTurnInScope", 983, 1272, "message-turn"),
    ("driveJob", 1274, 1315, "job-loop"),
    ("driveRounds", 1317, 1475, "job-loop"),
    ("attempt", 1477, 1706, "turn-attempt"),
    ("steeringFor", 1708, 1744, "turn-attempt"),
    ("repair", 1746, 1791, "turn-attempt"),
    ("arbitrate", 1793, 1926, "job-loop"),
    ("runChecks", 1928, 1958, "job-loop"),
    ("preserve", 1960, 2014, "project-steps"),
    ("photograph", 2016, 2035, "project-steps"),
    ("startPreviewAnnouncement", 2037, 2109, "project-steps"),
    ("acquire", 2111, 2128, "project-steps"),
    ("prepareRepositoryJob", 2130, 2142, "project-steps"),
    ("finishRepositoryJob", 2144, 2178, "project-steps"),
    ("commit", 2180, 2196, "project-steps"),
]
# Module-level declarations: (name, start, end, destination).
TOP = [
    ("Payload", 100, 100, "runtime-core"),
    ("TurnScope", 102, 120, "runtime-core"),
    ("TurnSettings", 122, 139, "runtime-core"),
    ("JobRun", 141, 168, "runtime-core"),
    ("JobTail", 170, 181, "runtime-core"),
    ("JobEntry", 183, 200, "runtime-core"),
    ("STALE_APPROVAL", 202, 208, "message-turn"),
    ("UNKNOWN_FAILED_TEST", 210, 212, "message-turn"),
    ("COMMIT_SUBJECT_LIMIT", 214, 215, "project-steps"),
    ("resumeFailureNotice", 248, 260, "resume-session"),
    ("supersededNotice", 262, 275, "resume-session"),
    ("RESUME_CANCELLED_NOTICE", 277, 279, "resume-session"),
    ("unlessAborted", 2199, 2221, "project-steps"),
    ("objectiveOf", 2223, 2234, "message-turn"),
    ("commitMessage", 2236, 2251, "project-steps"),
]

new_name = {m: RENAME.get(m, m) for m, *_ in METHODS}
uses_core = {m: any("this.#" in x for x in lines(a, b)) for m, a, b, _ in METHODS}
home = {new_name[m]: d for m, _, _, d in METHODS} | {n: d for n, _, _, d in TOP}


def rewrite(text):
    # Methods first, so `this.#open(` is not read as a field.
    def call(m):
        name = m.group(1)
        if name in new_name:
            return f"{new_name[name]}(core, " if uses_core[name] else f"{new_name[name]}("
        if name in FIELDS:
            return f"core.{name}("
        raise SystemExit(f"unknown call this.#{name}")

    text = re.sub(r"this\.#(\w+)\(", call, text)
    text = re.sub(r"this\.#(" + "|".join(FIELDS) + r")\b", r"core.\1", text)
    if "this.#" in text:
        raise SystemExit(f"left over: {text}")
    text = re.sub(r"`#(\w+)`", lambda m: f"`{new_name.get(m.group(1), m.group(1))}`", text)
    return text


def method_block(m, a, b):
    out = []
    header_done = False
    for x in lines(a, b):
        x = x[2:] if x.startswith("  ") else x
        if not header_done:
            h = re.match(r"^(async )?#(\w+)\(", x)
            if h:
                assert h.group(2) == m, (m, x)
                param = "core: RuntimeCore, " if uses_core[m] else ""
                x = f"{h.group(1) or ''}function {new_name[m]}({param}" + x[h.end():]
                header_done = True
            out.append(rewrite_comment_only(x) if not header_done else x)
            continue
        out.append(rewrite(x))
    assert header_done, m
    return out


def rewrite_comment_only(x):
    return re.sub(r"`#(\w+)`", lambda mm: f"`{new_name.get(mm.group(1), mm.group(1))}`", x)


blocks = {}
order = []
for n, a, b, d in TOP + [(m, a, b, d) for m, a, b, d in METHODS]:
    pass
# Keep each destination's blocks in original order.
entries = [(a, n, b, d, "top") for n, a, b, d in TOP] + [(a, m, b, d, "method") for m, a, b, d in METHODS]
entries.sort()
for a, n, b, d, kind in entries:
    body = lines(a, b) if kind == "top" else method_block(n, a, b)
    if kind == "top":
        body = [rewrite_comment_only(x) for x in body]
    blocks.setdefault(d, []).append((new_name.get(n, n), body))

# Which names each destination uses from elsewhere, to export and import.
all_text = {d: "\n".join("\n".join(body) for _, body in bs) for d, bs in blocks.items()}
remaining_class_calls = {"runAppTest": None, "runTurnLogged": None, "resumeLogged": None}
used_elsewhere = set()
for name, d in home.items():
    for d2, text in all_text.items():
        if d2 != d and re.search(r"\b" + re.escape(name) + r"\b", text):
            used_elsewhere.add(name)
used_elsewhere |= set(remaining_class_calls)
used_elsewhere.add("RuntimeCore")


def export(body, name):
    if name not in used_elsewhere:
        return body
    for i, x in enumerate(body):
        if re.match(r"^(async function|function|type|const) " + re.escape(name) + r"\b", x):
            body[i] = "export " + x
            return body
        if re.match(r"^export ", x) and re.search(r"\b" + re.escape(name) + r"\b", x):
            return body
    raise SystemExit(f"no declaration for {name}")


# The original's import statements, as (specifier list, module, is-type-only) to filter per file.
import_text = "\n".join(lines(1, 3) + lines(41, 98))
imports = re.findall(r"import (type )?(\{[^}]*\}|\w+) from \"([^\"]+)\";", import_text, re.S)

HEADERS = open(sys.argv[1]).read().split("\n=====\n") if len(sys.argv) > 1 else None
headers = {}
for chunk in HEADERS or []:
    name, _, text = chunk.partition("\n")
    headers[name.strip()] = text.rstrip("\n")

CORE_TYPE = """/**
 * What every part of a runtime call reads: its options, and the defaults resolved from them once,
 * when the runtime is built.
 */
export type RuntimeCore = {
  readonly options: SingleAgentRuntimeOptions;
  readonly now: () => string;
  readonly newTurnId: () => string;
  readonly previewPort: number;
  readonly previewTimeoutMs: number;
  readonly previewRecheckMs: number;
  readonly sandboxTtlMs: number;
  readonly restore: RestoreDeps | null;
};"""


def import_lines(d, text):
    out = []
    for type_only, specs, module in imports:
        names = [s.strip() for s in specs.strip("{}").split(",") if s.strip()]
        keep = []
        for s in names:
            ident = s.replace("type ", "").strip()
            if re.search(r"\b" + re.escape(ident) + r"\b", text):
                keep.append(s)
        if keep:
            out.append(f"import {type_only or ''}{{ {', '.join(keep)} }} from \"{module}\";")
    locals_by_file = {}
    for name in sorted(used_elsewhere):
        src = home.get(name, "runtime-core" if name == "RuntimeCore" else None)
        if src is None or src == d:
            continue
        if re.search(r"\b" + re.escape(name) + r"\b", text):
            locals_by_file.setdefault(src, []).append(name)
    for src, names in sorted(locals_by_file.items()):
        out.append(f"import {{ {', '.join(names)} }} from \"./{src}.ts\";")
    if d == "runtime-core":
        out.append('import type { SingleAgentRuntimeOptions } from "./single-agent-runtime.ts";')
    return out


for d, bs in blocks.items():
    parts = []
    for name, body in bs:
        parts.append("\n".join(export(list(body), name)))
    body_text = "\n\n".join(parts)
    if d == "runtime-core":
        body_text = CORE_TYPE + "\n\n" + body_text
    imp = import_lines(d, body_text)
    header = headers.get(d, f"// TODO header for {d}")
    content = header + "\n" + "\n".join(imp) + "\n\n" + body_text + "\n"
    open(DIR + d + ".ts", "w").write(content)
    print(d, content.count("\n"))

print("exported:", sorted(used_elsewhere))
