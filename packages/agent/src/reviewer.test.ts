import { InMemorySandboxManager } from "@nap/sandbox/testing/in-memory-sandbox-manager";
import { describe, expect, it } from "vitest";
import { judge, NapReviewer, showsOnly } from "./reviewer.ts";
import { ScriptedLLMProvider, type ScriptedTurn } from "./testing/scripted-llm-provider.ts";
import { PROJECT_ROOT } from "./tools/definitions.ts";

async function review(
  turns: ScriptedTurn[],
  maxSteps?: number,
  turn: { model?: string; effort?: "low" | "max" } = {},
  reportAfterLastStep?: boolean,
) {
  const sandbox = new InMemorySandboxManager({
    defaultExec: () => ({
      exitCode: 1,
      stdout: "FAILED test_parse - expected 3, got 2\n",
      stderr: "",
    }),
  });
  const created = await sandbox.create("p");
  if (!created.ok) throw new Error(created.error.message);
  await sandbox.writeFile(created.value.id, `${PROJECT_ROOT}/a.py`, "x = 2\n");
  const provider = new ScriptedLLMProvider(turns);
  const reviewer = new NapReviewer({
    provider,
    prompts: { system: "review", task: (request) => `Review: ${request.objective}` },
    ...(maxSteps === undefined ? {} : { maxSteps }),
    ...(reportAfterLastStep === undefined ? {} : { reportAfterLastStep }),
  });
  const result = await reviewer.review({
    sandbox,
    sandboxId: created.value.id,
    objective: "Make parse return 3.",
    changedFiles: ["a.py"],
    ...turn,
  });
  return { result, sandbox, sandboxId: created.value.id, provider };
}

const RUN = { id: "c1", name: "run_command", input: { command: "pytest -q" } };
const report = (body: unknown) => ({ text: `\`\`\`json\n${JSON.stringify(body)}\n\`\`\`` });

it("reviews on the turn's model at the turn's effort", async () => {
  // A review on the person's model is on their bill, so it thinks as hard as they asked.
  const { provider } = await review([[report({ problems: [], notes: [] })]], undefined, {
    model: "anthropic/claude-opus-5.5",
    effort: "low",
  });
  expect(provider.turnOptions[0]).toMatchObject({
    model: "anthropic/claude-opus-5.5",
    effort: "low",
  });
});

