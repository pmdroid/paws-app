import { expect, test } from "bun:test";
import { cpSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { citext } from "@electric-sql/pglite/contrib/citext";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import {
  itemAgentSpendSteps,
  openPawsStore,
  PG_MIGRATIONS_FOLDER,
  pgSchema,
  postgresDb,
} from "../src/db";
import { tempHome } from "./helpers";
import { sqlRun } from "./pglite";
import journal from "../src/db/drizzle-pg/meta/_journal.json";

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

test("usage whose command was pruned before the upgrade is left out of the total and reported as unclassified", async () => {
  const dir = join(tempHome(), "pglite");
  const old = await migratedBefore(dir, "0150_item_spend_budget");
  for (const [id, agent] of [
    ["review", "codex"],
    ["implement", "claude"],
  ])
    await sqlRun(
      old.store,
      `INSERT INTO agent_usage (id, run_id, command_id, item_id, workspace_id, agent, cost_micros, reported, observed_at) VALUES ('${id}', 'run', '${id}', 'item', 'workspace', '${agent}', 50000000, true, 1)`,
    );
  await old.close();
  const migrated = await openPawsStore({ url: null, pgliteDir: dir });
  try {
    expect(await migrated.store.run((q) => itemAgentSpendSteps(q, "item"))).toEqual({
      micros: 0,
      runs: 0,
      unknownMicros: 100_000_000,
    });
  } finally {
    await migrated.close();
  }
});
