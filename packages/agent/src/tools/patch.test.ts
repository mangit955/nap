import { InMemorySandboxManager } from "@nap/sandbox/testing/in-memory-sandbox-manager";
import type { PendingEvent } from "@nap/shared/ports/event-store";
import { beforeEach, describe, expect, it } from "vitest";
import type { ToolContext } from "./context.ts";
import { PROJECT_ROOT } from "./definitions.ts";
import { executeTool } from "./execute.ts";
import { FileLedger } from "./ledger.ts";
import { applyHunks, type Hunk, parsePatch } from "./patch.ts";

const APP = `${PROJECT_ROOT}/src/App.tsx`;
const encode = (text: string) => new TextEncoder().encode(text);

function hunk(partial: Partial<Hunk>): Hunk {
  return { anchor: null, before: [], after: [], atEnd: false, ...partial };
}

describe("parsePatch", () => {
  it("reads every kind of section", () => {
    const parsed = parsePatch(
      [
        "*** Begin Patch",
        "*** Add File: src/new.ts",
        "+export const a = 1;",
        "+",
        "*** Update File: src/App.tsx",
        "*** Move to: src/Main.tsx",
        "@@ function App() {",
        " const a = 1;",
        "-const b = 2;",
        "+const b = 3;",
        "*** End of File",
        "*** Delete File: src/old.ts",
        "*** End Patch",
      ].join("\n"),
    );
    expect(parsed).toEqual({
      ok: true,
      value: [
        { kind: "add", path: "src/new.ts", contents: "export const a = 1;\n\n" },
        {
          kind: "update",
          path: "src/App.tsx",
          moveTo: "src/Main.tsx",
          hunks: [
            {
              anchor: "function App() {",
              before: ["const a = 1;", "const b = 2;"],
              after: ["const a = 1;", "const b = 3;"],
              context: [0, null],
              atEnd: true,
            },
          ],
        },
        { kind: "delete", path: "src/old.ts" },
      ],
    });
  });

  it("accepts a first hunk with no @@ line and a context line that lost its space", () => {
    const parsed = parsePatch(
      "*** Begin Patch\n*** Update File: a.ts\n x\n\n-y\n+z\n*** End Patch",
    );
    expect(parsed.ok && parsed.value[0]).toEqual({
      kind: "update",
      path: "a.ts",
      moveTo: null,
      hunks: [hunk({ before: ["x", "", "y"], after: ["x", "", "z"], context: [0, 1, null] })],
    });
  });

  it("finds the patch inside a fence or a heredoc", () => {
    const parsed = parsePatch(
      "```\napply_patch <<'EOF'\n*** Begin Patch\n*** Delete File: a.ts\n*** End Patch\nEOF\n```",
    );
    expect(parsed).toEqual({ ok: true, value: [{ kind: "delete", path: "a.ts" }] });
  });

  it.each([
    ["no begin marker", "*** Update File: a.ts\n+x\n*** End Patch", /must start/],
    ["no end marker", "*** Begin Patch\n*** Delete File: a.ts", /must end/],
    [
      "an added line without +",
      "*** Begin Patch\n*** Add File: a.ts\nx\n*** End Patch",
      /starts with "\+"/,
    ],
    [
      "an update with nothing in it",
      "*** Begin Patch\n*** Update File: a.ts\n*** End Patch",
      /no changes/,
    ],
    ["a stray line", "*** Begin Patch\nhello\n*** End Patch", /Expected a file header/],
    ["no sections", "*** Begin Patch\n*** End Patch", /changes no files/],
    [
      "a bad hunk marker",
      "*** Begin Patch\n*** Update File: a.ts\n@@\n*x\n*** End Patch",
      /start with/,
    ],
  ])("refuses %s", (_name, text, message) => {
    const parsed = parsePatch(text);
    expect(parsed.ok).toBe(false);
    expect(parsed.ok ? "" : parsed.error).toMatch(message);
  });
});

