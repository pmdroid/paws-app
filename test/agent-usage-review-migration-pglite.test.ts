import { expect, test } from "bun:test";
import { cpSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { citext } from "@electric-sql/pglite/contrib/citext";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { openPawsStore, PG_MIGRATIONS_FOLDER, pgSchema, postgresDb } from "../src/db";
import { tempHome } from "./helpers";
import { sqlRows, sqlRun } from "./pglite";
import journal from "../src/db/drizzle-pg/meta/_journal.json";

const TAG = "0153_classify_review_agent_usage";

async function migratedBefore(dir: string) {
  const folder = join(tempHome(), "drizzle-pg");
  cpSync(PG_MIGRATIONS_FOLDER, folder, { recursive: true });
  const entries = journal.entries.slice(
    0,
    journal.entries.findIndex((entry) => entry.tag === TAG),
  );
  writeFileSync(join(folder, "meta/_journal.json"), JSON.stringify({ ...journal, entries }));
  const client = new PGlite(dir, { extensions: { citext } });
  const pg = drizzle({ client, schema: pgSchema });
  await migrate(pg, { migrationsFolder: folder });
  return { store: postgresDb(pg), close: () => client.close() };
}

test("migrating marks usage from review commands as review and leaves implementer usage", async () => {
  const dir = join(tempHome(), "pglite");
  const old = await migratedBefore(dir);
  await sqlRun(old.store, "SET session_replication_role = replica");
  for (const [id, kind] of [
    ["implement", "run"],
    ["review", "review"],
  ])
    await sqlRun(
      old.store,
      `INSERT INTO runner_command (id, runner_id, kind, envelope, expires_at)
       VALUES (?, 'runner', ?, '{}'::jsonb, 1)`,
      [id, kind],
    );
  for (const [commandId, role] of [
    ["pruned-review", "reviewer"],
    ["pruned-implement", "implementer"],
  ])
    await sqlRun(
      old.store,
      `INSERT INTO runner_execution_usage (command_id, runner_id, owner_user_id, role, purpose, started_at)
       VALUES (?, 'runner', 'member', ?, 'work', 1)`,
      [commandId, role],
    );
  for (const commandId of ["implement", "review", "pruned-review", "pruned-implement", "gone"])
    await sqlRun(
      old.store,
      `INSERT INTO agent_usage (id, run_id, generation, command_id, item_id, workspace_id, agent, reported, observed_at)
       VALUES (?, 'run', 1, ?, 'item', 'workspace', 'claude', true, 1)`,
      [`usage-${commandId}`, commandId],
    );
  await old.close();

  const migrated = await openPawsStore({ url: null, pgliteDir: dir });
  try {
    expect(
      await sqlRows(migrated.store, "SELECT command_id, review FROM agent_usage ORDER BY id"),
    ).toEqual([
      { command_id: "gone", review: false },
      { command_id: "implement", review: false },
      { command_id: "pruned-implement", review: false },
      { command_id: "pruned-review", review: true },
      { command_id: "review", review: true },
    ]);
  } finally {
    await migrated.close();
  }
});
