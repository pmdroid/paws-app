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
    selected: 0,
    base: "",
    head: "",
  });
});

test("a stored selection keeps 10 reasons, the head and whether the graph or direct tests chose it", () => {
  const reasons = Array.from({ length: 12 }, (_, index) => `r${index}`);
  const targets = ["a.test.ts", "b.test.ts", "c.test.ts"];
  expect(storedTestSelection({ mode: "selected", targets, reasons }, "b", "h")).toEqual({
    mode: "selected",
    reasons: reasons.slice(0, 10),
    selected: 3,
    files: 3,
    targets,
    base: "b",
    head: "h",
    selectedBy: "graph",
  });
  expect(
    storedTestSelection({ mode: "selected", targets, reasons, exact: true }, "b", "h"),
  ).toMatchObject({ selectedBy: "graph", exact: true });
  const direct = { mode: "selected" as const, targets, reasons, direct: true as const };
  const stored = storedTestSelection(direct, "b", "h");
  expect(stored).toMatchObject({ selectedBy: "direct", files: 3 });
  expect(fittedTests(storedFailedTests([]), stored, 0).testSelection).toEqual({
    mode: "selected",
    reasons: [],
    selected: 3,
    files: 3,
    base: "b",
    head: "h",
    selectedBy: "direct",
  });
});
