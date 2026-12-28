import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import { createRunnerResultDirectory } from "../src/runner-execution";

const executionId = "01K00000000000000000000000";
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("the worker makes its own private result directory, and a link in its place is refused", () => {
  const root = mkdtempSync(join(tmpdir(), "paws-results-"));
  roots.push(root);
  const results = { root: join(root, "results"), runnerUid: process.getuid!() };
  mkdirSync(results.root, { mode: 0o700 });
  const made = createRunnerResultDirectory(results, executionId);
  expect(statSync(made).mode & 0o7777).toBe(0o700);
  expect(createRunnerResultDirectory(results, executionId)).toBe(made);
  const other = "01K00000000000000000000001";
  symlinkSync(join(root, "elsewhere"), join(results.root, other));
  expect(() => createRunnerResultDirectory(results, other)).toThrow();
  chmodSync(results.root, 0o750);
  expect(() => createRunnerResultDirectory(results, executionId)).toThrow(/results root/);
});
