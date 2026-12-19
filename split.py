"""Builds the split from line ranges of the base files, plus the stated rewrites.

python3 split.py <repo-root> <base-sha>

Every new file is: a written header and imports, then base lines copied verbatim. The only
edits to copied lines are:
  E1 `export ` added in front of a declaration another file now imports;
  E2 session-list.tsx lines 257-358 (apply .. actions) become the body of `sessionActions`,
     re-indented by nothing (they are already at the function body's depth), with
     `working` (line 261) lifted to module scope (dedented by two spaces);
Imports are written as the full union and pruned afterwards by Biome's noUnusedImports.
"""

import subprocess
import sys

root, base = sys.argv[1], sys.argv[2]


def lines(path):
    text = subprocess.run(
        ["git", "-C", root, "show", f"{base}:{path}"], capture_output=True, text=True, check=True
    ).stdout
    return text.split("\n")


def take(src, start, end):
    """Lines start..end, 1-based and inclusive."""
    return src[start - 1 : end]


def export(block, prefix):
    """E1: export the declaration that starts with `prefix` (its first line)."""
    out = list(block)
    for i, line in enumerate(out):
        if line.startswith(prefix):
            out[i] = "export " + line
            return out
    raise SystemExit(f"no {prefix!r}")


def write(path, parts):
    with open(f"{root}/{path}", "w") as handle:
        handle.write("\n".join(parts).rstrip("\n") + "\n")


# ——— transcript.ts ———
T = lines("apps/web/src/chat/transcript.ts")
assert T[38].startswith("export type FileChange")
assert T[200] == "]);" and T[201] == ""
assert T[212].startswith("type TurnOutcome") and T[247] == "    };"
assert T[249].startswith("type Step = ")
write(
    "apps/web/src/chat/transcript-items.ts",
    [
        "/**",
        " * What a transcript is made of: the items `buildTranscript` (`transcript.ts`) folds an event",
        " * log into, and the parts they share. Read by the fold, by `timeline.ts` and by every",
        " * component that draws an item.",
        " */",
        "",
        'import type { PlanIntent, PlanItem, QuestionOption, SubagentOutcome, SubagentProfile } from "@nap/shared/agent-plan";',
        'import type { NapEventOf, PromptSource, ToolName } from "@nap/shared/events";',
        'import type { MediaAttachment } from "@nap/shared/media";',
        'import type { PlanStatus } from "@nap/shared/plan-mode";',
        'import type { AppTestState } from "../computer/app-test-state.ts";',
        "",
        *take(T, 39, 202),
        *take(T, 213, 248),
    ],
)
write(
    "apps/web/src/chat/transcript.ts",
    [
        *take(T, 2, 25),
        # Base lines 26-37 less what only the moved types used, written out: pruned by Biome, the
        # first import would take the file's doc comment with it.
        'import type { NapEventOf, ToolName } from "@nap/shared/events";',
        'import { type PlanStatus, planStates } from "@nap/shared/plan-mode";',
        'import type { StoredEvent } from "@nap/shared/ports/event-store";',
        'import { foldAppTests } from "../computer/app-test-state.ts";',
        'import type { CompactionItem, FileChange, TranscriptItem } from "./transcript-items.ts";',
        'import { inFlightTurn, shorten } from "./working-state.ts";',
        "",
        "export type {",
        "  CompactionItem,",
        "  FileChange,",
        "  HelperRun,",
        "  LoadedSkill,",
        "  SteerStatus,",
        "  TranscriptItem,",
        '} from "./transcript-items.ts";',
        'export { UNLANDED_STEERS } from "./transcript-items.ts";',
        "",
        *take(T, 203, 212),
        *take(T, 250, 933),
    ],
)

