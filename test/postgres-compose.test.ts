import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TEST_DATABASE_URL } from "../scripts/test-postgres";

const root = join(import.meta.dir, "..");

test("CI test shards use the same Postgres as docker compose", () => {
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
      {
        env?: Record<string, string>;
        services?: { postgres?: { image: string; env?: Record<string, string> } };
      }
    >;
  };
  const testJob = workflow.jobs.test!;
  expect(testJob.services?.postgres?.image).toBe(compose.services.postgres.image);
  expect(testJob.services?.postgres?.env).toEqual({ POSTGRES_PASSWORD: "postgres" });
  expect(compose.services.postgres.ports).toEqual(["127.0.0.1:5432:5432"]);
  expect(compose.services.postgres.environment).toEqual({
    POSTGRES_USER: "postgres",
    POSTGRES_PASSWORD: "postgres",
    POSTGRES_DB: "postgres",
  });
  expect(testJob.env?.PAWS_TEST_DATABASE_URL).toBe(TEST_DATABASE_URL);
  expect(testJob.env?.DATABASE_TESTS).toBe(
    "tempStore|serverPostgres|describePglite|pgliteServer|improvement-fixtures|decision-memory-fixture",
  );
  const scripts = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts;
  expect(scripts["test:postgres"]).toBe("bun scripts/test-postgres.ts");
});