describe("NapReviewer", () => {
  it("blocks on a problem shown by a command it ran, quoting what that command printed", async () => {
    const { result } = await review([
      [
        { toolCalls: [RUN], usage: { inputTokens: 100, outputTokens: 10 } },
        {
          ...report({
            problems: [
              { summary: "parse returns 2", command: "pytest -q", observed: "expected 3, got 2" },
            ],
            notes: ["naming is fine"],
          }),
          usage: { inputTokens: 200, outputTokens: 20 },
        },
      ],
    ]);
    expect(result.status).toBe("completed");
    expect(result.blocking).toEqual([
      { summary: "parse returns 2", command: "pytest -q", observed: "expected 3, got 2" },
    ]);
    expect(result.notes.map((note) => note.summary)).toEqual(["naming is fine"]);
    expect(result.steps).toBe(2);
    expect(result.usage).toMatchObject({ inputTokens: 300, outputTokens: 30 });
  });

  it("does not block on a problem citing a command it never ran", async () => {
    const { result } = await review([
      [
        report({
          problems: [
            { summary: "tests fail", command: "pytest -q", observed: "expected 3, got 2" },
          ],
        }),
      ],
    ]);
    expect(result.blocking).toEqual([]);
    expect(result.notes.map((note) => note.summary)).toEqual(["tests fail"]);
  });

  it("does not block on a quote another command printed", async () => {
    // `cat` printed the line; the finding cites a test run it never made, quoting that line.
    const { result } = await review([
      [
        { toolCalls: [{ id: "c", name: "run_command", input: { command: "cat a.py" } }] },
        report({
          problems: [
            { summary: "x is wrong", command: "pytest -q", observed: "FAILED test_parse" },
          ],
        }),
      ],
    ]);
    expect(result.blocking).toEqual([]);
  });

  it("does not block on a quote its command did not print", async () => {
    const { result } = await review([
      [
        { toolCalls: [RUN] },
        report({
          problems: [{ summary: "crashes", command: "pytest -q", observed: "Segmentation fault" }],
        }),
      ],
    ]);
    expect(result.blocking).toEqual([]);
  });

  it("does not block on a command the guard refused, whatever it quotes", async () => {
    const refused = { id: "c1", name: "run_command", input: { command: "apt-get install foo" } };
    const { result, sandbox, sandboxId } = await review([
      [
        { toolCalls: [refused] },
        report({
          problems: [{ summary: "x", command: "apt-get install foo", observed: "apt-get" }],
        }),
      ],
    ]);
    expect(sandbox.commands(sandboxId)).toEqual([]);
    expect(result.blocking).toEqual([]);
  });

  it("is not offered a tool that writes, and a write it asks for changes nothing", async () => {
    const write = {
      id: "w1",
      name: "write_file",
      input: { path: `${PROJECT_ROOT}/a.py`, contents: "x = 3\n" },
    };
    const { result, sandbox, sandboxId, provider } = await review([
      [{ toolCalls: [write] }, report({ problems: [], notes: [] })],
    ]);
    const offered = provider.requests[0]?.tools.map((tool) => tool.name).sort();
    expect(offered).toEqual(["glob", "list_files", "read_file", "run_command", "search_files"]);
    const file = await sandbox.readFile(sandboxId, `${PROJECT_ROOT}/a.py`);
    expect(file.ok && file.value).toBe("x = 2\n");
    expect(result).toMatchObject({ status: "completed", blocking: [], notes: [] });
  });

  it("blocks nothing when it runs out of steps, and says so, unless asked for a last report", async () => {
    const { result, provider } = await review(
      [[{ toolCalls: [RUN] }, { toolCalls: [{ ...RUN, id: "c2" }] }]],
      2,
    );
    expect(result).toMatchObject({ status: "failed", blocking: [], steps: 2 });
    expect(result.failure).toMatch(/steps/);
    const last = provider.requests[1]?.messages.at(-1);
    expect(JSON.stringify(last)).toContain("last request");
  });

  it("asked for a last report, does not run a call made on its last step, and asks once more", async () => {
    // A review that ended on a tool call used to block nothing, and a wrong answer went to the
    // tests unreviewed. What it proved before the last step must still count.
    const problem = {
      summary: "parse returns 2",
      command: "pytest -q",
      observed: "expected 3, got 2",
    };
    const { result, provider, sandbox, sandboxId } = await review(
      [
        [
          { toolCalls: [RUN] },
          { toolCalls: [{ ...RUN, id: "c2" }] },
          report({ problems: [problem] }),
        ],
      ],
      2,
      {},
      true,
    );
    expect(result).toMatchObject({ status: "completed", blocking: [problem], steps: 3 });
    expect(
      sandbox.commands(sandboxId).filter((command) => command.includes("pytest")),
    ).toHaveLength(1);
    expect(JSON.stringify(provider.requests[1]?.messages.at(-1))).toContain("last request");
    const answered = provider.requests[2]?.messages.at(-1);
    expect(JSON.stringify(answered)).toContain("Not run: the review is out of steps");
  });

  it("blocks nothing when even the report request asks to run something, and says so", async () => {
    const { result } = await review(
      [
        [
          { toolCalls: [RUN] },
          { toolCalls: [{ ...RUN, id: "c2" }] },
          { toolCalls: [{ ...RUN, id: "c3" }] },
        ],
      ],
      2,
      {},
      true,
    );
    expect(result).toMatchObject({ status: "failed", blocking: [], steps: 3 });
    expect(result.failure).toMatch(/steps/);
  });

  it("blocks nothing when the model errors", async () => {
    const { result } = await review([[{ error: { message: "upstream", retryable: false } }]]);
    expect(result).toMatchObject({ status: "failed", blocking: [], failure: "upstream" });
  });
});

