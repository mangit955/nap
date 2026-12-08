/**
 * One Terminal-Bench task, run by Nap's agent inside the task's own machine.
 *
 * Started by `harbor/nap_harbor/agent.py` for each trial, never by hand: its stdout and stdin are
 * the exec channel to the task's machine (see `@nap/sandbox/exec-channel`), so everything meant
 * for a person goes to stderr, which the Python side files as `nap.log`.
 *
 * Only the wiring lives here. The turn is `runTaskTurn` and the command line is
 * `parseHarborTaskArgs`, both tested; see harbor/README.md for how a run is started.
 */

import { createWriteStream, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { NapAgentService } from "@nap/agent/agent-service";
import { ClaudeProvider } from "@nap/agent/claude-provider";
import { countRequests } from "@nap/agent/counted-client";
import { createOpenRouterClient, toOpenRouterModel } from "@nap/agent/openrouter";
import { NapReviewer } from "@nap/agent/reviewer";
import { ScriptedLLMProvider, type ScriptedTurn } from "@nap/agent/testing/scripted-llm-provider";
import { NapContextEngine } from "@nap/context/context-engine";
import { NoopMemoryProvider } from "@nap/context/noop-memory-provider";
import { REVIEW_PROMPTS } from "@nap/context/review-prompt";
import { ChannelSandboxManager } from "@nap/sandbox/channel-sandbox-manager";
import { LineExecChannel } from "@nap/sandbox/exec-channel";
import { loadEnvFile } from "@nap/shared/env-file";
import { PROJECT_ROOT_PATH } from "@nap/shared/files-protocol";
import type { LLMProvider } from "@nap/shared/ports/llm-provider";
import {
  HARBOR_TASK_DEFAULTS,
  HARBOR_TASK_FILES,
  HARBOR_TASK_USAGE,
  parseHarborTaskArgs,
} from "../src/harbor-task-args.ts";
import { formatEvent } from "../src/harness.ts";
import { runTaskTurn } from "../src/task-turn.ts";

/** Credentials live here by convention; Bun only auto-loads a `.env` from the working directory. */
const ENV_FILE = join(import.meta.dirname, "..", "..", "..", "apps", "api", ".env");

// Stdout is the channel. Anything a library prints with `console.log` would be read as a line of
// it — ignored, but lost to the log — so the console goes to stderr from here on.
console.log = console.error;

const parsed = parseHarborTaskArgs(process.argv.slice(2));
if (!parsed.ok) {
  console.error(`${parsed.error}\n\n${HARBOR_TASK_USAGE}`);
  process.exit(2);
}
const options = parsed.value;

/** The scripted agent's first answer, and the file it writes. */
const MARKER = `${PROJECT_ROOT_PATH}/nap-scripted.txt`;
const MARKER_TEXT = "written by Nap's scripted model\n";
/** What a scripted review's command writes, in the task's directory and outside it. */
const REVIEW_SCRATCH = `${PROJECT_ROOT_PATH}/nap-review-scratch.txt`;
const REVIEW_PROBE = "/tmp/nap-review-probe";

/**
 * What `--scripted` runs instead of a model: one command and one file in the task's machine,
 * then an answer. Each goes through the channel, so a wiring check exercises both kinds of tool
 * the real agent uses, and the file is something a test can look for afterwards
 * (harbor/tests/test_nap_entrypoint.py).
 *
 * With `--review` the script goes on, so a reviewed turn can be seen whole on a real machine: the
 * review's command writes in the task's directory (which must be put back) and in `/tmp` (which a
 * person's sandbox would refuse), then proves a problem from what it printed; the agent, sent
 * back, writes a second file; a second review finds nothing.
 */
function scriptedProvider(review: boolean): LLMProvider {
  const answer: ScriptedTurn = [
    { toolCalls: [{ id: "call_1", name: "run_command", input: { command: "pwd -P && ls -a" } }] },
    {
      toolCalls: [
        { id: "call_2", name: "write_file", input: { path: MARKER, contents: MARKER_TEXT } },
      ],
      usage: { inputTokens: 1_000, outputTokens: 40 },
    },
    { text: "Wrote the marker file.", usage: { inputTokens: 1_100, outputTokens: 10 } },
  ];
  if (!review) return new ScriptedLLMProvider([answer]);
  const probe = `echo probe > ${REVIEW_SCRATCH} && mkdir -p ${REVIEW_PROBE} && cat ${MARKER}`;
  const reviewing = (problems: unknown[]): ScriptedTurn => [
    {
      toolCalls: [{ id: "review_1", name: "run_command", input: { command: probe } }],
      usage: { inputTokens: 500, outputTokens: 20 },
    },
    {
      text: JSON.stringify({ problems, notes: [] }),
      usage: { inputTokens: 600, outputTokens: 30 },
    },
  ];
  return new ScriptedLLMProvider([
    answer,
    reviewing([
      {
        summary: "The marker says only who wrote it, not that the task was done.",
        command: probe,
        observed: MARKER_TEXT.trim(),
      },
    ]),
    [
      {
        toolCalls: [
          {
            id: "call_3",
            name: "write_file",
            input: { path: `${PROJECT_ROOT_PATH}/nap-fixed.txt`, contents: "fixed after review\n" },
          },
        ],
        usage: { inputTokens: 1_500, outputTokens: 30 },
      },
      { text: "Fixed it.", usage: { inputTokens: 1_600, outputTokens: 5 } },
    ],
    reviewing([]),
  ]);
}

if (!options.scripted) {
  loadEnvFile(ENV_FILE, process.env);
  if (!process.env.OPENROUTER_API_KEY) {
    console.error(
      `OPENROUTER_API_KEY is not set. Add it to ${ENV_FILE}, or export it, then retry.`,
    );
    process.exit(2);
  }
}

const channel = new LineExecChannel((line) => process.stdout.write(`${line}\n`));
const answers = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
// Harbor closes the channel when it gives up on the trial: its timeout, or an interrupt. Nothing
// can reach the machine after that, so the turn stops rather than spending requests on tools that
// can only fail, and still writes what it counted.
const stopped = new AbortController();
answers.on("line", (line) => channel.receive(line));
answers.on("close", () => {
  channel.close("Harbor closed the channel to the task's machine.");
  stopped.abort();
});

const instruction = readFileSync(join(options.jobDir, HARBOR_TASK_FILES.instruction), "utf8");
const trajectory = createWriteStream(join(options.jobDir, HARBOR_TASK_FILES.trajectory));

console.error(
  `Nap on a Terminal-Bench task — ${options.model}, ` +
    (options.uncapped ? "uncapped" : `${options.maxSteps} steps at most`) +
    (options.review ? ", reviewed" : "") +
    (options.timeLimitSeconds === null
      ? ", no time limit given"
      : `, ${options.timeLimitSeconds}s to finish`) +
    (options.scripted ? ", scripted" : options.spend ? ", spending allowed" : ", free"),
);

// The scripted model sends no HTTP requests, so none are counted; its steps still are, at the
// provider, like a real model's.
const http = options.scripted ? undefined : countRequests(createOpenRouterClient());

const result = await runTaskTurn({
  sandbox: new ChannelSandboxManager({ sandboxId: "harbor-task", channel: channel.exec }),
  context: new NapContextEngine(),
  memory: new NoopMemoryProvider(),
  provider:
    http === undefined
      ? scriptedProvider(options.review)
      : new ClaudeProvider({
          model: toOpenRouterModel(options.model),
          effort: HARBOR_TASK_DEFAULTS.effort,
          maxTokens: HARBOR_TASK_DEFAULTS.maxOutputTokens,
          client: http.client,
        }),
  requests: http?.requests ?? (() => 0),
  signal: stopped.signal,
  agentFor: (provider, maxSteps, hooks) =>
    new NapAgentService({
      provider,
      hooks: () => [...hooks],
      budget: {
        maxSteps,
        ...(options.maxTokens === null ? {} : { maxTokens: options.maxTokens }),
      },
    }),
  maxSteps: options.maxSteps,
  ...(options.review
    ? {
        reviewerFor: (provider: LLMProvider) =>
          new NapReviewer({ provider, prompts: REVIEW_PROMPTS, reportAfterLastStep: true }),
      }
    : {}),
  instruction,
  model: options.model,
  ...(options.timeLimitSeconds === null ? {} : { timeLimitSeconds: options.timeLimitSeconds }),
  onEvent: (event) => {
    trajectory.write(`${JSON.stringify(event)}\n`);
    console.error(formatEvent(event));
  },
});

await new Promise<void>((resolve) => trajectory.end(resolve));
writeFileSync(
  join(options.jobDir, HARBOR_TASK_FILES.result),
  `${JSON.stringify(result, null, 2)}\n`,
);
console.error(
  `\n${result.status} in ${(result.durationMs / 1_000).toFixed(1)}s — ${result.steps} steps, ` +
    `${result.requests} model requests, ` +
    (result.reviews === undefined
      ? ""
      : `${result.reviews.length} reviews (${result.reviews.filter((review) => review.sentBack).length} sent it back${result.unreviewed ? `; last claim unreviewed: ${result.unreviewed}` : ""}), `) +
    `${result.usage.inputTokens} input and ${result.usage.outputTokens} output tokens` +
    (result.failure === null ? "" : ` — ${result.failure.reason}: ${result.failure.message}`),
);
// Exits whatever the outcome: the result file says how the turn went, and stdin, still open to
// Harbor, would otherwise keep this process alive.
process.exit(0);
