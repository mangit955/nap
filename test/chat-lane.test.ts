/**
 * The conversation's lane is written once, in `apps/web/src/chat/chat-lane.ts`.
 *
 * The thread details card keeps only that lane clear of itself. While the lane was copied by hand
 * into each row, the loading placeholder lost it and ran full width under the card. A row that
 * spells the lane out again can drift the same way, so a 46rem column with the lane's gutter is
 * refused anywhere but the constant. The composer's own column (`px-4`) is a different lane.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { expect, it } from "vitest";

const webSource = join(import.meta.dirname, "..", "apps/web/src");

function sources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

it("spells the conversation's lane only in chat-lane.ts", () => {
  const copies = sources(webSource)
    .filter((path) => !path.endsWith("chat/chat-lane.ts"))
    .flatMap((path) =>
      [...readFileSync(path, "utf8").matchAll(/["'`][^"'`]*max-w-\[46rem\][^"'`]*["'`]/g)]
        .map((match) => match[0])
        .filter((classes) => /\bpx-5\b/.test(classes))
        .map((classes) => `${relative(webSource, path)}: ${classes}`),
    );
  expect(copies).toEqual([]);
});
