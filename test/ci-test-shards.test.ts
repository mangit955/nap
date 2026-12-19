import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";

/**
 * CI runs `bun run test` split across a matrix of runners, one `--shard=<n>/<total>` each. A matrix
 * that names fewer shards than the total, or a total changed without the matrix, leaves a slice of
 * the suite run nowhere while every job shows green.
 */

const Steps = z.array(z.object({ run: z.string().optional() }));

const Workflow = z.object({
  jobs: z.record(z.string(), z.object({ steps: Steps })).and(
    z.object({
      test: z.object({
        strategy: z.object({
          "fail-fast": z.boolean(),
          matrix: z.object({ shard: z.array(z.number()) }),
        }),
        steps: Steps,
      }),
    }),
  ),
});

/** `bun run test` and any arguments, not `test:py` or `test:integration`. */
const RUNS_THE_SUITE = /^bun run test(\s|$)/;

const SHARDED = /^bun run test --shard=\$\{\{ matrix\.shard \}\}\/(\d+)$/;

function workflow() {
  return Workflow.parse(
    parse(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8")),
  );
}

/** What is wrong with a test job's shards: the matrix must be exactly 1 to the total, in order. */
function shardProblems(shards: readonly number[], runs: readonly string[]): string[] {
  const commands = runs.filter((run) => RUNS_THE_SUITE.test(run));
  if (commands.length !== 1)
    return [`expected one \`bun run test\` step, found ${commands.length}`];
  const total = Number(SHARDED.exec(commands[0] ?? "")?.[1]);
  if (!Number.isInteger(total)) return [`\`${commands[0]}\` is not split by the matrix's shard`];
  const expected = Array.from({ length: total }, (_, i) => i + 1);
  return JSON.stringify(shards) === JSON.stringify(expected)
    ? []
    : [`the matrix runs shards ${shards.join(", ")} of ${total}`];
}

describe("CI's test shards", () => {
  it("run every shard of the suite, each once", () => {
    const { test } = workflow().jobs;
    const runs = test.steps.flatMap((step) => (step.run === undefined ? [] : [step.run]));
    expect(shardProblems(test.strategy.matrix.shard, runs)).toEqual([]);
  });

  it("are the only place the suite runs, so no job runs it a second time whole", () => {
    const runners = Object.entries(workflow().jobs)
      .filter(([, job]) => job.steps.some((step) => RUNS_THE_SUITE.test(step.run ?? "")))
      .map(([name]) => name);
    expect(runners).toEqual(["test"]);
  });

  it("let every shard finish when one fails, so all of a push's failures are seen", () => {
    expect(workflow().jobs.test.strategy["fail-fast"]).toBe(false);
  });

  it("catch a matrix that misses a shard, repeats one, or is unsplit", () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression, kept literal.
    const run = "bun run test --shard=${{ matrix.shard }}/4";
    expect(shardProblems([1, 2, 3, 4], [run])).toEqual([]);
    expect(shardProblems([1, 2, 3], [run])).toEqual(["the matrix runs shards 1, 2, 3 of 4"]);
    expect(shardProblems([1, 2, 2, 4], [run])).toEqual(["the matrix runs shards 1, 2, 2, 4 of 4"]);
    expect(shardProblems([1, 2, 3, 4], ["bun run test"])).toEqual([
      "`bun run test` is not split by the matrix's shard",
    ]);
    expect(shardProblems([1], [])).toEqual(["expected one `bun run test` step, found 0"]);
  });
});
