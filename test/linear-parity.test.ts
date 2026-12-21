import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { LINEAR_PARITY, openParityLines, type LinearParityLine } from "../src/linear";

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

test("open lines are exactly the lines no test proves", () => {
  expect(openParityLines()).toEqual(LINEAR_PARITY.filter((line) => line.checkedBy.length === 0));
  const lines: LinearParityLine[] = [
    { id: "a", feature: "A", home: "core", checkedBy: ["test/a.test.ts"] },
    { id: "b", feature: "B", home: "plugin", checkedBy: [] },
  ];
  expect(openParityLines(lines).map((line) => line.id)).toEqual(["b"]);
});

test("an open line says what is missing", () => {
  expect(openParityLines().filter((line) => !line.note)).toEqual([]);
});
