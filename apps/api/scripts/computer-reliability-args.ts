import type { ScriptedTurn } from "@nap/agent/testing/scripted-llm-provider";
import { NAP_TEMPLATE } from "@nap/sandbox/template";
import { modelSupportsImages } from "@nap/shared/model-capabilities";
import type { Result } from "@nap/shared/result";
import { RELIABILITY_APP_IDS } from "./computer-reliability-apps.ts";

type AppId = (typeof RELIABILITY_APP_IDS)[number];
export type ReliabilityOptions = {
  /** `null` is the scripted model: no network, no spend, and a verdict that is always passed. */
  model: string | null;
  apps: AppId[];
  runs: number;
  out: string | null;
  /** Required for any model that is not `:free`, so nothing is spent by accident. */
  allowSpend: boolean;
  /** Stop starting runs once the key has spent this much, in US dollars. Comes with `allowSpend`. */
  maxSpendUsd: number | null;
  /**
   * The E2B template to run each test's machine from, or null for the local Docker desktop. E2B
   * bills machine time whatever the model, so it needs `allowSpend`; the cap counts model spend.
   */
  e2b: string | null;
};

export function parseReliabilityArgs(
  args: readonly string[],
): Result<ReliabilityOptions, { message: string }> {
  const refuse = (message: string) => ({ ok: false as const, error: { message } });
  const options: ReliabilityOptions = {
    model: null,
    apps: [...RELIABILITY_APP_IDS],
    runs: 10,
    out: null,
    allowSpend: false,
    maxSpendUsd: null,
    e2b: null,
  };
  const seen = new Set<string>();
  for (const arg of args) {
    const [flag = "", value = ""] = arg.split(/=(.*)/s);
    if (seen.has(flag)) return refuse(`Repeated flag: ${flag}`);
    seen.add(flag);
    if (arg === "--allow-spend") options.allowSpend = true;
    else if (arg === "--e2b") options.e2b = NAP_TEMPLATE;
    else if (flag === "--e2b" && /^[a-z0-9][a-z0-9-]*$/.test(value)) options.e2b = value;
    else if (flag === "--model" && modelSupportsImages(value)) options.model = value;
    else if (flag === "--model")
      return refuse(`${value} is not a model Nap lets use the computer.`);
    else if (flag === "--apps") {
      const apps = value.split(",");
      if (
        !apps.every((app): app is AppId => (RELIABILITY_APP_IDS as readonly string[]).includes(app))
      )
        return refuse(`--apps takes a comma-separated subset of ${RELIABILITY_APP_IDS.join(",")}.`);
      options.apps = apps;
    } else if (
      flag === "--runs" &&
      /^\d+$/.test(value) &&
      Number(value) >= 1 &&
      Number(value) <= 100
    )
      options.runs = Number(value);
    else if (flag === "--out" && value.trim()) options.out = value;
    else if (flag === "--max-spend" && /^\d+(\.\d+)?$/.test(value) && Number(value) > 0)
      options.maxSpendUsd = Number(value);
    else return refuse(`Unknown or invalid argument: ${arg}`);
  }
  // Consent and a ceiling arrive together: consent with no ceiling has no stopping point.
  if (options.allowSpend !== (options.maxSpendUsd !== null))
    return refuse("--allow-spend and --max-spend=<usd> are given together or not at all.");
  if (options.e2b !== null && !options.allowSpend)
    return refuse("--e2b bills E2B machine time. Pass --allow-spend once the cost is agreed.");
  return { ok: true, value: options };
}

/**
 * Why the next run must not start, or null when it may. Checked before every run of a capped pass.
 *
 * The key's usage is the only spend figure there is, so a capped pass whose usage cannot be read
 * stops: treating an unreadable figure as "no cap" would let every paid run start unchecked. A run
 * already under way is not stopped, so a pass can end a little over its cap.
 */
export function spendStop(
  capUsd: number | null,
  startUsd: number | null,
  nowUsd: number | null,
): string | null {
  if (capUsd === null) return null;
  if (startUsd === null || nowUsd === null)
    return "Stopping: the key's spend could not be read, so the cap cannot be enforced.";
  const spent = nowUsd - startUsd;
  return spent >= capUsd ? `Stopping: spent $${spent.toFixed(4)} of the $${capUsd} cap.` : null;
}

const computer = (id: string, actions: unknown[]) => ({
  toolCalls: [{ id, name: "computer", input: { actions } }],
});

/**
 * A test turn with no judgement in it: set up, declare one assertion, click, look, pass.
 *
 * What a scripted run measures is everything around the model — the machine, the desktop's cold
 * start, input, screenshots reaching the model, the ledger, the recording — so a failure here is
 * Nap's alone. It clicks the middle of the screen, which is harmless on every app here.
 */
export function scriptedTestTurn(): ScriptedTurn {
  const assertion = {
    type: "assertion",
    id: "app-visible",
    expectation: "The app is still shown after a click on the page.",
  };
  return [
    computer("setup", [
      { action: "annotate", annotation: { type: "setup", description: "Open the app." } },
      { action: "screenshot" },
    ]),
    computer("input", [
      {
        action: "annotate",
        annotation: { type: "test_start", id: "visible", description: "Click the page" },
      },
      { action: "annotate", annotation: { ...assertion, result: "untested" } },
      { action: "annotate", annotation: { type: "action", description: "Click the page body." } },
      { action: "left_click", coordinate: [512, 700] },
      { action: "wait", duration: 0.5 },
      { action: "screenshot" },
    ]),
    computer("verdict", [{ action: "annotate", annotation: { ...assertion, result: "passed" } }]),
    { text: "The scripted check passed." },
  ];
}
