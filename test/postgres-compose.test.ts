import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DATABASE_TESTS,
  PGLITE_SMOKE,
  discoveredTests,
  pgliteTestFiles,
  postgresTestFiles,
} from "../scripts/ci-test-files";
import { TEST_DATABASE_URL } from "../scripts/test-postgres";

const root = join(import.meta.dir, "..");

test("docker compose publishes the same Postgres CI uses", () => {
  const compose = Bun.YAML.parse(readFileSync(join(root, "compose.yaml"), "utf8")) as {
    services: {
      postgres: {
        image: string;
        ports: string[];
        environment: Record<string, string>;
      };
    };
  };
  const workflow = Bun.YAML.parse(readFileSync(join(root, ".github/workflows/ci.yml"), "utf8")) as {
    jobs: Record<
      string,
      { env?: Record<string, string>; services?: { postgres?: { image: string } } }
    >;
  };
  const postgres = workflow.jobs["test-postgres"]!;
  expect(postgres.services?.postgres?.image).toBe(compose.services.postgres.image);
  expect(compose.services.postgres.ports).toEqual(["127.0.0.1:5432:5432"]);
  expect(compose.services.postgres.environment).toEqual({
    POSTGRES_USER: "postgres",
    POSTGRES_PASSWORD: "postgres",
    POSTGRES_DB: "postgres",
  });
  expect(postgres.env?.PAWS_TEST_DATABASE_URL).toBe(TEST_DATABASE_URL);
  expect(postgres.env?.DATABASE_TESTS).toBe(DATABASE_TESTS);
  const scripts = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts;
  expect(scripts["test:postgres"]).toBe("bun scripts/test-postgres.ts");
});

test("CI runs database files on Postgres and leaves PGlite smoke on the default shards", () => {
  const ci = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
  const shard = ci.slice(ci.indexOf("  test:\n"), ci.indexOf("  test-postgres:\n"));
  expect(shard).toContain("bun scripts/ci-test-files.ts pglite");
  expect(shard).toContain('$(cat "$RUNNER_TEMP/pglite-tests")');
  const postgres = ci.slice(
    ci.indexOf("  test-postgres:\n"),
    ci.indexOf("  select-changed-tests:\n"),
  );
  expect(postgres).toContain("bun scripts/ci-test-files.ts postgres");
  expect(postgres).toContain('$(cat "$RUNNER_TEMP/database-tests")');

  const onPostgres = new Set(postgresTestFiles(root));
  const onPglite = new Set(pgliteTestFiles(root));
  const discovered = discoveredTests(root);
  expect(onPostgres.size).toBeGreaterThan(100);
  expect(onPglite.size).toBeGreaterThan(onPostgres.size);
  for (const file of discovered) {
    expect(onPostgres.has(file) || onPglite.has(file)).toBe(true);
  }
  for (const file of onPostgres) {
    if ((PGLITE_SMOKE as readonly string[]).includes(file)) expect(onPglite.has(file)).toBe(true);
    else expect(onPglite.has(file)).toBe(false);
  }
  for (const file of PGLITE_SMOKE) {
    expect(onPostgres.has(file)).toBe(true);
    expect(onPglite.has(file)).toBe(true);
  }
  expect(onPostgres.has("test/settings-pglite.test.ts")).toBe(true);
  expect(onPglite.has("test/settings-pglite.test.ts")).toBe(false);
  expect(onPostgres.has("test/scheduler-model-catalog.test.ts")).toBe(false);
  expect(onPglite.has("src/acp/acp.test.ts")).toBe(true);
});

test("the Postgres file list matches grep over test/ and src/db", () => {
  const grep = spawnSync(
    "grep",
    ["-rlE", DATABASE_TESTS, "test", "src/db", "--include=*.test.ts"],
    { cwd: root, encoding: "utf8" },
  );
  expect(grep.status).toBe(0);
  const fromGrep = grep.stdout.trim().split("\n").filter(Boolean).sort();
  expect(postgresTestFiles(root)).toEqual(fromGrep);
});
