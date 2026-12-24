import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { AREAS, areaProblems } from "./areas";

const area = (...args: string[]) => {
  const run = Bun.spawnSync(["bun", join(import.meta.dir, "../scripts/test-area.ts"), ...args]);
  return { code: run.exitCode, text: run.stdout.toString() + run.stderr.toString() };
};

test("every plugin test is in an area and every pattern matches a file", () => {
  expect(areaProblems(AREAS, readdirSync(import.meta.dir))).toEqual([]);
});

test("a plugin test outside every area and a pattern with no file are named", () => {
  expect(areaProblems({ jira: ["issue-source-jira"] }, ["issue-source-new.test.ts"])).toEqual([
    "issue-source-new.test.ts belongs to no area",
    "issue-source-jira matches no test file",
  ]);
});

test("the command lists the areas and refuses an unknown one", () => {
  const names = `Test areas: ${Object.keys(AREAS).join(", ")}`;
  const listed = area();
  expect([listed.code, listed.text.trim()]).toEqual([0, names]);
  const unknown = area("nope");
  expect(unknown.code).toBe(1);
  expect(unknown.text).toContain(names);
});

test("an area fails when none of its tests run", () => {
  expect(area("jira", "--test-name-pattern=no test has this name").code).not.toBe(0);
});
