"""Splits agent-service.ts and safety/commands.ts by moving line ranges of the base file.

Run from the repo root: python3 split.py <base-sha>. Every block is copied from the base file;
the only rewrites are the ones in REWRITES_* below, applied by regex, so verify.py can undo them.
Imports are written by hand per file (Biome then sorts them).
"""

import re
import subprocess
import sys

BASE = sys.argv[1]


def base(path: str) -> list[str]:
    text = subprocess.run(
        ["git", "show", f"{BASE}:{path}"], capture_output=True, text=True, check=True
    ).stdout
    return text.split("\n")


def take(lines: list[str], start: int, end: int) -> list[str]:
    """Lines start..end of the base file, 1-indexed and inclusive."""
    return lines[start - 1 : end]


def dedent(block: list[str]) -> list[str]:
    return [line[2:] if line.startswith("  ") else line for line in block]


# ---------------------------------------------------------------- agent-service.ts

A = base("packages/agent/src/agent-service.ts")

# What turn-context.ts and turn-tools.ts reach on a Turn: these lose their `#`, and nothing else
# does. `#turn` becomes `llm`, so the parts, which take the Turn as `turn`, never read `turn.turn`.
PUBLIC = {
    "request", "budget", "turn", "messages", "tools", "hooks", "helpers",
    "lastCompactionStep", "reportedInput", "inputEstimate", "nativeContext", "nativeUsage",
    "usageIncomplete", "awaiting",
    "estimate", "headroom", "emit", "delivered", "cancelled", "fail", "toolContext",
}
RENAMES = {"turn": "llm"}
MOVED = {"checkContext", "compact", "runTools", "runOne"}


def member(name: str) -> str:
    """How `#name` is written after the split."""
    if name in PUBLIC:
        return RENAMES.get(name, name)
    return "#" + name


def class_rewrite(line: str) -> str:
    """For lines that stay inside class Turn."""
    for name in MOVED:
        # A call to a method that became a function takes the Turn first.
        line = re.sub(rf"this\.#{name}\(\)", f"{name}(this)", line)
        line = re.sub(rf"this\.#{name}\(", f"{name}(this, ", line)
    line = re.sub(r"this\.#(\w+)", lambda m: f"this.{member(m.group(1))}", line)
    # Declarations and comment mentions: `#name` -> `name` for the public ones.
    line = re.sub(r"(?<![\w.])#(\w+)", lambda m: member(m.group(1)), line)
    return line


def part_rewrite(line: str) -> str:
    """For lines of a method that became a module function taking `turn: Turn`."""
    for name in MOVED:
        line = re.sub(rf"this\.#{name}\(\)", f"{name}(turn)", line)
        line = re.sub(rf"this\.#{name}\(", f"{name}(turn, ", line)
    line = re.sub(r"this\.#(\w+)", lambda m: f"turn.{member(m.group(1)).lstrip('#')}", line)
    line = re.sub(r"(?<![\w.])#(\w+)", lambda m: member(m.group(1)).lstrip("#"), line)
    return line


def method_to_function(block: list[str], signatures: dict[str, str]) -> list[str]:
    out = []
    for line in dedent(block):
        for old, new in signatures.items():
            if line.startswith(old):
                line = new + line[len(old) :]
        out.append(part_rewrite(line))
    return out


SERVICE_HEADER = '''/**
 * The agent: the service a runtime asks to run one turn.
 *
 * It holds only what every turn shares, its options. A turn's own state is a `Turn`
 * (`turn.ts`), made fresh for each call, with the loop and why it is shaped as it is.
 */
'''

SERVICE_IMPORTS = '''import type { SubagentProfile } from "@nap/shared/agent-plan";
import type { AgentService, AgentTurnRequest } from "@nap/shared/ports/agent-service";
import type { LLMProvider } from "@nap/shared/ports/llm-provider";
import type { Schedule } from "./delta-stream.ts";
import type { TurnHook } from "./hooks/hook.ts";
import type { TurnBudgetOptions } from "./safety/budget.ts";
import { Turn } from "./turn.ts";

export { DEFAULT_RETRY_DELAY_MS } from "./turn.ts";
'''

service = (
    SERVICE_HEADER.split("\n")
    + SERVICE_IMPORTS.split("\n")
    + take(A, 86, 138)  # AgentServiceOptions, NapAgentService
)

TURN_IMPORTS_EXTRA = '''import type { AgentServiceOptions } from "./agent-service.ts";
import { checkContext, compact } from "./turn-context.ts";
import { runTools } from "./turn-tools.ts";
'''

turn_class = [class_rewrite(line) for line in take(A, 140, 697) + take(A, 941, 1033)]
turn_class = [
    "export " + line if line.startswith("class Turn {") else line for line in turn_class
]
turn = (
    take(A, 1, 4)  # the three imports above the header
    + take(A, 5, 29)  # header doc
    + take(A, 30, 65)  # imports
    + TURN_IMPORTS_EXTRA.split("\n")
    + take(A, 66, 85)  # Payload, constants
    + turn_class
    + [""]
)

CONTEXT_HEADER = '''/**
 * A turn's context against its ceilings: measuring it before a step, and compacting it when it
 * no longer fits. Each function takes the `Turn` itself, whose state it reads and writes in
 * place, so the loop in `turn.ts` sees every change.
 */

import { estimateContextTokens } from "@nap/shared/compaction";
import { pruneComputerImages } from "@nap/shared/computer-context";
import type { LLMRequest, LLMTurnResult } from "@nap/shared/ports/llm-provider";
import { addUsage, billedTokens } from "@nap/shared/usage";
import { CANCELLED, stopAware } from "./cancellation.ts";
import { weightsOf } from "./safety/budget.ts";
import type { Turn } from "./turn.ts";
'''

