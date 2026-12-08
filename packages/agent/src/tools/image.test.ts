import { InMemorySandboxManager } from "@nap/sandbox/testing/in-memory-sandbox-manager";
import { describe, expect, it } from "vitest";
import { executeTool } from "./execute.ts";
import { imageType, MAX_IMAGE_BYTES } from "./image.ts";

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);

/** `sizes` is what `wc -c` says, which a test can set apart from the files the sandbox holds. */
async function view(
  path: string,
  files: Record<string, Uint8Array>,
  sizes: Record<string, number> = Object.fromEntries(
    Object.entries(files).map(([file, bytes]) => [file, bytes.length]),
  ),
) {
  const sandbox = new InMemorySandboxManager({
    defaultExec: (command) => {
      const named = Object.keys(sizes).find((file) => command.includes(file));
      return named === undefined
        ? { exitCode: 1, stdout: "", stderr: `${path}: No such file or directory` }
        : { exitCode: 0, stdout: `${sizes[named]}\n` };
    },
  });
  const created = await sandbox.create("p");
  if (!created.ok) throw new Error(created.error.message);
  for (const [file, bytes] of Object.entries(files))
    await sandbox.writeFileBytes(created.value.id, file, bytes);
  return executeTool(
    { id: "v1", name: "view_image", input: { path } },
    { sessionId: "s", turnId: "t", sandboxId: created.value.id, sandbox, emit: () => {} },
  );
}

describe("view_image", () => {
  it("sends the file's own bytes to the model as an image, in the format they say", async () => {
    const outcome = await view("/app/frame.png", { "/app/frame.png": PNG });
    expect(outcome.ok).toBe(true);
    expect(outcome.content).toEqual([
      { type: "text", text: outcome.output },
      { type: "image", mediaType: "image/png", data: Buffer.from(PNG).toString("base64") },
    ]);
  });

  it("refuses a file too large to send, before reading it", async () => {
    // Not in the sandbox at all, so a read would have answered "not found" instead.
    const outcome = await view("/app/big.png", {}, { "/app/big.png": MAX_IMAGE_BYTES + 1 });
    expect(outcome.ok).toBe(false);
    expect(outcome.content).toBeUndefined();
    expect(outcome.output).toMatch(/Shrink or crop it/);
  });

  it("refuses a file that is not an image whatever it is called", async () => {
    const outcome = await view("/app/video.png", {
      "/app/video.png": Uint8Array.from([0, 0, 0, 24, 0x66, 0x74]),
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.content).toBeUndefined();
    expect(outcome.output).toMatch(/not a PNG, JPEG, GIF or WebP/);
  });

  it("refuses a relative path, which the size and the read could resolve differently", async () => {
    const outcome = await view("frame.png", { "frame.png": PNG });
    expect(outcome.ok).toBe(false);
    expect(outcome.output).toMatch(/not an absolute path/);
  });

  it("refuses a file that grew past the limit after it was measured", async () => {
    const big = new Uint8Array(MAX_IMAGE_BYTES + 1);
    big.set(PNG);
    const outcome = await view(
      "/app/growing.png",
      { "/app/growing.png": big },
      {
        "/app/growing.png": 10,
      },
    );
    expect(outcome.ok).toBe(false);
    expect(outcome.content).toBeUndefined();
    expect(outcome.output).toMatch(/Shrink or crop it/);
  });

  it("says a missing file is missing", async () => {
    const outcome = await view("/app/none.png", {});
    expect(outcome.ok).toBe(false);
    expect(outcome.output).toMatch(/No such file/);
  });
});

describe("imageType", () => {
  it.each([
    [[0xff, 0xd8, 0xff, 0xe0], "image/jpeg"],
    [[0x47, 0x49, 0x46, 0x38, 0x39, 0x61], "image/gif"],
    [[0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x45, 0x42, 0x50], "image/webp"],
    [[0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x41, 0x56, 0x45], null],
    [[], null],
  ] as const)("reads %j as %s", (bytes, type) => {
    expect(imageType(Uint8Array.from(bytes))).toBe(type);
  });
});
