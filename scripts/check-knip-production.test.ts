import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkKnipProduction } from "./check-knip-production";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "knip-production-"));
  roots.push(root);
  const base = {
    "package.json": JSON.stringify({ name: "fixture", private: true, type: "module" }),
    "knip.json": JSON.stringify({
      entry: ["src/main.ts!", "test/**/*.test.ts"],
      project: ["src/**/*.ts!", "test/**/*.ts"],
    }),
    "src/main.ts": 'import { used } from "./used";\nconsole.log(used);\n',
    "src/used.ts": "export const used = 1;\n",
  };
  for (const [path, content] of Object.entries({ ...base, ...files })) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

const testOnly = {
  "src/only-tests.ts": "export const onlyTests = 2;\n",
  "test/only-tests.test.ts":
    'import { onlyTests } from "../src/only-tests";\nconsole.log(onlyTests);\n',
};

test("a src file only a test imports fails the check", () => {
  expect(checkKnipProduction(fixture(testOnly))).toEqual({
    unused: ["src/only-tests.ts"],
    stale: [],
  });
});

test("a listed file passes and a listed file production uses is stale", () => {
  const list = {
    "knip.production.json": JSON.stringify({
      "src/only-tests.ts": "PAS-1",
      "src/used.ts": "PAS-2",
    }),
  };
  expect(checkKnipProduction(fixture({ ...testOnly, ...list }))).toEqual({
    unused: [],
    stale: ["src/used.ts"],
  });
});

test("files production imports pass", () => {
  expect(checkKnipProduction(fixture({}))).toEqual({ unused: [], stale: [] });
});
