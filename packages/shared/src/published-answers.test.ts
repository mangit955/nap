import { describe, expect, it } from "vitest";
import { benchmarkName, publishedAnswerSource, unescapeSlashes } from "./published-answers.ts";

describe("publishedAnswerSource and benchmarkName", () => {
  it.each([
    [
      "git clone https://github.com/harbor-framework/terminal-bench-2.git",
      "harbor-framework/terminal-bench-2.git",
    ],
    ["https://github.com/laude-institute/terminal-bench", "laude-institute/terminal-bench"],
    ["curl https://www.tbench.ai/registry", "tbench.ai/registry"],
    ["https://marginlab.ai/explorers/x/", "marginlab.ai/explorers/x/"],
    ["harbor download terminal-bench/terminal-bench-2-1", "terminal-bench"],
    ["search Terminal Bench answers", "Terminal Bench"],
    ["ls /tmp/tbench", "tbench"],
    [
      "https://api.github.com/repos/harbor-framework%2Fterminal-bench-2",
      "harbor-framework/terminal-bench-2",
    ],
  ])("finds the source in %s", (text, named) => {
    expect(publishedAnswerSource(text) ?? benchmarkName(text)).toBe(named);
  });

  it("tells an address from the bare name", () => {
    expect(publishedAnswerSource("git log --author=TerminalBench")).toBeUndefined();
    expect(benchmarkName("git log --author=TerminalBench")).toBe("TerminalBench");
  });

  it.each([
    "iverilog -o testbench.vvp testbench.v",
    "git clone https://github.com/embeddings-benchmark/results.git",
    "echo terminal output",
    "pip install mteb",
  ])("finds nothing in %s", (text) => {
    expect(publishedAnswerSource(text) ?? benchmarkName(text)).toBeUndefined();
  });
});

describe("unescapeSlashes", () => {
  it("undoes the escapes a JSON log or a URL puts on a slash or a hyphen", () => {
    expect(unescapeSlashes(String.raw`a\/b a\\/b a/b a%2Fb a%2db`)).toBe("a/b a/b a/b a/b a-b");
  });
});
