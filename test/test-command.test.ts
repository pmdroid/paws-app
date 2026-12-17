import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");

test("the test script and CI kill child processes a test leaves behind", () => {
  const scripts = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts;
  expect(scripts.test).toContain("--no-orphans");
  const ci = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
  const runs = ci
    .split("\n")
    .filter((line) => line.includes("bun test") || line.includes("scripts/test-watchdog.ts"));
  expect(runs.length).toBeGreaterThan(0);
  for (const line of runs) expect(line).toContain("--no-orphans");
});

test("CI gives each test shard 20 minutes on the Postgres service", () => {
  const ci = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
  const shard = ci.slice(ci.indexOf("  test:\n"), ci.indexOf("  select-changed-tests:\n"));
  expect(shard).toContain("name: test (${{ matrix.shard }}/6)");
  expect(shard).toContain("image: public.ecr.aws/docker/library/postgres:17");
  expect(shard).toContain(
    "PAWS_TEST_DATABASE_URL: postgres://postgres:postgres@127.0.0.1:5432/postgres",
  );
  expect(shard).toContain("shard: [1, 2, 3, 4, 5, 6]");
  expect(shard).toContain("--balance-shard=${{ matrix.shard }}/6");
  expect(shard).toContain("timeout-minutes: 20");
});
