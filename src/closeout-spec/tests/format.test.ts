import { expect, test } from "bun:test";
import { fittedTests, storedFailedTests, storedTestSelection } from "./index";

test("fitted tests keep the failures and reasons that fit the byte budget", () => {
  const failures = Array.from({ length: 70 }, (_, index) => ({
    file: `t${index}.test.ts`,
    message: "x".repeat(5_000),
    kind: "failed" as const,
  }));
  const selection = storedTestSelection({ mode: "full", reasons: ["a changed"] }, "", "");
  const fitted = fittedTests(storedFailedTests(failures), selection, 100_000);
  expect(Buffer.byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(100_000);
  expect(fitted.failedTests.total).toBe(70);
  expect(fitted.failedTests.shown.length).toBe(24);
  expect(fitted.failedTests.shown[0]?.message.length).toBe(4_000);
  expect(fitted.testSelection).toEqual({
    mode: "full",
    reasons: ["a changed"],
    files: 0,
    base: "",
    head: "",
  });
});

test("a stored selection names direct and graph runs, their file count and at most 10 reasons", () => {
  const reasons = Array.from({ length: 12 }, (_, index) => `r${index}`);
  const targets = ["a.test.ts", "b.test.ts"];
  const graph = storedTestSelection({ mode: "selected", targets, reasons }, "b", "h");
  expect(graph).toEqual({
    mode: "graph",
    reasons: reasons.slice(0, 10),
    files: 2,
    base: "b",
    head: "h",
  });
  const direct = { mode: "selected" as const, targets, reasons, direct: true as const };
  expect(storedTestSelection(direct, "b", "h").mode).toBe("direct");
});