# ——— chat-transcript.tsx ———
C = lines("apps/web/src/chat/chat-transcript.tsx")
assert C[47].startswith("type TurnEnd") and C[60] == ") => void;"
assert C[578] == "/**" and C[844] == "}"
write(
    "apps/web/src/chat/chat-transcript-items.tsx",
    [
        '"use client";',
        "",
        "/**",
        " * The transcript's own cards and lines: a reply's copy button, a repair prompt, a meta line, a",
        " * failed turn, a message sent mid-turn and a recording marker. `ChatTranscript`",
        " * (`chat-transcript.tsx`) decides which item is drawn where; these draw one each.",
        " */",
        "",
        'import type { PlanIntent } from "@nap/shared/agent-plan";',
        'import type { MediaAttachment } from "@nap/shared/media";',
        'import { Check, Monitor } from "lucide-react";',
        'import { use, useEffect, useState } from "react";',
        'import { ComputerNavigation } from "../computer/navigation.tsx";',
        'import { turnFailureCopy } from "../errors/failure-copy.ts";',
        'import { AlertIcon, CopyIcon } from "../ui/icons.tsx";',
        'import { ShowcaseContext } from "../ui/showcase.ts";',
        'import { OutputBlock } from "./output-block.tsx";',
        'import type { SteerStatus, TranscriptItem } from "./transcript.ts";',
        'import { WorkLogRow } from "./work-log-rows.tsx";',
        "",
        *export(take(C, 48, 61), "type FailedTurn"),
        "",
        *[
            line
            for line in export(
                export(
                    export(
                        export(
                            export(export(take(C, 579, 845), "function CopyButton"), "function RepairPrompt"),
                            "function Meta",
                        ),
                        "function TurnFailure",
                    ),
                    "function SteerMessage",
                ),
                "function ComputerRecordingRow",
            )
        ],
    ],
)
write(
    "apps/web/src/chat/chat-transcript.tsx",
    [
        *take(C, 1, 2),
        *take(C, 6, 22),
        # Base lines 23-46 less what only the moved code used, written out (see transcript.ts).
        'import { type ReactNode, use, useLayoutEffect, useMemo, useRef, useState } from "react";',
        'import { AppTestResult } from "../computer/app-test-cards.tsx";',
        'import { ShowcaseContext } from "../ui/showcase.ts";',
        'import { type PlanActions, PlanCard, ProposedPlanCard, QuestionCard } from "./agent-cards.tsx";',
        'import { ChangedFilesCard } from "./changed-files-card.tsx";',
        'import { CHAT_LANE } from "./chat-lane.ts";',
        'import { ChatMarkdown, ProjectFiles } from "./chat-markdown.tsx";',
        'import { CompactionRow } from "./compaction-row.tsx";',
        'import { buildTimeline, type PassThroughItem, type TimelineRow } from "./timeline.ts";',
        'import type { TranscriptItem } from "./transcript.ts";',
        "import {",
        "  LiveWorkRow,",
        "  TurnFoldRow,",
        "  WorkEntryRow,",
        "  WorkGroupList,",
        "  WorkingRow,",
        "  WorkToggleRow,",
        '} from "./work-log-rows.tsx";',
        "import {",
        "  ComputerRecordingRow,",
        "  CopyButton,",
        "  type FailedTurn,",
        "  Meta,",
        "  RepairPrompt,",
        "  type RetryHandler,",
        "  SteerMessage,",
        "  TurnFailure,",
        '} from "./chat-transcript-items.tsx";',
        "",
        'export type { RetryHandler } from "./chat-transcript-items.tsx";',
        "",
        *take(C, 63, 578),
    ],
)

# ——— thread-details.tsx ———
D = lines("apps/web/src/workspace/thread-details.tsx")
assert D[569].startswith("/** Locked") and D[615] == "}"
assert D[617].startswith("const PULL_REQUEST_STATE") and D[634] == "}"
assert D[636].startswith("function countsLabel") and D[1198] == "}"
assert D[1200] == "/**" and D[1281] == "}"
rows = take(D, 570, 617) + take(D, 637, 1199)
for name in ("function SandboxRow", "function ChangesRow", "function DetailsSection", "function OpenInRow",
             "function BranchRow", "function GitActionsRow", "function ScriptsDialog"):
    rows = export(rows, name)
