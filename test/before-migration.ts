import { PGlite } from "@electric-sql/pglite";
import { citext } from "@electric-sql/pglite/contrib/citext";
import { expect } from "bun:test";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PG_MIGRATIONS_FOLDER } from "../src/db";
import { tempHome } from "./helpers";

/* Why: The database as it was right before the migration. Foreign keys and triggers are off, so a test adds only the rows it is about. */
export async function beforeMigration(name: string) {
  const folder = join(tempHome(), "drizzle-pg");
  cpSync(PG_MIGRATIONS_FOLDER, folder, { recursive: true });
  const file = join(folder, "meta/_journal.json");
  const journal = JSON.parse(readFileSync(file, "utf8")) as { entries: { tag: string }[] };
  const at = journal.entries.findIndex(({ tag }) => tag.replace(/^\d+_/, "") === name);
  expect(at).toBeGreaterThan(0);
  const upTo = (end: number) =>
    writeFileSync(file, JSON.stringify({ ...journal, entries: journal.entries.slice(0, end) }));
  upTo(at);
  const client = new PGlite({ extensions: { citext } });
  const pg = drizzle({ client });
  await migrate(pg, { migrationsFolder: folder });
  upTo(at + 1);
  await client.exec("SET session_replication_role = replica");
  return {
    read: async <Row>(query: string) => (await client.query<Row>(query)).rows,
    exec: (statement: string) => client.exec(statement),
    /* Why: The SQL of the migration once more, which the migrator would not run again. */
    async again() {
      const sql = readFileSync(join(folder, `${journal.entries[at]!.tag}.sql`), "utf8");
      await client.exec(sql);
    },
    update: () => migrate(pg, { migrationsFolder: folder }),
    close: () => client.close(),
  };
}
