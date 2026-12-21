import { expect, test } from "bun:test";
import { cpSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { citext } from "@electric-sql/pglite/contrib/citext";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { openPawsStore, PG_MIGRATIONS_FOLDER, pgSchema, postgresDb, type Db } from "../src/db";
import { tempHome } from "./helpers";
import { sqlRows, sqlRun } from "./pglite";
import journal from "../src/db/drizzle-pg/meta/_journal.json";

const RETIRED_QUEUES = [
  "retro.dispatch",
  "retro.schedule",
  "improvements.delivery",
  "improvements.outcomes.sync",
];

async function migratedBefore(dir: string, tag: string) {
  const folder = join(tempHome(), "drizzle-pg");
  cpSync(PG_MIGRATIONS_FOLDER, folder, { recursive: true });
  const entries = journal.entries.slice(
    0,
    journal.entries.findIndex((entry) => entry.tag === tag),
  );
  writeFileSync(join(folder, "meta/_journal.json"), JSON.stringify({ ...journal, entries }));
  const client = new PGlite(dir, { extensions: { citext } });
  const pg = drizzle({ client, schema: pgSchema });
  await migrate(pg, { migrationsFolder: folder });
  return { store: postgresDb(pg), close: () => client.close() };
}

const retiredTables = async (store: Db) =>
  (
    await sqlRows<{ table_name: string }>(
      store,
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND (table_name = 'retro' OR table_name LIKE 'retro\\_%' OR table_name = 'improvement' OR table_name LIKE 'improvement\\_%') ORDER BY table_name",
    )
  ).map((row) => row.table_name);

const queues = async (store: Db) =>
  (await sqlRows<{ queue: string }>(store, "SELECT queue FROM job ORDER BY queue")).map(
    (row) => row.queue,
  );

test("migrating drops the retro and improvement tables and their recurring jobs", async () => {
  const dir = join(tempHome(), "pglite");
  const old = await migratedBefore(dir, "0163_drop_retros_and_improvements");
  expect(await retiredTables(old.store)).toHaveLength(27);
  for (const queue of [...RETIRED_QUEUES, "kept.queue"])
    await sqlRun(
      old.store,
      "INSERT INTO job (queue, job_key, run_at, created_at, recurring_every_ms) VALUES (?, ?, 0, 0, 60000)",
      [queue, queue],
    );
  await old.close();

  const migrated = await openPawsStore({ url: null, pgliteDir: dir });
  try {
    expect(await retiredTables(migrated.store)).toEqual([]);
    expect((await queues(migrated.store)).filter((queue) => queue === "kept.queue")).toEqual([
      "kept.queue",
    ]);
    const left = await queues(migrated.store);
    expect(left.filter((queue) => RETIRED_QUEUES.includes(queue))).toEqual([]);
  } finally {
    await migrated.close();
  }
});
