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
import { sqlRows, sqlRun, tempStore } from "./pglite";

const TAG = journal.entries.find((entry) => entry.tag.endsWith("_local_workspace_mode"))!.tag;

async function migratedBefore() {
  const dir = join(tempHome(), "pglite");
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
  await client.close();
  return dir;
}

let before: Promise<string> | undefined;

async function migratedWith(row: string | null) {
  before ??= migratedBefore();
  const dir = join(tempHome(), "pglite");
  cpSync(await before, dir, { recursive: true });
  const client = new PGlite(dir, { extensions: { citext } });
  if (row !== null) {
    const old = postgresDb(drizzle({ client, schema: pgSchema }));
    // Why: Each trace has to count on its own, also when the workspace it points at is gone.
    await sqlRun(old, "SET session_replication_role = replica");
    await sqlRun(old, row);
  }
  await client.close();
  const migrated = await openPawsStore({ url: null, pgliteDir: dir });
  try {
    return await sqlRows(migrated.store, "SELECT id, mode FROM workspace_mode");
  } finally {
    await migrated.close();
  }
}

const TRACES = {
  workspace: "INSERT INTO workspace (id, name, created_at) VALUES ('w', 'Acme', 1)",
  invite:
    "INSERT INTO workspace_invite (id, workspace_id, github_login, role, invited_by, created_at) VALUES ('i', 'gone', 'dev', 'member', 'gone', 1)",
  "GitHub connection":
    "INSERT INTO workspace_github_connection (workspace_id, installation_id) VALUES ('gone', '7')",
  "source installation":
    "INSERT INTO issue_source_install (id, workspace_id, source, instance, state, account_id, connected_at, created_at, updated_at) VALUES ('s', 'gone', 'linear', 'org', 'connected', 'org', 1, 1, 1)",
  "Linear installation":
    "INSERT INTO linear_installation_permission (organization_id, oauth_client_id, app_user_id, all_public_teams, observed_at) VALUES ('org', 'client', 'app', 1, 1)",
  "person with Linear":
    "INSERT INTO workspace_user (id, linear_user_id, name, email) VALUES ('u', 'linear-1', 'Ada', 'ada@example.com')",
  "person with GitHub":
    "INSERT INTO workspace_user (id, github_id, name, email) VALUES ('u', 7, 'Ada', 'ada@example.com')",
};

test.each(Object.entries(TRACES))(
  "a Paws that already has a %s is stored as connected",
  async (_trace, row) => {
    expect(await migratedWith(row)).toEqual([{ id: 1, mode: "connected" }]);
  },
  60_000,
);

test("a Paws that nobody opened yet gets no mode", async () => {
  expect(await migratedWith(null)).toEqual([]);
}, 60_000);

test("the database keeps one mode and refuses the way back", async () => {
  const { db, close } = await tempStore();
  try {
    await sqlRun(db, "INSERT INTO workspace_mode (mode) VALUES ('local')");
    const stored = () => sqlRows<{ mode: string }>(db, "SELECT mode FROM workspace_mode");
    const refused = async (statement: string) => {
      const kept = await stored();
      expect(
        await sqlRun(db, statement).then(
          () => "ran",
          () => "refused",
        ),
      ).toBe("refused");
      expect(await stored()).toEqual(kept);
    };
    await refused("INSERT INTO workspace_mode (mode) VALUES ('connected')");
    await refused("INSERT INTO workspace_mode (id, mode) VALUES (2, 'connected')");
    await refused("UPDATE workspace_mode SET id = 2");
    await refused("UPDATE workspace_mode SET mode = 'open'");
    await refused("DELETE FROM workspace_mode");
    await sqlRun(db, "UPDATE workspace_mode SET mode = 'connected'");
    expect(await stored()).toEqual([{ mode: "connected" }]);
    await refused("UPDATE workspace_mode SET mode = 'local'");
    await refused("DELETE FROM workspace_mode");
  } finally {
    await close();
  }
});

test("only one person can be the owner without an outside sign-in", async () => {
  const { db, close } = await tempStore();
  const add = (id: string, owner: number) =>
    sqlRun(
      db,
      "INSERT INTO workspace_user (id, name, email, local_owner) VALUES (?, 'P', 'p', ?)",
      [id, owner],
    ).then(
      () => "added",
      () => "refused",
    );
  try {
    expect(await add("nobody", 0)).toBe("refused");
    expect(await add("owner", 1)).toBe("added");
    expect(await add("second", 1)).toBe("refused");
    expect(await add("odd", 2)).toBe("refused");
  } finally {
    await close();
  }
});
