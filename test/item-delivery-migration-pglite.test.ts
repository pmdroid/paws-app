import { expect, test } from "bun:test";
import { cpSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { citext } from "@electric-sql/pglite/contrib/citext";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { openPawsStore, PG_MIGRATIONS_FOLDER, pgSchema, postgresDb } from "../src/db";
import journal from "../src/db/drizzle-pg/meta/_journal.json";
import { tempHome } from "./helpers";
import { sqlRows, sqlRun } from "./pglite";

test("items stored before the delivery column still merge, whatever their state", async () => {
  const dir = join(tempHome(), "pglite");
  const folder = join(tempHome(), "drizzle-pg");
  cpSync(PG_MIGRATIONS_FOLDER, folder, { recursive: true });
  const first = journal.entries.findIndex(({ tag }) => tag.endsWith("_item_delivery"));
  const entries = journal.entries.slice(0, first);
  writeFileSync(join(folder, "meta/_journal.json"), JSON.stringify({ ...journal, entries }));
  const client = new PGlite(dir, { extensions: { citext } });
  const pg = drizzle({ client, schema: pgSchema });
  await migrate(pg, { migrationsFolder: folder });
  const old = postgresDb(pg);
  await sqlRun(old, "SET session_replication_role = replica");
  const states = ["queued", "verifying", "merge_queue", "completed", "merged", "cancelled"];
  for (const state of states)
    await sqlRun(
      old,
      `INSERT INTO work_item (id, delegation_id, title, state, position, branch_name, created_at, accepted_head)
       VALUES ('${state}', 'd', 't', '${state}', 0, 'paws/${state}', 1, 'head')`,
    );
  await client.close();

  const migrated = await openPawsStore({ url: null, pgliteDir: dir });
  try {
    const db = migrated.store;
    expect(
      await sqlRows(
        db,
        "SELECT id, state, accepted_head, delivery, delivered_head FROM work_item ORDER BY id",
      ),
    ).toEqual(
      states.toSorted().map((state) => ({
        ...{ id: state, state, accepted_head: "head", delivery: "merge", delivered_head: null },
      })),
    );
    await expect(
      sqlRun(db, "UPDATE work_item SET delivered_head = 'head' WHERE id = 'merged'"),
    ).rejects.toThrow();
  } finally {
    await migrated.close();
  }
});
