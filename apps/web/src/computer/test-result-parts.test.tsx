import { expect, it } from "vitest";
import { clock } from "./test-result-parts.tsx";

it("shows minutes and seconds as a player does, flooring partial seconds", () => {
  expect(clock(0)).toBe("0:00");
  expect(clock(1.9)).toBe("0:01");
  expect(clock(48)).toBe("0:48");
  expect(clock(725)).toBe("12:05");
});