describe("applyHunks", () => {
  const SOURCE = "function a() {\n  return 1;\n}\n\nfunction b() {\n  return 1;\n}\n";

  it("places a hunk by its context alone", () => {
    expect(
      applyHunks(SOURCE, [
        hunk({
          before: ["function b() {", "  return 1;"],
          after: ["function b() {", "  return 2;"],
        }),
      ]),
    ).toEqual({ ok: true, value: SOURCE.replace("b() {\n  return 1", "b() {\n  return 2") });
  });

  it("uses the anchor to choose between identical stretches", () => {
    const applied = applyHunks(SOURCE, [
      hunk({ anchor: "function b() {", before: ["  return 1;"], after: ["  return 2;"] }),
    ]);
    expect(applied).toEqual({
      ok: true,
      value: SOURCE.replace("b() {\n  return 1", "b() {\n  return 2"),
    });
  });

  it("applies hunks in order, each after the last", () => {
    const applied = applyHunks(SOURCE, [
      hunk({ before: ["  return 1;"], after: ["  return 10;"] }),
      hunk({ before: ["  return 1;"], after: ["  return 20;"] }),
    ]);
    expect(applied.ok && applied.value).toContain("return 10;\n}\n\nfunction b() {\n  return 20;");
  });

  it("forgives trailing whitespace and then indentation, but nothing looser", () => {
    expect(
      applyHunks("  x = 1;   \n", [hunk({ before: ["  x = 1;"], after: ["  x = 2;"] })]),
    ).toEqual({
      ok: true,
      value: "  x = 2;\n",
    });
    expect(applyHunks("\tx = 1;\n", [hunk({ before: ["x = 1;"], after: ["x = 2;"] })])).toEqual({
      ok: true,
      value: "x = 2;\n",
    });
    expect(applyHunks("x=1;\n", [hunk({ before: ["x = 1;"], after: ["x = 2;"] })]).ok).toBe(false);
  });

  it("holds an end-of-file hunk to the file's last lines", () => {
    const text = "a\nb\na\nb\n";
    expect(
      applyHunks(text, [hunk({ before: ["a", "b"], after: ["a", "c"], atEnd: true })]),
    ).toEqual({ ok: true, value: "a\nb\na\nc\n" });
  });

  it("appends a pure insertion with no anchor, and inserts one after its anchor", () => {
    expect(applyHunks("a\n", [hunk({ after: ["b"] })])).toEqual({ ok: true, value: "a\nb\n" });
    expect(applyHunks("a\nc\n", [hunk({ anchor: "a", after: ["b"] })])).toEqual({
      ok: true,
      value: "a\nb\nc\n",
    });
  });

  it("keeps a file without a final newline that way", () => {
    expect(applyHunks("a\nb", [hunk({ before: ["b"], after: ["c"] })])).toEqual({
      ok: true,
      value: "a\nc",
    });
  });

  it("says which hunk failed and what it expected", () => {
    const applied = applyHunks(SOURCE, [
      hunk({ before: ["  return 1;"], after: ["  return 3;"] }),
      hunk({ before: ["  return 9;"], after: ["  return 3;"] }),
    ]);
    expect(applied).toEqual({
      ok: false,
      error: "Hunk 2: these lines are not in the file:\n  return 9;",
    });
  });
});

