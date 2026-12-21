import { afterEach, expect, test } from "bun:test";
import { cpSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { citext } from "@electric-sql/pglite/contrib/citext";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import {
  copyLinearStateToPluginSteps,
  type Db,
  LINEAR_COLUMNS,
  LINEAR_TABLES,
  openPawsStore,
  PG_MIGRATIONS_FOLDER,
  pgSchema,
  postgresDb,
} from "../src/db";
import { tempHome } from "./helpers";
import { sqlRows, sqlRun, tempStore } from "./pglite";
import journal from "../src/db/drizzle-pg/meta/_journal.json";

const COPY_TAG = "0167_linear_state_in_plugin_storage";

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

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

/** Two Linear workspaces with a member each, Linear cursors, a budget, settings and sessions. */
async function seedLinear(db: Db) {
  await sqlRun(
    db,
    `INSERT INTO workspace (id, linear_organization_id, name, created_at)
     VALUES ('ws-1', 'org-1', 'One', 1), ('ws-2', 'org-2', 'Two', 2)`,
  );
  await sqlRun(
    db,
    `INSERT INTO workspace_user (id, linear_user_id, name, email)
     VALUES ('user-1', 'linear-user-1', 'Ada', 'ada@example.com'),
            ('user-2', 'linear-user-2', 'Bo', 'bo@example.com')`,
  );
  await sqlRun(
    db,
    `INSERT INTO workspace_member (workspace_id, user_id, role, source, active, checked_at, linear_session_detail)
     VALUES ('ws-1', 'user-1', 'admin', 'linear', 1, 1, 'quiet'),
            ('ws-2', 'user-2', 'member', 'linear', 1, 1, NULL)`,
  );
  await sqlRun(
    db,
    `INSERT INTO sync_cursor (name, cursor_ms)
     VALUES ('linear:webhook', 100), ('linear', 200), ('linear.poll.due', 300),
            ('delegated:issue-1', 400), ('delegated:issue-1:session', 401),
            ('delegated:issue-2', 500), ('github:poll', 9)`,
  );
  await sqlRun(
    db,
    `INSERT INTO linear_session (session_id, issue_id, organization_id, created_at)
     VALUES ('session-1', 'issue-1', 'org-1', 10), ('session-2', 'issue-2', 'org-2', 11),
            ('session-3', 'issue-3', NULL, 12)`,
  );
  await sqlRun(
    db,
    `INSERT INTO linear_request_budget (workspace, window_start, spent, hold_until, request_limit)
     VALUES ('linear', 1000, 7, 2000, 1500)`,
  );
  await sqlRun(
    db,
    `INSERT INTO setting (key, value, updated_at)
     VALUES ('linear.session_done', '{"sessionDone":"ci_green","sessionQuietMinutes":5}', 1),
            ('linear_outbox_not_before', '5000', 1)`,
  );
  await sqlRun(
    db,
    `INSERT INTO inbox_event (dedupe_key, source, action, session_id, updated_at_ms, payload, received_at)
     VALUES ('session:session-1:created', 'webhook', 'created', 'session-1', 1, '{}', 20),
            ('delivery:loose', 'webhook', 'other', NULL, 1, '{}', 21),
            ('activity:a-2', 'webhook', 'prompted', 'session-2', 1, '{}', 22)`,
  );
  await sqlRun(
    db,
    `INSERT INTO outbox (target, op, idempotency_key, payload, created_at)
     VALUES ('linear', 'linear.activity', 'post-1', '{}', 30)`,
  );
}

async function installOf(db: Db, workspaceId: string) {
  const [row] = await sqlRows<{ id: string; instance: string; state: string; account_id: string }>(
    db,
    `SELECT id, instance, state, account_id FROM issue_source_install
     WHERE workspace_id = ? AND source = 'linear'`,
    [workspaceId],
  );
  return row;
}

async function stateOf(db: Db, installId: string) {
  const rows = await sqlRows<{ area: string; key: string; value: { v: unknown } }>(
    db,
    `SELECT area, key, value FROM issue_source_state WHERE install_id = ? ORDER BY area, key`,
    [installId],
  );
  return Object.fromEntries(rows.map((row) => [`${row.area} ${row.key}`, row.value.v]));
}

async function idsOf(db: Db, installId: string) {
  const rows = await sqlRows<{ kind: string; external_id: string; local_id: string }>(
    db,
    `SELECT kind, external_id, local_id FROM issue_source_id WHERE install_id = ?
     ORDER BY kind, external_id`,
    [installId],
  );
  return rows.map((row) => `${row.kind} ${row.external_id} -> ${row.local_id}`);
}

test("migrating copies each workspace's Linear state into its Linear install and leaves the old rows as they were", async () => {
  const dir = join(tempHome(), "pglite");
  const old = await migratedBefore(dir, COPY_TAG);
  await seedLinear(old.store);
  await old.close();

  const migrated = await openPawsStore({ url: null, pgliteDir: dir });
  closers.push(() => migrated.close());
  const db = migrated.store;

  const one = (await installOf(db, "ws-1"))!;
  const two = (await installOf(db, "ws-2"))!;
  expect(one).toMatchObject({ instance: "linear", state: "connected", account_id: "org-1" });
  expect(one.id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
  expect(two.instance).toBe(`linear-${two.id.slice(-8).toLowerCase()}`);
  expect(two.account_id).toBe("org-2");

  expect(await stateOf(db, one.id)).toEqual({
    "cursor catch-up": "200",
    "cursor delegated:issue-1": "400",
    "cursor delegated:issue-1:session": "401",
    "cursor poll-due": "300",
    "cursor webhook": "100",
    "value outbox-not-before": "5000",
    "value requests-hold": { holdUntil: 2000, limit: 1500 },
    "value session-detail:user-1": "quiet",
    "value session-done": '{"sessionDone":"ci_green","sessionQuietMinutes":5}',
  });
  const twoState = await stateOf(db, two.id);
  expect(twoState["cursor delegated:issue-2"]).toBe("500");
  expect(twoState["cursor delegated:issue-1"]).toBeUndefined();

  // Rows that name no organization go nowhere while there is more than one Linear workspace.
  expect(await idsOf(db, one.id)).toEqual([
    "inbox-key session:session-1:created -> session-1",
    "session session-1 -> session-1",
  ]);
  expect(await idsOf(db, two.id)).toEqual([
    "inbox-key activity:a-2 -> session-2",
    "session session-2 -> session-2",
  ]);

  expect(
    await sqlRows(db, `SELECT install_id, name, window_start, spent FROM issue_source_budget`),
  ).toHaveLength(2);
  expect(
    await sqlRows(
      db,
      `SELECT external_id, user_id, linked_by FROM linked_identity WHERE install_id = ?`,
      [one.id],
    ),
  ).toEqual([{ external_id: "linear-user-1", user_id: "user-1", linked_by: "plugin" }]);

  // The built-in Linear code still finds everything where it was.
  expect(await sqlRows(db, `SELECT name, cursor_ms FROM sync_cursor ORDER BY name`)).toHaveLength(
    7,
  );
  expect(await sqlRows(db, `SELECT session_id FROM linear_session`)).toHaveLength(3);
  expect(await sqlRows(db, `SELECT dedupe_key FROM inbox_event`)).toHaveLength(3);
  expect(await sqlRows(db, `SELECT status FROM outbox WHERE target = 'linear'`)).toEqual([
    { status: "pending" },
  ]);
  expect(await sqlRows(db, `SELECT workspace FROM linear_request_budget`)).toHaveLength(1);
});

test("copying again brings the plugin's copy up to date without moving it back or undoing its own work", async () => {
  const { db, close } = await tempStore();
  closers.push(close);
  await sqlRun(
    db,
    `INSERT INTO workspace (id, linear_organization_id, name, created_at) VALUES ('ws-1', 'org-1', 'One', 1)`,
  );
  await sqlRun(
    db,
    `INSERT INTO sync_cursor (name, cursor_ms) VALUES ('linear:webhook', 100), ('linear', 200)`,
  );
  await sqlRun(
    db,
    `INSERT INTO linear_session (session_id, issue_id, organization_id, created_at)
     VALUES ('session-1', 'issue-1', NULL, 10)`,
  );
  const installId = (await db.transaction((q) => copyLinearStateToPluginSteps(q, "ws-1", 50)))!;
  expect(installId).not.toBeNull();
  // With one Linear workspace, a session that names no organization is that workspace's.
  expect(await idsOf(db, installId)).toEqual(["session session-1 -> session-1"]);

  await sqlRun(db, `UPDATE sync_cursor SET cursor_ms = 150 WHERE name = 'linear:webhook'`);
  await sqlRun(
    db,
    `UPDATE issue_source_state SET value = '{"v":"900"}' WHERE install_id = ? AND key = 'catch-up'`,
    [installId],
  );
  await sqlRun(
    db,
    `UPDATE issue_source_id SET local_id = 'plugin-session' WHERE install_id = ? AND kind = 'session'`,
    [installId],
  );
  expect(await db.transaction((q) => copyLinearStateToPluginSteps(q, "ws-1", 60))).toBe(installId);
  const state = await stateOf(db, installId);
  expect(state["cursor webhook"]).toBe("150");
  expect(state["cursor catch-up"]).toBe("900");
  expect(await idsOf(db, installId)).toEqual(["session session-1 -> plugin-session"]);
  expect(await sqlRows(db, `SELECT id FROM issue_source_install`)).toHaveLength(1);
});

test("an install that is disconnected or belongs to another organization gets nothing", async () => {
  const { db, close } = await tempStore();
  closers.push(close);
  await sqlRun(
    db,
    `INSERT INTO workspace (id, linear_organization_id, name, created_at)
     VALUES ('ws-1', 'org-1', 'One', 1), ('ws-2', 'org-2', 'Two', 2)`,
  );
  await sqlRun(db, `INSERT INTO sync_cursor (name, cursor_ms) VALUES ('linear:webhook', 100)`);
  await sqlRun(
    db,
    `INSERT INTO issue_source_install (id, workspace_id, source, instance, state, account_id, created_at, updated_at)
     VALUES ('install-1', 'ws-1', 'linear', 'linear', 'disconnected', NULL, 1, 1),
            ('install-2', 'ws-2', 'linear', 'linear-other', 'connected', 'org-9', 1, 1)`,
  );
  expect(await db.transaction((q) => copyLinearStateToPluginSteps(q, "ws-1", 5))).toBeNull();
  expect(await db.transaction((q) => copyLinearStateToPluginSteps(q, "ws-2", 5))).toBeNull();
  expect(await db.transaction((q) => copyLinearStateToPluginSteps(q, "missing", 5))).toBeNull();
  expect(await sqlRows(db, `SELECT install_id FROM issue_source_state`)).toEqual([]);
  expect(await sqlRows(db, `SELECT state FROM issue_source_install ORDER BY id`)).toEqual([
    { state: "disconnected" },
    { state: "connected" },
  ]);
});

test("every table and column whose name says Linear has a decision, and the list names nothing that is gone", () => {
  const tables = new Set<string>();
  const columns = new Set<string>();
  for (const value of Object.values(pgSchema)) {
    if (!(value instanceof PgTable)) continue;
    const config = getTableConfig(value);
    if (config.name.includes("linear")) {
      tables.add(config.name);
      continue;
    }
    for (const column of config.columns)
      if (column.name.includes("linear")) columns.add(`${config.name}.${column.name}`);
  }
  expect(Object.keys(LINEAR_TABLES).sort()).toEqual([...tables].sort());
  expect(Object.keys(LINEAR_COLUMNS).sort()).toEqual([...columns].sort());
});
