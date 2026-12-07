import { describe, expect, it } from "vitest";
import { diffImages, type Rgba } from "./image-diff.ts";

/** A `width`×`height` image of one colour, with the pixels `paint` names set to another. */
function image(width: number, height: number, paint: Array<[number, number]> = []): Rgba {
  const data = new Uint8Array(width * height * 4).fill(200);
  for (const [x, y] of paint) data.set([10, 20, 30, 255], (y * width + x) * 4);
  return { width, height, data };
}

describe("diffImages", () => {
  it("finds no change between identical images", () => {
    const result = diffImages(image(4, 3), image(4, 3), 0);
    expect(result.ok && result.value).toMatchObject({ changed: 0, total: 12, box: null });
  });

  it("counts changed pixels and bounds them in one box", () => {
    const result = diffImages(
      image(5, 5),
      image(5, 5, [
        [1, 1],
        [3, 2],
      ]),
      0,
    );
    expect(result.ok && result.value).toMatchObject({
      changed: 2,
      total: 25,
      box: { x: 1, y: 1, width: 3, height: 2 },
    });
  });

  it("paints changed pixels red in the diff image and leaves the rest grey", () => {
    const result = diffImages(image(2, 1), image(2, 1, [[1, 0]]), 0);
    if (!result.ok) throw new Error(result.error);
    const [r0, g0, b0] = result.value.diff.slice(0, 3);
    expect(r0).toBe(g0);
    expect(g0).toBe(b0);
    expect([...result.value.diff.slice(4, 8)]).toEqual([255, 0, 0, 255]);
  });

  it("ignores a difference within the tolerance", () => {
    const after = image(1, 1);
    after.data[0] = 205;
    expect(diffImages(image(1, 1), after, 5).ok && diffImages(image(1, 1), after, 5)).toMatchObject(
      { value: { changed: 0 } },
    );
    expect(diffImages(image(1, 1), after, 4)).toMatchObject({ value: { changed: 1 } });
  });

  it("refuses images of different sizes and names both", () => {
    const result = diffImages(image(4, 3), image(3, 4), 0);
    expect(!result.ok && result.error).toContain("4×3");
    expect(!result.ok && result.error).toContain("3×4"); // Each side on its own, so neither check can hide behind the other.
    expect(diffImages(image(4, 3), image(3, 3), 0).ok).toBe(false);
    expect(diffImages(image(4, 3), image(4, 2), 0).ok).toBe(false);
  });
});