describe("apply_patch", () => {
  let manager: InMemorySandboxManager;
  let sandboxId: string;
  let events: PendingEvent[];
  let ledger: FileLedger;

  beforeEach(async () => {
    manager = new InMemorySandboxManager();
    const created = await manager.create("project");
    if (!created.ok) throw new Error(created.error.message);
    sandboxId = created.value.id;
    events = [];
    ledger = new FileLedger();
    manager.script(/^rm -f -- /, {});
    await manager.writeFile(sandboxId, APP, "export function App() {\n  return null;\n}\n");
    await manager.writeFile(sandboxId, `${PROJECT_ROOT}/src/old.ts`, "old\n");
  });

  function patch(...lines: string[]) {
    const ctx: ToolContext = {
      sessionId: "2a3f8a24-6c1b-4e0e-9b6f-3a5c0a1d9e77",
      turnId: "7c9b1a52-8d3e-4f21-a0c4-1b2d3e4f5a6b",
      sandboxId,
      sandbox: manager,
      ledger,
      emit: (event) => events.push(event as PendingEvent),
    };
    return executeTool(
      {
        id: "toolu_patch",
        name: "apply_patch",
        input: { patch: ["*** Begin Patch", ...lines, "*** End Patch"].join("\n") },
      },
      ctx,
    );
  }

  it("adds, updates and deletes, reporting each change to the log", async () => {
    const result = await patch(
      "*** Add File: src/Hello.tsx",
      "+export const Hello = () => <p>hi</p>;",
      `*** Update File: ${APP}`,
      "@@",
      "-  return null;",
      "+  return <Hello />;",
      "*** Delete File: src/old.ts",
    );

    expect(result).toEqual({
      ok: true,
      output: `Added ${PROJECT_ROOT}/src/Hello.tsx\nUpdated ${APP}\nDeleted ${PROJECT_ROOT}/src/old.ts`,
    });
    expect(await manager.readFile(sandboxId, APP)).toEqual({
      ok: true,
      value: "export function App() {\n  return <Hello />;\n}\n",
    });
    expect(manager.commands(sandboxId)).toEqual([`rm -f -- '${PROJECT_ROOT}/src/old.ts'`]);
    expect(
      events
        .filter((event) => event.type === "file.changed")
        .map(
          (event) =>
            event.type === "file.changed" && [event.payload.path, event.payload.changeType],
        ),
    ).toEqual([
      [`${PROJECT_ROOT}/src/Hello.tsx`, "created"],
      [APP, "modified"],
      [`${PROJECT_ROOT}/src/old.ts`, "deleted"],
    ]);
    // src/old.ts was never read, and deleting it needs no read — deliberately, see the ledger.
    // A file the patch created whole is known. One it updated without reading is not: the
    // hunks prove only the lines they quote, so overwriting it still needs a read.
    expect(ledger.knows(`${PROJECT_ROOT}/src/Hello.tsx`)).toBe(true);
    expect(ledger.knows(APP)).toBe(false);
    expect(ledger.knows(`${PROJECT_ROOT}/src/old.ts`)).toBe(false);
  });

  it("keeps a file it updated known, and carries that to where it moved, only if it was read", async () => {
    ledger.remember(APP);
    const updated = await patch(`*** Update File: ${APP}`, "@@", "-  return null;", "+  return 1;");
    expect(updated.ok).toBe(true);
    expect(ledger.knows(APP)).toBe(true);

    const moved = await patch(
      `*** Update File: ${APP}`,
      "*** Move to: src/Main.tsx",
      "@@",
      "-  return 1;",
      "+  return 2;",
      "*** Update File: src/old.ts",
      "*** Move to: src/new.ts",
      "@@",
      "-old",
      "+new",
    );
    expect(moved.ok).toBe(true);
    expect(ledger.knows(`${PROJECT_ROOT}/src/Main.tsx`)).toBe(true);
    expect(ledger.knows(`${PROJECT_ROOT}/src/new.ts`)).toBe(false);
  });

  it("moves a file, writing the new path and removing the old", async () => {
    const result = await patch(
      `*** Update File: ${APP}`,
      "*** Move to: src/Main.tsx",
      "@@",
      "-  return null;",
      "+  return 1;",
    );
    expect(result.ok).toBe(true);
    expect((await manager.readFile(sandboxId, `${PROJECT_ROOT}/src/Main.tsx`)).ok).toBe(true);
    expect(manager.commands(sandboxId)).toEqual([`rm -f -- '${APP}'`]);
  });

  describe("a file that is not UTF-8", () => {
    // 0xFF never appears in UTF-8. A lossy decode turns it into U+FFFD, whose encoding is three
    // other bytes, so writing the decoded text back would change a byte no hunk mentioned.
    const latin1 = Uint8Array.from([...encode("caf"), 0xff, ...encode("\nold-marker\n")]);
    const LATIN1 = `${PROJECT_ROOT}/src/latin1.txt`;

    beforeEach(async () => {
      await manager.writeFileBytes(sandboxId, LATIN1, latin1);
    });

    it.each([
      ["updated in place", []],
      ["moved", ["*** Move to: src/moved.txt"]],
    ])("is refused, byte for byte unchanged, when %s", async (_, move) => {
      const result = await patch(
        `*** Update File: ${LATIN1}`,
        ...move,
        "@@",
        "-old-marker",
        "+new-marker",
      );

      expect(result.ok).toBe(false);
      expect(result.output).toMatch(/not valid UTF-8.*Nothing was changed/s);
      expect(await manager.readFileBytes(sandboxId, LATIN1)).toEqual({ ok: true, value: latin1 });
      expect((await manager.readFile(sandboxId, `${PROJECT_ROOT}/src/moved.txt`)).ok).toBe(false);
      expect(manager.commands(sandboxId)).toEqual([]);
      expect(events.filter((event) => event.type === "file.changed")).toEqual([]);
    });

    it("stops every other section of the patch, before or after it", async () => {
      const app = await manager.readFileBytes(sandboxId, APP);
      const result = await patch(
        "*** Add File: src/Hello.tsx",
        "+hi",
        `*** Update File: ${APP}`,
        "@@",
        "-  return null;",
        "+  return 1;",
        `*** Update File: ${LATIN1}`,
        "@@",
        "-old-marker",
        "+new-marker",
        "*** Delete File: src/old.ts",
      );

      expect(result.ok).toBe(false);
      expect(await manager.readFileBytes(sandboxId, LATIN1)).toEqual({ ok: true, value: latin1 });
      expect(await manager.readFileBytes(sandboxId, APP)).toEqual(app);
      expect((await manager.readFile(sandboxId, `${PROJECT_ROOT}/src/Hello.tsx`)).ok).toBe(false);
      expect(manager.commands(sandboxId)).toEqual([]);
      expect(events.filter((event) => event.type === "file.changed")).toEqual([]);
    });

    it("may still be deleted, since deleting rewrites no bytes", async () => {
      const result = await patch(`*** Delete File: ${LATIN1}`);

      expect(result).toEqual({ ok: true, output: `Deleted ${LATIN1}` });
      expect(manager.commands(sandboxId)).toEqual([`rm -f -- '${LATIN1}'`]);
    });
  });

  it("keeps a UTF-8 BOM and every byte no hunk touched", async () => {
    await manager.writeFileBytes(
      sandboxId,
      APP,
      encode("\uFEFFconst name = 'café';\n\uFFFD keep\n"),
    );

    const result = await patch(
      `*** Update File: ${APP}`,
      "@@",
      "-const name = 'café';",
      "+const name = '你好';",
    );

    expect(result.ok).toBe(true);
    expect(await manager.readFileBytes(sandboxId, APP)).toEqual({
      ok: true,
      value: encode("\uFEFFconst name = '你好';\n\uFFFD keep\n"),
    });
    expect(
      events.flatMap((event) =>
        event.type === "file.changed" ? [[event.payload.path, event.payload.changeType]] : [],
      ),
    ).toEqual([[APP, "modified"]]);
  });

  it.each([
    ["replaces the first line", ["-header", "+top"], "top\nold\n"],
    ["quotes the first line as context", [" header", "-old", "+new"], "header\nnew\n"],
    ["empties the file", ["-header", "-old"], ""],
  ])("leaves exactly one BOM when a hunk %s", async (_, body, rest) => {
    await manager.writeFileBytes(sandboxId, APP, encode("\uFEFFheader\nold\n"));

    const result = await patch(`*** Update File: ${APP}`, "@@", ...body);

    expect(result.ok).toBe(true);
    expect(await manager.readFileBytes(sandboxId, APP)).toEqual({
      ok: true,
      value: encode(`\uFEFF${rest}`),
    });
  });

  it("keeps a U+FEFF the file holds after its BOM when the line before it goes", async () => {
    await manager.writeFileBytes(sandboxId, APP, encode("\uFEFFfirst\n\uFEFFkeep\n"));

    const result = await patch(`*** Update File: ${APP}`, "@@", "-first");

    expect(result.ok).toBe(true);
    expect(await manager.readFileBytes(sandboxId, APP)).toEqual({
      ok: true,
      value: encode("\uFEFF\uFEFFkeep\n"),
    });
  });

  it("keeps a U+FEFF a hunk quotes as context once the line above it goes", async () => {
    await manager.writeFileBytes(sandboxId, APP, encode("\uFEFFfirst\n\uFEFFkeep\n"));

    const result = await patch(`*** Update File: ${APP}`, "@@", "-first", " \uFEFFkeep");

    expect(result.ok).toBe(true);
    expect(await manager.readFileBytes(sandboxId, APP)).toEqual({
      ok: true,
      value: encode("\uFEFF\uFEFFkeep\n"),
    });
  });

  it("keeps a U+FEFF a file without a BOM holds when the line before it goes", async () => {
    await manager.writeFileBytes(sandboxId, APP, encode("first\n\uFEFFkeep\n"));

    const result = await patch(`*** Update File: ${APP}`, "@@", "-first");

    expect(result.ok).toBe(true);
    expect(await manager.readFileBytes(sandboxId, APP)).toEqual({
      ok: true,
      value: encode("\uFEFFkeep\n"),
    });
  });

  it("adds a BOM a hunk writes into a file that had none", async () => {
    await manager.writeFileBytes(sandboxId, APP, encode("header\nold\n"));

    const result = await patch(`*** Update File: ${APP}`, "@@", "-header", "+\uFEFFheader");

    expect(result.ok).toBe(true);
    expect(await manager.readFileBytes(sandboxId, APP)).toEqual({
      ok: true,
      value: encode("\uFEFFheader\nold\n"),
    });
  });

  // Each row: the file on disk, the hunk's lines, and the bytes the file must hold afterwards.
  // A hunk matched by the whitespace fallback still changes only what it meant to change.
  it.each([
    [
      "keeps a context line's indentation and CRLF when it matched only once trimmed",
      "  keep\r\nold\r\n",
      [" keep", "-old", "+new"],
      "  keep\r\nnew\r\n",
    ],
    [
      "keeps a context line's trailing whitespace",
      "keep  \nold\n",
      [" keep", "-old", "+new"],
      "keep  \nnew\n",
    ],
    [
      "keeps a context line's tabs when the hunk typed spaces",
      "\tkeep\n\told\n",
      ["  keep", "-  old", "+  new"],
      "\tkeep\n  new\n",
    ],
    [
      "gives a replaced line in a CRLF file a CRLF",
      "one\r\ntwo\r\n",
      ["-one", "+uno"],
      "uno\r\ntwo\r\n",
    ],
    [
      "gives lines added at the end of a CRLF file a CRLF",
      "a\r\nb\r\n",
      [" b", "+c", "+d"],
      "a\r\nb\r\nc\r\nd\r\n",
    ],
    [
      "places an end-of-file hunk in a CRLF file with CRLFs",
      "a\r\nb\r\na\r\nb\r\n",
      [" a", "-b", "+c", "*** End of File"],
      "a\r\nb\r\na\r\nc\r\n",
    ],
    [
      "ends lines added after the last line of a CRLF file without a final newline in CRLF, and keeps it without one",
      "a\r\nb",
      [" b", "+c"],
      "a\r\nb\r\nc",
    ],
    [
      "gives a replaced CRLF line in a mixed file a CRLF",
      "a\r\nb\nc\r\n",
      ["-c", "+C"],
      "a\r\nb\nC\r\n",
    ],
    [
      "gives a replaced LF line in a mixed file an LF",
      "a\r\nb\nc\r\n",
      ["-b", "+B"],
      "a\r\nB\nc\r\n",
    ],
    [
      "gives a replaced LF line its own ending when the hunk quotes a CRLF line as context",
      "a\r\nb\nc\r\n",
      [" a", "-b", "+B"],
      "a\r\nB\nc\r\n",
    ],
    [
      "gives a replaced CRLF line its own ending when the hunk quotes an LF line as context",
      "a\nb\r\nc\n",
      [" a", "-b", "+B"],
      "a\nB\r\nc\n",
    ],
    [
      "completes a lone \\r that ends the file, rather than doubling it, when a line follows it",
      "x\r\ny\r",
      [" y", "+z"],
      "x\r\ny\r\nz",
    ],
    [
      "completes a lone \\r that ends the file when a line is appended with no context",
      "a\r\nb\r",
      ["+x"],
      "a\r\nb\r\nx",
    ],
    [
      "gives lines added among mixed endings the file's commoner one",
      "a\r\nb\nc\r\n",
      [" a", " b", "+x"],
      "a\r\nb\nx\r\nc\r\n",
    ],
    [
      "does not double a BOM a hunk quotes as context",
      "﻿header\nold\n",
      [" ﻿header", "-old", "+new"],
      "﻿header\nnew\n",
    ],
    [
      "does not double a BOM a hunk types on a new first line",
      "﻿header\nold\n",
      ["-header", "+﻿top"],
      "﻿top\nold\n",
    ],
  ])("%s", async (_, before, body, after) => {
    await manager.writeFileBytes(sandboxId, APP, encode(before));

    const result = await patch(`*** Update File: ${APP}`, "@@", ...body);

    expect(result.ok).toBe(true);
    expect(await manager.readFileBytes(sandboxId, APP)).toEqual({
      ok: true,
      value: encode(after),
    });
  });

  it("gives a line inserted with no context into a CRLF file a CRLF", async () => {
    await manager.writeFileBytes(sandboxId, APP, encode("a\r\n"));

    const result = await patch(`*** Update File: ${APP}`, "+b");

    expect(result.ok).toBe(true);
    expect(await manager.readFileBytes(sandboxId, APP)).toEqual({
      ok: true,
      value: encode("a\r\nb\r\n"),
    });
  });

  it("changes nothing at all when any one section cannot be applied", async () => {
    const result = await patch(
      "*** Add File: src/Hello.tsx",
      "+hi",
      `*** Update File: ${APP}`,
      "-  return undefined;",
      "+  return 1;",
    );

    expect(result.ok).toBe(false);
    expect(result.output).toMatch(/Nothing was changed/);
    expect((await manager.readFile(sandboxId, `${PROJECT_ROOT}/src/Hello.tsx`)).ok).toBe(false);
    expect(events.filter((event) => event.type === "file.changed")).toEqual([]);
  });

  it.each([
    ["*** Add File: src/Main.tsx", "+new", `*** Update File: ${APP}`, "*** Move to: src/Main.tsx"],
    [`*** Update File: ${APP}`, "*** Move to: src/Main.tsx", "*** Add File: src/Main.tsx", "+new"],
    [
      `*** Update File: ${APP}`,
      "*** Move to: src/Main.tsx",
      "*** Update File: src/old.ts",
      "*** Move to: src/Main.tsx",
    ],
  ])("refuses colliding move destinations before writing", async (...lines) => {
    const before = await manager.readFile(sandboxId, APP);
    const result = await patch(...lines);

    expect(result.ok).toBe(false);
    expect(result.output).toMatch(/more than one section/);
    expect(await manager.readFile(sandboxId, APP)).toEqual(before);
    expect((await manager.readFile(sandboxId, `${PROJECT_ROOT}/src/Main.tsx`)).ok).toBe(false);
    expect(events.filter((event) => event.type === "file.changed")).toEqual([]);
  });

  it("reports a failed deletion without forgetting or reporting the file as deleted", async () => {
    ledger.remember(APP);
    const exec = manager.exec.bind(manager);
    manager.exec = (id, command, onOutput, options) =>
      command.startsWith("rm -f")
        ? Promise.resolve({
            ok: true,
            value: { exitCode: 1, stdout: "", stderr: "Permission denied" },
          })
        : exec(id, command, onOutput, options);

    const result = await patch(`*** Delete File: ${APP}`);

    expect(result.ok).toBe(false);
    expect(result.output).toContain("Permission denied");
    expect(ledger.knows(APP)).toBe(true);
    expect((await manager.readFile(sandboxId, APP)).ok).toBe(true);
    expect(events.filter((event) => event.type === "file.changed")).toEqual([]);
  });

  it.each([
    ["adding a file that exists", ["*** Add File: src/old.ts", "+x"], /already exists/],
    [
      "updating a file that does not",
      ["*** Update File: src/nope.ts", "-a", "+b"],
      /does not exist/,
    ],
    ["deleting a file that does not", ["*** Delete File: src/nope.ts"], /does not exist/],
    [
      "moving onto a file that exists",
      [`*** Update File: ${APP}`, "*** Move to: src/old.ts", "-  return null;", "+  return 1;"],
      /already exists/,
    ],
    [
      "two sections for one file",
      ["*** Delete File: src/old.ts", "*** Delete File: src/old.ts"],
      /more than one section/,
    ],
  ])("refuses %s", async (_name, lines, message) => {
    const result = await patch(...lines);
    expect(result.ok).toBe(false);
    expect(result.output).toMatch(message);
    expect(manager.commands(sandboxId)).toEqual([]);
  });
});
