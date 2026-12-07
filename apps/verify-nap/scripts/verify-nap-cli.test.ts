import { describe, expect, it } from "vitest";
import {
  chooseRun,
  evidenceName,
  parseCommand,
  RunFileSchema,
  readiness,
  ViewportSchema,
} from "./verify-nap-cli.ts";

describe("parseCommand", () => {
  it("reads a role and an accessible name for click", () => {
    expect(parseCommand(["click", "--role", "button", "--name", "Sign in"])).toEqual({
      ok: true,
      value: {
        kind: "click",
        target: { role: "button", name: "Sign in", exact: true },
        right: false,
      },
    });
  });

  it("reads a right click, which opens a session's context menu", () => {
    const parsed = parseCommand([
      "click",
      "--role",
      "link",
      "--name",
      "Seeded",
      "--loose",
      "--right",
    ]);
    expect(parsed.ok && parsed.value).toMatchObject({ kind: "click", right: true });
  });

  it("reads hover like click, for controls a row only shows under the pointer", () => {
    expect(parseCommand(["hover", "--role", "link", "--name", "Recipe Box", "--loose"])).toEqual({
      ok: true,
      value: { kind: "hover", target: { role: "link", name: "Recipe Box", exact: false } },
    });
  });

  it("accepts --flag=value and a loose name match", () => {
    expect(parseCommand(["click", "--role=link", "--name=Seeded", "--loose"])).toEqual({
      ok: true,
      value: {
        kind: "click",
        target: { role: "link", name: "Seeded", exact: false },
        right: false,
      },
    });
  });

  it("reads fill with its value, and refuses it without one", () => {
    expect(
      parseCommand(["fill", "--role", "textbox", "--name", "Email", "--value", "a@b.c"]),
    ).toEqual({
      ok: true,
      value: {
        kind: "fill",
        target: { role: "textbox", name: "Email", exact: true },
        value: "a@b.c",
      },
    });
    expect(parseCommand(["fill", "--role", "textbox", "--name", "Email"]).ok).toBe(false);
  });

  it("refuses a role nobody can query", () => {
    const parsed = parseCommand(["click", "--role", "buton", "--name", "Go"]);
    expect(parsed.ok).toBe(false);
    expect(!parsed.ok && parsed.error).toContain("buton");
  });

  it("reads wait by role or by text, with a state and a timeout", () => {
    expect(parseCommand(["wait", "--text", "Done.", "--timeout", "5000"])).toEqual({
      ok: true,
      value: { kind: "wait", target: { text: "Done." }, state: "visible", timeoutMs: 5000 },
    });
    expect(
      parseCommand(["wait", "--role", "button", "--name", "Stop", "--state", "hidden"]),
    ).toEqual({
      ok: true,
      value: {
        kind: "wait",
        target: { role: "button", name: "Stop", exact: true },
        state: "hidden",
        timeoutMs: 30_000,
      },
    });
    expect(parseCommand(["wait"]).ok).toBe(false);
  });

  it("requires a label for evidence, so a file says what it shows", () => {
    expect(parseCommand(["shot"]).ok).toBe(false);
    expect(parseCommand(["shot", "--label", "chat after steer", "--full"])).toEqual({
      ok: true,
      value: { kind: "shot", label: "chat after steer", fullPage: true },
    });
  });

  it("reads resize with a width and a height, for a phone or a tablet", () => {
    expect(parseCommand(["resize", "--width", "390", "--height", "844"])).toEqual({
      ok: true,
      value: { kind: "resize", width: 390, height: 844 },
    });
    expect(parseCommand(["resize", "--width", "390"]).ok).toBe(false);
    expect(parseCommand(["resize", "--width", "0", "--height", "844"]).ok).toBe(false);
    expect(parseCommand(["resize", "--width", "39.5", "--height", "844"]).ok).toBe(false);
    expect(parseCommand(["resize", "--width", "10000001", "--height", "844"]).ok).toBe(false);
  });

  it("reads goto with a path, and refuses an absolute URL elsewhere", () => {
    expect(parseCommand(["goto", "/dashboard"])).toEqual({
      ok: true,
      value: { kind: "goto", path: "/dashboard" },
    });
    expect(parseCommand(["goto", "https://example.com"]).ok).toBe(false);
  });

  it("scopes a target or a snapshot to an iframe by its title", () => {
    expect(
      parseCommand(["click", "--role", "button", "--name", "Add note", "--frame", "App preview"]),
    ).toEqual({
      ok: true,
      value: {
        kind: "click",
        target: { role: "button", name: "Add note", exact: true, frame: "App preview" },
        right: false,
      },
    });
    expect(parseCommand(["snapshot", "--label", "preview", "--frame", "App preview"])).toEqual({
      ok: true,
      value: { kind: "snapshot", label: "preview", frame: "App preview" },
    });
  });

  it("takes a value that starts with -- as the value, not as a flag", () => {
    expect(
      parseCommand(["fill", "--role", "textbox", "--name", "Message", "--value", "--foo"]),
    ).toEqual({
      ok: true,
      value: {
        kind: "fill",
        target: { role: "textbox", name: "Message", exact: true },
        value: "--foo",
      },
    });
  });

  it("refuses an unknown flag and a flag missing its value", () => {
    const typo = parseCommand(["click", "--role", "button", "--name", "Go", "--lose"]);
    expect(!typo.ok && typo.error).toContain("--lose");
    expect(parseCommand(["click", "--role", "button", "--name"]).ok).toBe(false);
  });

  it("names the command it does not know", () => {
    const parsed = parseCommand(["tap"]);
    expect(!parsed.ok && parsed.error).toContain("tap");
  });
});

