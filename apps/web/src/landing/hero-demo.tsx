"use client";

import type { GitComparison } from "@nap/shared/git-protocol";
import { Files } from "lucide-react";
import { useState } from "react";
import type { JobSummary } from "../chat/job-summary.ts";
import type { TranscriptItem } from "../chat/transcript.ts";
import { SHOWCASE } from "../ui/showcase.ts";
import { BrowserToolbar } from "../workspace/browser-toolbar.tsx";
import { AppPreview } from "./app-preview.tsx";
import { demoSessions, LEDGER_ID } from "./demo-sessions.ts";
import { DemoFrame, DemoWorkspace, DrawnDiff, PaneTabs, type Space } from "./demo-window.tsx";
import type { DemoStage } from "./use-demo-stage.ts";
import { useWords } from "./use-words.ts";
import "./ledger-app.css";
import "./ledger-night.css";

/**
 * The hero: a person's own Nap, coming back to a session that worked while they were away.
 *
 * The beats are drawn from the states the app shows (`use-demo-stage.ts`). The prompt is typed
 * into the composer and sent, and the reply streams in as the product streams one. Working a
 * minute in, the schema is written into Code and the plan ticks off a step at a time. Nine minutes
 * in, verifying, the app opens in Preview and its chart draws. Then verified, done, and the
 * Changes panel eases in over the corner, writing its diff. One liberty: the app enters Verifying
 * once the agent's turn has ended, and that beat shows the agent's own checks still running
 * beside it. Only what changes between beats moves (`use-arrivals.ts`); the rest holds still so
 * the eye goes to what is new.
 */

const AT = "2026-11-20T10:00:00.000Z";
const PROMPT_TEXT =
  "Build a personal finance dashboard with spending trends and recent transactions. Keep the transactions in Postgres, and let me import a CSV from my bank.";
const PROMPT: TranscriptItem = { kind: "message", key: 1, from: "user", text: PROMPT_TEXT };
const REPLY_TEXT =
  "I'll start with a Postgres schema for accounts and transactions, add an import endpoint for the CSV, then build the dashboard on top of the API.";
const REPLY: Extract<TranscriptItem, { kind: "message" }> = {
  kind: "message",
  key: 2,
  from: "agent",
  text: REPLY_TEXT,
};
const PLAN_STEPS = [
  "Postgres schema and first migration",
  "CSV import endpoint with validation",
  "Dashboard: balance, trend, recent activity",
  "Run migrations, tests and the build",
];
/** The plan with `done` steps finished and the next one under way. */
function plan(done: number): TranscriptItem {
  return {
    kind: "plan",
    key: 3,
    turnId: "hero-turn",
    items: PLAN_STEPS.map((content, index) => ({
      content,
      status: index < done ? "completed" : index === done ? "in_progress" : "pending",
    })),
  };
}
const SCHEMA_FILE = {
  path: "db/schema.ts",
  changeType: "created",
  diff: "+export const transactions = pgTable('transactions', {",
  added: 48,
  removed: 0,
} as const;
const ALL_FILES: TranscriptItem = {
  kind: "files",
  key: 4,
  files: [
    SCHEMA_FILE,
    {
      path: "server/routes/import.ts",
      changeType: "created",
      diff: "+app.post('/api/import', parseCsv, saveTransactions)",
      added: 96,
      removed: 0,
    },
    {
      path: "src/App.tsx",
      changeType: "created",
      diff: "+const { data } = useQuery(['transactions'], fetchTransactions)",
      added: 214,
      removed: 0,
    },
  ],
};
function checks(done: boolean): TranscriptItem {
  return {
    kind: "step",
    key: 5,
    at: AT,
    toolCallId: "hero-checks",
    toolName: "run_command",
    input: { command: "bun run db:migrate && bun run test && bun run build" },
    status: done ? "ok" : "running",
    output: done ? "Migrated. 18 tests passed. Build completed." : "",
    streamed: done
      ? "✓ Applied 0001_init.sql · 2 tables\n✓ 18 tests passed\n✓ Production build completed"
      : "✓ Applied 0001_init.sql · 2 tables\n✓ 18 tests passed\n  building for production…",
    files: [],
  };
}
const SUMMARY: TranscriptItem = {
  kind: "message",
  key: 6,
  from: "agent",
  text: "The ledger is running with a real database behind it. Import a CSV from the menu and the balance, trend and transactions update from Postgres. Migrations, tests and the build all passed.",
};

const SCHEMA_ONLY: TranscriptItem = { kind: "files", key: 4, files: [SCHEMA_FILE] };
/** The reply, `streamed` of the way in, by words. */
function reply(streamed: string): TranscriptItem {
  return { ...REPLY, text: streamed };
}
const ITEMS: Record<Exclude<DemoStage, "reply">, TranscriptItem[]> = {
  compose: [],
  working: [PROMPT, REPLY, plan(0), SCHEMA_ONLY],
  "plan-1": [PROMPT, REPLY, plan(1), SCHEMA_ONLY],
  "plan-2": [PROMPT, REPLY, plan(2), SCHEMA_ONLY],
  verifying: [PROMPT, REPLY, plan(3), ALL_FILES, checks(false)],
  verified: [PROMPT, REPLY, plan(4), ALL_FILES, checks(true), SUMMARY],
};
const WORKING: JobSummary = { phase: "working", phaseLabel: "Working", open: true };
const JOBS: Record<DemoStage, JobSummary | null> = {
  compose: null,
  reply: WORKING,
  working: WORKING,
  "plan-1": WORKING,
  "plan-2": WORKING,
  verifying: { phase: "verifying", phaseLabel: "Verifying", open: true },
  verified: { phase: "verified", phaseLabel: "Verified", open: false },
};
/** How long the ledger's row has been running at each beat; null once it is done. */
const MINUTES: Record<DemoStage, number | null | "new"> = {
  compose: "new",
  reply: 0,
  working: 1,
  "plan-1": 1,
  "plan-2": 1,
  verifying: 9,
  verified: null,
};
/** How long the prompt takes to type, and the reply to stream; both inside their beat. */
const TYPING_MS = 1300;
const STREAMING_MS = 1000;

