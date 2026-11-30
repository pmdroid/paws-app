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

const TABLES = [
  "context_audit",
  "context_record",
  "context_scope",
  "context_session",
  "context_source",
  "context_summary",
  "context_summary_source",
] as const;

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

async function seed(store: Db) {
  const ns = `'ws-1', 'user_private', 'u-1'`;
  await sqlRun(
    store,
    `INSERT INTO context_scope (workspace_id, scope_kind, scope_id, status, generation, changed_at) VALUES (${ns}, 'connected', 3, 100)`,
  );
  await sqlRun(
    store,
    `INSERT INTO context_source (workspace_id, scope_kind, scope_id, source_kind, source_id, status, restriction, changed_at) VALUES (${ns}, 'src', 's-1', 'active', '{}', 100)`,
  );
  await sqlRun(
    store,
    `INSERT INTO context_record (id, workspace_id, scope_kind, scope_id, source_kind, source_id, source_revision, source_revision_at, observed_at, record_key, layer, classification, importance, body, body_bytes, content_hash, audience, audience_lineage, restriction, version, status, expires_at, created_at) VALUES ('record-1', ${ns}, 'src', 's-1', 'rev-1', 100, 100, 'key-1', 'observation', 'reported_fact', 1, 'body', 4, 'hash', 'aud', 'aud@1', '{}', 1, 'current', 1000, 100)`,
  );
  await sqlRun(
    store,
    `INSERT INTO context_audit (id, workspace_id, scope_kind, scope_id, action, at) VALUES ('audit-1', ${ns}, 'ingest', 100)`,
  );
  await sqlRun(
    store,
    `INSERT INTO context_summary (id, workspace_id, scope_kind, scope_id, partition, audience, audience_lineage, restriction, version, status, body, body_bytes, covered, attempts, changed_at) VALUES ('summary-1', ${ns}, 'p', 'aud', 'aud@1', '{}', 1, 'current', 'summary', 7, 1, 0, 100)`,
  );
  await sqlRun(
    store,
    `INSERT INTO context_summary_source (summary_id, record_id, record_version) VALUES ('summary-1', 'record-1', 1)`,
  );
  await sqlRun(
    store,
    `INSERT INTO context_session (consumer_key, workspace_id, scope_kind, scope_id, requester_id, audience, version, generation, status, pack_hash, manifest, created_at, updated_at) VALUES ('session-1', ${ns}, 'alice', 'aud', 1, 3, 'injected', 'hash', '{}', 100, 100)`,
  );
}

const contextTables = (store: Db) =>
  sqlRows<{ table_name: string }>(
    store,
    "SELECT table_name FROM information_schema.tables WHERE table_name LIKE 'context\\_%' ORDER BY table_name",
  );

test("migrating drops the project-context tables and their rows", async () => {
  const dir = join(tempHome(), "pglite");
  const old = await migratedBefore(dir, "0068_drop_project_context");
  await seed(old.store);
  expect((await contextTables(old.store)).map((row) => row.table_name)).toEqual([...TABLES]);
  await old.close();

  const migrated = await openPawsStore({ url: null, pgliteDir: dir });
  try {
    expect(await contextTables(migrated.store)).toEqual([]);
  } finally {
    await migrated.close();
  }
});