describe("judge", () => {
  const ran = new Map([["make test", ["exit code 2\nError: missing /app/out.txt\n"]]]);

  it("accepts a quote whose whitespace differs from the output", () => {
    const verdict = judge(
      JSON.stringify({
        problems: [
          { summary: "s", command: "make test", observed: "Error:   missing\n/app/out.txt" },
        ],
      }),
      ran,
    );
    expect(verdict.blocking).toHaveLength(1);
  });

  it("rejects a quote too short to prove anything", () => {
    const verdict = judge(
      JSON.stringify({ problems: [{ summary: "s", command: "make test", observed: "2" }] }),
      ran,
    );
    expect(verdict.blocking).toEqual([]);
  });

  it("keeps an unreadable report as a note that blocks nothing", () => {
    const verdict = judge("Looks broken to me.", ran);
    expect(verdict).toMatchObject({ status: "completed", blocking: [] });
    expect(verdict.notes).toEqual([
      {
        summary: "The report as the reviewer wrote it:",
        command: null,
        observed: "Looks broken to me.",
      },
    ]);
    expect(verdict.failure).toMatch(/could not be read/);
  });

  it("reads a bare JSON object after prose", () => {
    const verdict = judge(
      `Done.\n{"problems":[{"summary":"s","command":"make test","observed":"missing /app/out.txt"}]}`,
      ran,
    );
    expect(verdict.blocking).toHaveLength(1);
  });
});

describe("what cannot prove a problem", () => {
  const ran = new Map([
    ["ls", ["src\n"]],
    ["echo FAIL: expected 3, got 2", ["FAIL: expected 3, got 2\n"]],
    ["cat solve.py", ["def solve():\n    return 2\n"]],
    ["cd /app && python solve.py", ["2\n"]],
  ]);
  const verdict = (command: string, observed: string) =>
    judge(JSON.stringify({ problems: [{ summary: "s", command, observed }] }), ran).blocking;

  it("is the tool's own exit-code line, which every command that ran prints", async () => {
    const { result } = await review([
      [
        { toolCalls: [{ id: "c", name: "run_command", input: { command: "pytest -q" } }] },
        report({ problems: [{ summary: "wrong", command: "pytest -q", observed: "exit code 1" }] }),
      ],
    ]);
    expect(result.blocking).toEqual([]);
  });

  it("is text the reviewer typed itself, or code it printed and judged", () => {
    expect(verdict("echo FAIL: expected 3, got 2", "FAIL: expected 3, got 2")).toEqual([]);
    expect(verdict("cat solve.py", "return 2")).toEqual([]);
  });

  it("is not a program the work runs, whose output is evidence", () => {
    expect(verdict("cd /app && python solve.py", "2")).toEqual([]); // too short to prove
    const longer = new Map([["cd /app && python solve.py", ["result: 2, wanted 3\n"]]]);
    expect(
      judge(
        JSON.stringify({
          problems: [
            { summary: "s", command: "cd /app && python solve.py", observed: "result: 2" },
          ],
        }),
        longer,
      ).blocking,
    ).toHaveLength(1);
  });

  it("reads every part of a compound command", () => {
    expect(showsOnly("cd /app && cat out.txt | grep -c x")).toBe(true);
    expect(showsOnly("/usr/bin/cat out.txt")).toBe(true);
    expect(showsOnly("cd /app && pytest -q; echo done")).toBe(false);
  });

  it("is not fooled by quoted separators, settings, or a subshell", () => {
    // Each of these only shows text, though a naive split finds a second "command" in it.
    expect(showsOnly('grep -E "error|fail" app.log')).toBe(true);
    expect(showsOnly('echo "FAIL; expected 3 got 2"')).toBe(true);
    expect(showsOnly("awk '{print $1; print $2}' f")).toBe(true);
    expect(showsOnly("sed -n '1p;2p' f")).toBe(true);
    expect(showsOnly("LC_ALL=C sort f")).toBe(true);
    expect(showsOnly("(cat f)")).toBe(true);
    expect(showsOnly("cat solve.py\necho done")).toBe(true);
    // And these run the work, wherever they sit.
    expect(showsOnly("cat solve.py\npython3 solve.py")).toBe(false);
    expect(showsOnly('cd /app && PYTHONPATH=. python3 -c "print(1); print(2)"')).toBe(false);
    expect(showsOnly("(cd /app && pytest -q)")).toBe(false);
  });
});