describe("evidenceName", () => {
  it("numbers files in capture order and makes the label a safe filename", () => {
    expect(evidenceName(["01-sign-in.png", "01-sign-in.aria.yml"], "Chat / after steer!")).toBe(
      "02-chat-after-steer",
    );
    expect(evidenceName([], "dashboard")).toBe("01-dashboard");
  });

  it("keeps counting past 99, and names a label with no letters", () => {
    expect(evidenceName(["99-a.png", "100-b.png"], "c")).toBe("101-c");
    expect(evidenceName([], "!!!")).toBe("01-capture");
  });
});

describe("chooseRun", () => {
  it("takes the one live run", () => {
    expect(chooseRun([{ directory: "a", state: "live" }], "click")).toEqual({
      ok: true,
      value: "a",
    });
  });

  it("refuses to choose between two live runs, and lists them", () => {
    const chosen = chooseRun(
      [
        { directory: "a", state: "live" },
        { directory: "b", state: "live" },
      ],
      "stop",
    );
    expect(chosen.ok).toBe(false);
    expect(!chosen.ok && chosen.error).toContain("b");
  });

  it("says a fixture is still starting, rather than that none is running", () => {
    const chosen = chooseRun([{ directory: "a", state: "starting" }], "click");
    expect(!chosen.ok && chosen.error).toContain("verify-nap ready");
  });

  it("lets only stop reach a run that died without cleaning up", () => {
    const found = [{ directory: "dead", state: "stale" as const }];
    expect(chooseRun(found, "stop")).toEqual({ ok: true, value: "dead" });
    const click = chooseRun(found, "click");
    expect(!click.ok && click.error).toContain("stop");
  });
});

describe("parseCommand: ready and diff", () => {
  it("reads ready with a default timeout, and a timeout given in milliseconds", () => {
    expect(parseCommand(["ready"])).toEqual({
      ok: true,
      value: { kind: "ready", timeoutMs: 300_000 },
    });
    expect(parseCommand(["ready", "--timeout", "5000"])).toEqual({
      ok: true,
      value: { kind: "ready", timeoutMs: 5000 },
    });
    expect(parseCommand(["ready", "--timeout", "soon"]).ok).toBe(false);
  });

  it("reads diff with two images, a tolerance and an output path", () => {
    expect(parseCommand(["diff", "a.png", "b.png"])).toEqual({
      ok: true,
      value: { kind: "diff", before: "a.png", after: "b.png", tolerance: 0, out: undefined },
    });
    expect(parseCommand(["diff", "a.png", "b.png", "--tolerance", "8", "--out", "d.png"])).toEqual({
      ok: true,
      value: { kind: "diff", before: "a.png", after: "b.png", tolerance: 8, out: "d.png" },
    });
    expect(parseCommand(["diff", "a.png"]).ok).toBe(false);
    expect(parseCommand(["diff", "a.png", "b.png", "--tolerance", "300"]).ok).toBe(false);
    expect(parseCommand(["diff", "a.png", "b.png", "--tolerance="]).ok).toBe(false);
    expect(parseCommand(["diff", "a.png", "b.png", "--tolerance", "1.5"]).ok).toBe(false);
  });
});

describe("readiness", () => {
  it("is ready once exactly one run is live", () => {
    expect(readiness([{ directory: "a", state: "live" }], false)).toEqual({
      state: "ready",
      directory: "a",
    });
  });

  it("keeps waiting while a fixture is still starting", () => {
    expect(readiness([{ directory: "a", state: "starting" }], false)).toEqual({ state: "waiting" });
  });

  it("waits for a second fixture starting beside a live one, not reporting the old one", () => {
    const found = [
      { directory: "old", state: "live" as const },
      { directory: "new", state: "starting" as const },
    ];
    expect(readiness(found, false)).toEqual({ state: "waiting" });
  });

  it("waits through the grace period, when verify-nap:up has not written its run directory yet", () => {
    expect(readiness([], true)).toEqual({ state: "waiting" });
  });

  it("fails once the grace period is over and nothing is starting", () => {
    const none = readiness([], false);
    expect(none.state).toBe("failed");
    expect(none.state === "failed" && none.error).toContain("verify-nap:up");
    expect(readiness([{ directory: "dead", state: "stale" }], false).state).toBe("failed");
  });
});

describe("ViewportSchema", () => {
  it("takes what resize saves and refuses anything else", () => {
    expect(ViewportSchema.safeParse({ width: 390, height: 844 }).success).toBe(true);
    expect(ViewportSchema.safeParse({ width: "390", height: 844 }).success).toBe(false);
    expect(ViewportSchema.safeParse({ width: 390 }).success).toBe(false);
    // A size resize refuses is never replayed from an older saved file either.
    expect(ViewportSchema.safeParse({ width: 10000001, height: 844 }).success).toBe(false);
  });
});

describe("RunFileSchema", () => {
  it("rejects a run file missing what the driver needs", () => {
    expect(RunFileSchema.safeParse({ pid: 1 }).success).toBe(false);
  });
});
