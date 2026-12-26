import { expect, test } from "bun:test";
import { cpSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { citext } from "@electric-sql/pglite/contrib/citext";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { openPawsStore, PG_MIGRATIONS_FOLDER, pgSchema, postgresDb } from "../src/db";
import * as store from "../src/db";
import journal from "../src/db/drizzle-pg/meta/_journal.json";
import { tempHome } from "./helpers";
import { sqlRows, sqlRun } from "./pglite";

test("bundles and waiting jobs stored before the publish job stay readable", async () => {
  const dir = join(tempHome(), "pglite");
  const folder = join(tempHome(), "drizzle-pg");
  cpSync(PG_MIGRATIONS_FOLDER, folder, { recursive: true });
  const first = journal.entries.findIndex(({ tag }) => tag.endsWith("_publish_bundle"));
  const entries = journal.entries.slice(0, first);
  writeFileSync(join(folder, "meta/_journal.json"), JSON.stringify({ ...journal, entries }));
  const client = new PGlite(dir, { extensions: { citext } });
  const pg = drizzle({ client, schema: pgSchema });
  await migrate(pg, { migrationsFolder: folder });
  const old = postgresDb(pg);
  await sqlRun(old, "SET session_replication_role = replica");
  for (const [id, kind] of [
    ["b1", "candidate"],
    ["b2", "checkpoint"],
  ])
    await sqlRun(
      old,
      `INSERT INTO run_bundle (id, workspace_id, repository, run_id, item_id, command_id, generation, kind, sequence, status, reserved_at, candidate_sha, expected_head, created_at, ready_at)
       VALUES ('${id}', 'ws', 'o/r', 'run', 'item', 'cmd', 1, '${kind}', 0, 'ready', 1, 'head', 'was', 1, 2)`,
    );
  for (const [key, status] of [
    ["recover_publication:run:1", "pending"],
    ["recover_publication:run:2", "done"],
    ["other", "pending"],
  ])
    await sqlRun(
      old,
      `INSERT INTO job (queue, job_key, payload, status, run_at, created_at)
       VALUES ('${key === "other" ? "implement" : "recover_publication"}', '${key}', '{"receiptId":"b1"}', '${status}', 1, 1)`,
    );
  await client.close();

  const migrated = await openPawsStore({ url: null, pgliteDir: dir });
  try {
    const db = migrated.store;
    for (const id of ["b1", "b2"])
      expect(await db.run((q) => store.runBundleSteps(q, { id }))).toMatchObject({
        ...{ id, runId: "run", generation: 1, publication: null, candidateSha: "head" },
      });
    expect(await sqlRows(db, "SELECT queue, job_key, status FROM job ORDER BY id")).toEqual([
      { queue: "publish_bundle", job_key: "publish_bundle:run:1", status: "pending" },
      { queue: "publish_bundle", job_key: "publish_bundle:run:2", status: "done" },
      { queue: "implement", job_key: "other", status: "pending" },
    ]);
  } finally {
    await migrated.close();
  }
});