write(
    "apps/web/src/workspace/thread-details-rows.tsx",
    [
        '"use client";',
        "",
        "/**",
        " * The thread details card's rows: T3 Code's section, select, split and plain rows, the menu a",
        " * row opens and the project scripts dialog. `thread-details.tsx` decides which rows a card",
        " * has; these draw them.",
        " */",
        "",
        'import type { RepositoryEnvironment } from "@nap/shared/github-protocol";',
        "import {",
        "  Check,",
        "  ChevronDown,",
        "  Cloud,",
        "  Copy,",
        "  FileDiff,",
        "  Folder,",
        "  GitBranch,",
        "  GitCompareArrows,",
        "  GitPullRequest,",
        "  Globe,",
        "  LoaderCircle,",
        '} from "lucide-react";',
        'import { type KeyboardEvent, type ReactNode, type RefObject, useEffect, useId, useLayoutEffect, useRef, useState } from "react";',
        'import { createPortal } from "react-dom";',
        'import { EnvironmentSettings } from "../github/environment-settings.tsx";',
        'import { CloseIcon, GithubIcon } from "../ui/icons.tsx";',
        'import { moveMenuFocus } from "../ui/menu-keys.ts";',
        'import { formatDiffCount, type quickAction } from "./thread-details-logic.ts";',
        "",
        *rows,
    ],
)
git = take(D, 1201, 1282)
git = export(export(git, "function useProjectGitHub"), "function useBranchComparison")
write(
    "apps/web/src/workspace/thread-details-git.ts",
    [
        'import { GitComparisonSchema } from "@nap/shared/git-protocol";',
        'import { type ProjectGitHub, ProjectGitHubSchema } from "@nap/shared/github-protocol";',
        'import { useCallback, useEffect, useRef, useState } from "react";',
        'import type { FetchJson } from "../files/use-project-files.ts";',
        'import { githubRequest } from "../github/request.ts";',
        'import { diffTotals } from "./thread-details-logic.ts";',
        "",
        *git,
    ],
)
write(
    "apps/web/src/workspace/thread-details.tsx",
    [
        *take(D, 1, 70),
        "import {",
        "  BranchRow,",
        "  ChangesRow,",
        "  DetailsSection,",
        "  GitActionsRow,",
        "  OpenInRow,",
        "  SandboxRow,",
        "  ScriptsDialog,",
        '} from "./thread-details-rows.tsx";',
        'import { useBranchComparison, useProjectGitHub } from "./thread-details-git.ts";',
        *take(D, 71, 569),
        *take(D, 618, 635),
    ],
)

# ——— session-list.tsx ———
S = lines("apps/web/src/dashboard/session-list.tsx")
assert S[49] == "type ShellProps = {" and S[56] == "};"
assert S[58].startswith("/** A row's") and S[65] == "}"
assert S[256].startswith("  const apply =") and S[357] == "  };"
assert S[260].startswith("  const working =")
assert S[901].startswith("/** What a multi-selection") and S[956] == "}"
write(
    "apps/web/src/dashboard/session-list-parts.tsx",
    [
        '"use client";',
        "",
        "/**",
        " * Two pieces of the session list (`session-list.tsx`) that hold no state of the list's own:",
        " * a row's plain shell before the drag layer loads, and the bar a multi-selection shows.",
        " */",
        "",
        'import { X } from "lucide-react";',
        'import type { ReactNode } from "react";',
        "",
        *export(take(S, 50, 57), "type ShellProps"),
        "",
        *export(take(S, 59, 66), "function PlainShell"),
        "",
        *export(take(S, 902, 957), "function BulkBar"),
    ],
)
body = take(S, 257, 358)
working = body.pop(261 - 257)
assert working.startswith("  const working")
write(
    "apps/web/src/dashboard/session-actions.ts",
    [
        'import { type SessionSummary, sessionSection } from "@nap/shared/session-navigation";',
        'import type { ApplyOptions, NavigationStep } from "../projects/use-session-navigation.ts";',
        'import { showToast } from "../ui/toasts.ts";',
        'import { seenChange } from "./session-rows.ts";',
        "",
        "/** A row that is working or queued: settling, snoozing, archiving or deleting it waits. */",
        "export " + working[2:],
        "",
        "/**",
        " * What the session list (`session-list.tsx`) does to rows: every change ends as `NavigationStep`s",
        " * handed to `onApply`. Built afresh on each render of the list, from that render's values.",
        " */",
        "export function sessionActions({",
        "  onApply,",
        "  byId,",
        "  now,",
        "  onDelete,",
        "}: {",
        "  onApply: ((steps: NavigationStep[], options?: ApplyOptions) => Promise<boolean>) | undefined;",
        "  byId: ReadonlyMap<string, SessionSummary>;",
        "  now: number;",
        "  onDelete: ((id: string) => void) | undefined;",
        "}) {",
        *body,
        "  return { apply, rowsFor, actions };",
        "}",
    ],
)
write(
    "apps/web/src/dashboard/session-list.tsx",
    [
        *take(S, 1, 48),
        'import { sessionActions, working } from "./session-actions.ts";',
        'import { BulkBar, PlainShell, type ShellProps } from "./session-list-parts.tsx";',
        "",
        *take(S, 49, 49),
        "",
        *take(S, 68, 256),
        "  const { apply, rowsFor, actions } = sessionActions({ onApply, byId, now, onDelete });",
        *take(S, 359, 900),
    ],
)
print("written")
