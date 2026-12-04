import { expect, test } from "bun:test";
import { isRegression } from "../scripts/bench-closeout";

test("a regression must exceed both 20 percent and 60 seconds", () => {
  expect(isRegression(100_000, 160_000)).toBe(false);
  expect(isRegression(100_000, 160_001)).toBe(true);
  expect(isRegression(400_000, 470_000)).toBe(false);
  expect(isRegression(400_000, 480_000)).toBe(false);
  expect(isRegression(400_000, 480_001)).toBe(true);
  expect(isRegression(400_000, 300_000)).toBe(false);
});