context = (
    CONTEXT_HEADER.split("\n")
    + method_to_function(
        take(A, 699, 844),
        {
            "async #checkContext(): ": "export async function checkContext(turn: Turn): ",
            "async #compact(": "export async function compact(\n  turn: Turn,",
        },
    )
    + [""]
)

TOOLS_HEADER = '''/**
 * Running one assistant message's tool calls and answering them. Each function takes the `Turn`
 * itself, whose conversation it appends to in place.
 */

import { pruneComputerImagesInBatches } from "@nap/shared/computer-context";
import type { PendingEvent } from "@nap/shared/ports/event-store";
import type { LLMContentBlock, LLMToolCall } from "@nap/shared/ports/llm-provider";
import { runsConcurrently } from "./tools/definitions.ts";
import { executeTool, type ToolContext, type ToolOutcome } from "./tools/execute.ts";
import type { Turn } from "./turn.ts";
'''

tools = (
    TOOLS_HEADER.split("\n")
    + method_to_function(
        take(A, 846, 940),
        {
            "async #runTools(": "export async function runTools(\n  turn: Turn,",
            "async #runOne(call": "async function runOne(turn: Turn, call",
        },
    )
    + [""]
    + take(A, 1035, 1053)
    + [""]
)

# ---------------------------------------------------------------- safety/commands.ts

C = base("packages/agent/src/safety/commands.ts")

SYNTAX_HEADER = '''/**
 * Reading a command line the way a shell does, for the command guard (`commands.ts`): where it
 * splits into commands, the words each one is, what it redirects to, and which word is the real
 * command under wrappers like `sudo` or `env`. Nothing here decides what is allowed.
 */
'''

syntax = (
    SYNTAX_HEADER.split("\n")
    + take(C, 91, 144)  # WRAPPERS .. SHELL_FILE_OPTIONS
    + take(C, 318, 375)  # ParsedSegment, parseSegment, scriptsRun, shellScript
    + take(C, 545, 793)  # shell shapes: tokenizer, splitSegments, strip, readOption, basename
)
EXPORTS = {
    "type ParsedSegment": "export type ParsedSegment",
    "function parseSegment(": "export function parseSegment(",
    "function scriptsRun(": "export function scriptsRun(",
    "function splitSegments(": "export function splitSegments(",
}
syntax = [
    next((EXPORTS[k] + line[len(k) :] for k in EXPORTS if line.startswith(k)), line)
    for line in syntax
]

commands = (
    take(C, 1, 52)
    + ['import { type ParsedSegment, parseSegment, scriptsRun, splitSegments } from "./shell-syntax.ts";']
    + take(C, 53, 90)
    + take(C, 145, 317)
    + take(C, 376, 544)
    + take(C, 795, 831)
    + [""]
)


def write(path: str, lines: list[str]) -> None:
    text = "\n".join(lines)
    text = re.sub(r"\n{3,}", "\n\n", text).rstrip("\n") + "\n"
    with open(path, "w") as f:
        f.write(text)


# Two passes: `split.py <base>` writes the files, Biome then formats them and drops unused
# imports, and `split.py <base> --edits` applies the hand edits below to Biome's output.
if "--edits" not in sys.argv:
    write("packages/agent/src/agent-service.ts", service + [""])
    write("packages/agent/src/turn.ts", turn)
    write("packages/agent/src/turn-context.ts", context)
    write("packages/agent/src/turn-tools.ts", tools)
    write("packages/agent/src/safety/shell-syntax.ts", syntax + [""])
    write("packages/agent/src/safety/commands.ts", commands)

# Hand edits, each a comment or a name a reviewer asked for; verify.ts lists every one.
EDITS = {
    "packages/agent/src/turn.ts": [
        (
            " * `docs/architecture.md`.\n */",
            " * `docs/architecture.md`.\n *\n * Where each part lives: the loop is here, measuring and compacting the context is in\n * `turn-context.ts`, and running a batch of tool calls is in `turn-tools.ts`.\n */",
        ),
        (
            " * service would let them corrupt each other silently.\n */\nexport class Turn {",
            " * service would let them corrupt each other silently.\n *\n * Its public members are what `turn-context.ts` and `turn-tools.ts` read and change, on the turn\n * itself, never a copy; the rest stays private. Nothing else may hold a `Turn`\n * (`test/turn-holders.test.ts`).\n */\nexport class Turn {",
        ),
        # The model conversation held for this step is an LLMTurn, not a Turn: named as compact names it.
        ("// `llm` is by the time it is recorded.\n      const turn = this.llm;", "// `llm` is by the time it is recorded.\n      const lead = this.llm;"),
        ("        turn.complete({", "        lead.complete({"),
        ("this.budget.recordUsage(result.usage, weightsOf(turn));", "this.budget.recordUsage(result.usage, weightsOf(lead));"),
    ],
    "packages/agent/src/turn-tools.ts": [
        ("see the note at the top of this file.", "see the note at the top of `turn.ts`."),
    ],
    "packages/agent/src/safety/commands.ts": [
        (
            " *     pass for the command.\n",
            " *     pass for the command. That reading of the shell is `shell-syntax.ts`.\n",
        ),
    ],
}


def apply_edits() -> None:
    for path, edits in EDITS.items():
        text = open(path).read()
        for old, new in edits:
            assert text.count(old) == 1, (path, old)
            text = text.replace(old, new)
        open(path, "w").write(text)


if "--edits" in sys.argv:
    apply_edits()
