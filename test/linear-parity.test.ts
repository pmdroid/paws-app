import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { LINEAR_PARITY, type LinearParityLine } from "../src/linear";

const ROOT = join(import.meta.dir, "..");

const DOCTOR_ROWS = [
  "linear-client",
  "linear",
  "linear-workspace",
  "linear-team",
  "linear-webhook",
  "linear-webhook-delivery",
];

test("every parity line has a unique id", () => {
  const ids = LINEAR_PARITY.map((line) => line.id);
  expect(new Set(ids).size).toBe(ids.length);
  expect(ids.every((id) => id.length > 0)).toBe(true);
});

test("every test a line names exists", () => {
  const missing = LINEAR_PARITY.flatMap((line) =>
    line.checkedBy
      .filter((path) => !existsSync(join(ROOT, path)))
      .map((path) => `${line.id}: ${path}`),
  );
  expect(missing).toEqual([]);
});

test("each Doctor row has a line", () => {
  const ids = new Set(LINEAR_PARITY.map((line) => line.id));
  expect(DOCTOR_ROWS.filter((row) => !ids.has(`doctor-${row}`))).toEqual([]);
});

const unchecked = (lines: readonly LinearParityLine[]) =>
  lines.filter((line) => line.checkedBy.length === 0).map((line) => line.id);

test("every line names a test", () => {
  expect(unchecked(LINEAR_PARITY)).toEqual([]);
  expect(unchecked([{ id: "b", feature: "B", home: "plugin", checkedBy: [] }])).toEqual(["b"]);
});
