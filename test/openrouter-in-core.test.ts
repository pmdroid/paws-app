import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../src");
const FILES = new Bun.Glob("**/*.{ts,tsx,js,json,sql,css,html}");

/* Invariant: The background helpers keep their own keys, shipped migrations never change, and the
 * list of our own packages names each of them.
 */
const ALLOWED = [
  "helper-models/",
  "dashboard/src/client/helper-settings.ts",
  "db/schema-pg/slack-model.ts",
  "db/drizzle-pg/",
  "plugins/shipped.ts",
];

const isCore = (path: string) =>
  !ALLOWED.some((prefix) => path.startsWith(prefix)) &&
  !/\.test\.tsx?$|(^|\/)(node_modules|dist)\//.test(path);

test("core names no OpenRouter outside the background helpers", () => {
  const found = [...FILES.scanSync({ cwd: ROOT })]
    .filter(isCore)
    .filter((path) => /openrouter/i.test(path + readFileSync(join(ROOT, path), "utf8")));
  expect(found.sort()).toEqual([]);
});

test("the scan reads core and skips only what is allowed", () => {
  expect(isCore("loop/orchestrator.ts")).toBe(true);
  expect(isCore("db/schema-pg/agent-account.ts")).toBe(true);
  expect(isCore("helper-models/index.ts")).toBe(false);
  expect(isCore("db/drizzle-pg/0135_slack_model_provider.sql")).toBe(false);
});
