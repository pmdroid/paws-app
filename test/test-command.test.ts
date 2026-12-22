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

test("CI gives each test shard 20 minutes", () => {
  const ci = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
  const shard = ci.slice(ci.indexOf("  test:\n"), ci.indexOf("  test-postgres:\n"));
  expect(shard).toContain("name: test (${{ matrix.shard }}/6)");
  expect(shard).toContain("timeout-minutes: 20");
  const postgres = ci.slice(
    ci.indexOf("  test-postgres:\n"),
    ci.indexOf("  select-changed-tests:\n"),
  );
  expect(postgres).toContain("name: ${{ format('test (postgres {0}/6)', matrix.shard) }}");
  expect(postgres).toContain("shard: [1, 2, 3, 4, 5, 6]");
  expect(postgres).toContain("--balance-shard=${{ matrix.shard }}/6");
  expect(postgres).not.toContain("./src/db/ $(cat");
  expect(postgres).toContain("timeout-minutes: 20");
});
