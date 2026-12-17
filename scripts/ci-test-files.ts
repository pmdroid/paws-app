import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TEST_FILE } from "./test-shards";

/** Files whose database follows PAWS_TEST_DATABASE_URL. Keep this aligned with CI's DATABASE_TESTS. */
export const DATABASE_TESTS =
  "tempStore|serverPostgres|describePglite|pgliteServer|improvement-fixtures|decision-memory-fixture";

/** In-process PGlite behavior that must still run when the other database tests run on Postgres. */
export const PGLITE_SMOKE = ["test/pglite-reset.test.ts", "test/pglite-server.test.ts"];

const DATABASE_TEST = new RegExp(DATABASE_TESTS);

export function discoveredTests(root: string): string[] {
  return [...new Bun.Glob("**/*").scanSync({ cwd: root, onlyFiles: true })]
    .filter((file) => TEST_FILE.test(file) && !file.split("/").includes("node_modules"))
    .sort();
}

export function knownPostgresFailures(root: string): Set<string> {
  return new Set(
    readFileSync(join(root, "test/postgres-known-failures.txt"), "utf8")
      .split("\n")
      .map((line) => line.replace(/#.*$/, "").trim())
      .filter(Boolean),
  );
}

/** Database tests CI runs on Postgres: the same set as grep over test/ and src/db. */
export function postgresTestFiles(root: string): string[] {
  const skipped = knownPostgresFailures(root);
  return discoveredTests(root).filter((file) => {
    if (skipped.has(file) || !file.endsWith(".test.ts")) return false;
    if (!file.startsWith("test/") && !file.startsWith("src/db/")) return false;
    return DATABASE_TEST.test(readFileSync(join(root, file), "utf8"));
  });
}

/** Everything else, plus the PGlite smoke files, for the default CI shards. */
export function pgliteTestFiles(root: string): string[] {
  const onPostgres = new Set(postgresTestFiles(root));
  for (const file of PGLITE_SMOKE) onPostgres.delete(file);
  return discoveredTests(root).filter((file) => !onPostgres.has(file));
}

if (import.meta.main) {
  const root = join(import.meta.dir, "..");
  const which = process.argv[2];
  const files =
    which === "postgres"
      ? postgresTestFiles(root)
      : which === "pglite"
        ? pgliteTestFiles(root)
        : null;
  if (files === null) {
    console.error("usage: ci-test-files.ts postgres|pglite");
    process.exit(2);
  }
  if (files.length === 0) {
    console.error(`ci-test-files: no ${which} test files`);
    process.exit(1);
  }
  for (const file of files) console.log(`./${file}`);
}
