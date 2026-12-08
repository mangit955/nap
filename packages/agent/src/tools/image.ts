/**
 * Looking at an image file on the machine: the file's own bytes, sent to the model as an image.
 *
 * Offered only on a task machine and only to a model that takes images (`toolset.ts`): there a
 * task can hinge on what a picture shows, a frame of a video or a rendered chart, and reading
 * text out of it with OCR alone is slow and often wrong. The file is sent as it was saved, in one
 * of the four formats the Messages API accepts, so nothing here decodes or re-encodes an image;
 * a command on the machine converts or shrinks one that does not fit.
 */

import { isAbsolute } from "node:path";
import type { ObservationImageType } from "@nap/shared/ports/llm-provider";
import { shellQuote } from "@nap/shared/shell";
import { failed, type ToolContext, type ToolOutcome } from "./context.ts";
import type { ToolArgs } from "./definitions.ts";

/**
 * The largest file sent. The Messages API refuses an image over 5 MB once encoded, and base64
 * makes 3.75 MB of bytes into five; a little under that leaves room for the encoding's padding.
 */
export const MAX_IMAGE_BYTES = 3_500_000;

export async function viewImage(
  args: ToolArgs<"view_image">,
  ctx: ToolContext,
): Promise<ToolOutcome> {
  // Absolute only: the size is measured by a command in the machine's working directory and the
  // bytes read by the sandbox, and a relative path could name a different file to each.
  if (!isAbsolute(args.path))
    return { ok: false, output: `${args.path} is not an absolute path. Name the file in full.` };
  // The size first, so a video named by mistake is never read whole into this process.
  const size = await ctx.sandbox.exec(ctx.sandboxId, `wc -c < ${shellQuote(args.path)}`);
  if (!size.ok) return failed(size.error);
  if (size.value.exitCode !== 0)
    return { ok: false, output: `Could not read ${args.path}: ${size.value.stderr.trim()}` };
  const bytes = Number.parseInt(size.value.stdout.trim(), 10);
  if (!Number.isFinite(bytes)) return { ok: false, output: `Could not read ${args.path}.` };
  if (bytes > MAX_IMAGE_BYTES) return tooLarge(args.path, bytes);

  const read = await ctx.sandbox.readFileBytes(ctx.sandboxId, args.path);
  if (!read.ok) return failed(read.error);
  // Again on what was read: a file still being written can have grown since it was measured.
  if (read.value.length > MAX_IMAGE_BYTES) return tooLarge(args.path, read.value.length);
  const mediaType = imageType(read.value);
  if (mediaType === null)
    return {
      ok: false,
      output: `${args.path} is not a PNG, JPEG, GIF or WebP image. Convert it to one with a command, then look at the result.`,
    };
  const output = `${args.path}: ${mediaType}, ${read.value.length} bytes.`;
  return {
    ok: true,
    output,
    content: [
      { type: "text", text: output },
      {
        type: "image",
        mediaType,
        data: Buffer.from(read.value.buffer, read.value.byteOffset, read.value.byteLength).toString(
          "base64",
        ),
      },
    ],
  };
}

function tooLarge(path: string, bytes: number): ToolOutcome {
  return {
    ok: false,
    output: `${path} is ${bytes} bytes, over the ${MAX_IMAGE_BYTES} an image may be. Shrink or crop it with a command, then look at the result.`,
  };
}

/** The format the file's first bytes say it is, never its name, which can be anything. */
export function imageType(bytes: Uint8Array): ObservationImageType | null {
  const starts = (offset: number, ...expected: number[]) =>
    expected.every((byte, index) => bytes[offset + index] === byte);
  if (starts(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (starts(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0, 0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (starts(0, 0x52, 0x49, 0x46, 0x46) && starts(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
  return null;
}
