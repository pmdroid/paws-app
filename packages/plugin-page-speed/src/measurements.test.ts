import { expect, test } from "bun:test";
import { comparePage, parseSample, type Sample } from "./measurements";

const sample = (scripts: number, mainContentMs = 100): Sample => ({
  scripts,
  styles: 10,
  images: 20,
  requests: 3,
  files: { "/index.js": scripts },
  mainContentMs,
  scriptBlockingMs: 20,
});
const five = (scripts: number) => Array.from({ length: 5 }, () => sample(scripts));
const limits = { percent: 10, bytes: 50_000 };

test("only exceeding both script thresholds sends work back", () => {
  expect(comparePage(five(100_000), five(120_000), limits).regression).toBe(false);
  expect(comparePage(five(1_000_000), five(1_060_000), limits).regression).toBe(false);
  expect(comparePage(five(100_000), five(150_000), limits).regression).toBe(false);
  const report = comparePage(five(100_000), five(180_000), limits);
  expect(report.regression).toBe(true);
  expect(report.growth).toEqual([{ path: "/index.js", bytes: 80_000 }]);
});

test("a page without a base only reports its numbers", () => {
  const report = comparePage(null, five(900_000), limits);
  expect(report.regression).toBe(false);
  expect(report.before).toBeNull();
  expect(report.after.scripts).toBe(900_000);
});

test("median rejects an outlier and marks varying timings unreliable", () => {
  const report = comparePage(
    five(100_000),
    [sample(900_000, 1000), sample(100_000), sample(100_000), sample(100_000), sample(100_000)],
    limits,
  );
  expect(report.regression).toBe(false);
  expect(report.after.scripts).toBe(100_000);
  expect(report.after.mainContentMs).toEqual({ median: 100, status: "not reliable" });
  expect(report.after.scriptBlockingMs).toEqual({ median: 20, status: "measured" });
});

test("measurement failures cannot turn into zero-size passes", () => {
  expect(parseSample({})).toBeNull();
  expect(parseSample({ ...sample(100), scripts: -1 })).toBeNull();
  expect(parseSample({ ...sample(100), files: { "https://unknown.test/a": 10 } })).toBeNull();
  expect(parseSample(sample(0))).toEqual(sample(0));
});