const SCHEMA_DIFF: GitComparison["files"][number] = {
  path: "db/schema.ts",
  previousPath: null,
  status: "added",
  additions: 48,
  deletions: 0,
  binary: false,
  truncated: false,
  patch: [
    "@@ -0,0 +1,13 @@",
    "+export const accounts = pgTable('accounts', {",
    "+  id: uuid('id').primaryKey().defaultRandom(),",
    "+  name: text('name').notNull(),",
    "+});",
    "+",
    "+export const transactions = pgTable('transactions', {",
    "+  id: uuid('id').primaryKey().defaultRandom(),",
    "+  accountId: uuid('account_id').references(() => accounts.id),",
    "+  postedAt: date('posted_at').notNull(),",
    "+  merchant: text('merchant').notNull(),",
    "+  amount: numeric('amount', { precision: 12, scale: 2 }),",
    "+  category: text('category'),",
    "+});",
  ].join("\n"),
};

const noop = () => {};

/** The hero's two spaces: the whole workspace, and on a phone its right pane. */
export const HERO_SPACE = {
  wide: { width: 1280, height: 800 },
  narrow: { width: 360, height: 720, visible: 640 },
} satisfies Record<string, Space>;

export function HeroDemo({
  stage,
  playing = false,
  onFirstFrame,
}: {
  stage: DemoStage;
  /** The run has started, so the composer types and the reply streams. Before, both hold still. */
  playing?: boolean;
  /** The first beat has drawn: its schema is on screen. */
  onFirstFrame?: (() => void) | undefined;
}) {
  const typed = useWords(PROMPT_TEXT, TYPING_MS, playing && stage === "compose");
  const streamed = useWords(REPLY_TEXT, STREAMING_MS, playing && stage === "reply");
  const items = stage === "reply" ? [PROMPT, reply(streamed)] : ITEMS[stage];
  // The diff in Code is written when the agent starts work, never shown before it.
  const writing = stage !== "compose" && stage !== "reply";
  const previewOpen = stage === "verifying" || stage === "verified";
  // The reader's clock, read again at each beat, so "Working 9m" is nine minutes however long
  // the page was open before the hero played. Updated during render, React's way of deriving
  // state from a prop, so no frame draws a beat against the previous beat's clock.
  const [clock, setClock] = useState(() => ({ stage, now: Date.now() }));
  if (clock.stage !== stage) setClock({ stage, now: Date.now() });
  const now = clock.now;
  return (
    <DemoFrame
      label="Nap's workspace: a personal finance app built from a prompt, checked, and verified"
      className="lp-hero-demo"
      showcase={{
        ...SHOWCASE,
        composerText: stage === "compose" ? typed : undefined,
        // The reply streams as the product streams one, its words fading in as they arrive.
        streamingText: stage === "reply",
      }}
      // A phone shows the pane, where the run is seen: the schema, the app, then the Changes.
      narrowShows="pane"
      wide={HERO_SPACE.wide}
      narrow={HERO_SPACE.narrow}
      overlay={
        stage === "verified" && (
          <div className="lp-hero-changes">
            <div className="lp-panel-head">
              <Files className="size-3.5" />
              <span>Changes</span>
              <span className="lp-panel-aside">3 files · +358</span>
            </div>
            <div className="lp-hero-changes-body">
              <DrawnDiff file={SCHEMA_DIFF} writing />
            </div>
          </div>
        )
      }
    >
      <DemoWorkspace
        sessions={demoSessions(MINUTES[stage], now)}
        activeProjectId={LEDGER_ID}
        title="Personal ledger"
        job={JOBS[stage]}
        items={items}
        right={
          // Both panes are drawn so the switch can ease (`demo.css`): unmounting one and mounting
          // the other leaves the pane empty for as long as the arrival takes to fade in.
          <div className="lp-pane-stack">
            <div className="lp-pane" data-shown={!previewOpen}>
              <PaneTabs tabs={["Preview", "Code"]} active="Code" />
              <div className="lp-pane-code">
                <DrawnDiff file={SCHEMA_DIFF} onDrawn={onFirstFrame} writing={writing} />
              </div>
            </div>
            <div className="lp-pane" data-shown={previewOpen}>
              <PaneTabs tabs={["Preview", "Code"]} active="Preview" />
              <BrowserToolbar
                route="/"
                previewUrl={undefined}
                onRouteChange={noop}
                onReload={noop}
              />
              <div className="lp-pane-app ps-generated-app">
                {/* Mounted afresh when the pane opens, so the app's chart draws as it is seen
                    rather than behind the Code tab at load (`ledger-app.css`). */}
                <AppPreview key={previewOpen ? "open" : "closed"} />
              </div>
            </div>
          </div>
        }
      />
    </DemoFrame>
  );
}
