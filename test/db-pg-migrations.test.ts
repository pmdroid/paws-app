import { describe, expect, test } from "bun:test";
import { cpSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { citext } from "@electric-sql/pglite/contrib/citext";
import { asc, getTableName, is } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { PgTable } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";
import {
  aggregateAgentCostsSteps,
  applyWorkItemEvent,
  enqueueJob,
  ensureCloseoutProgress,
  finishCloseoutProgress,
  getCloseoutProgress,
  insertQueuedItem,
  openPawsStore,
  PG_MIGRATIONS_FOLDER,
  pgSchema,
  postgresDb,
  UnknownDatabaseError,
} from "../src/db";
import { tempHome } from "./helpers";
import { seed } from "./pglite-fixtures";

const ROOT = new URL("..", import.meta.url).pathname;
const MIGRATIONS = readMigrationFiles({ migrationsFolder: PG_MIGRATIONS_FOLDER });
const BASELINE = MIGRATIONS[0]!;
const OLDER = "This database was created by an older Paws. Reset it to start this version.";
const NEWER = "This database was created by a newer Paws. Start that version or reset it.";

function drizzleKit(home: string) {
  cpSync(PG_MIGRATIONS_FOLDER, join(home, "drizzle-pg"), { recursive: true });
  writeFileSync(
    join(home, "drizzle.pg.config.ts"),
    `export default ${JSON.stringify({ dialect: "postgresql", schema: join(ROOT, "src/db/schema-pg/index.ts"), out: "./drizzle-pg" })};\n`,
  );
  const run = Bun.spawnSync(
    [
      process.execPath,
      "--bun",
      join(ROOT, "node_modules/drizzle-kit/bin.cjs"),
      "generate",
      "--config=drizzle.pg.config.ts",
    ],
    { cwd: home, stdout: "pipe", stderr: "pipe" },
  );
  expect(run.exitCode).toBe(0);
  return readdirSync(join(home, "drizzle-pg"))
    .filter((name) => name.endsWith(".sql"))
    .sort();
}

async function withPglite<T>(dir: string, work: (client: PGlite) => Promise<T>): Promise<T> {
  const client = new PGlite(dir, { extensions: { citext } });
  try {
    return await work(client);
  } finally {
    await client.close();
  }
}

async function unknownDatabase(createdAt: number): Promise<string> {
  const home = tempHome();
  await withPglite(join(home, "pglite"), (client) =>
    client.exec(`
      CREATE SCHEMA drizzle;
      CREATE TABLE drizzle.__drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint);
      INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ('unknown', ${createdAt});
    `),
  );
  return home;
}

async function contents(home: string) {
  return withPglite(join(home, "pglite"), async (client) => ({
    migrations: (await client.query("SELECT hash, created_at FROM drizzle.__drizzle_migrations"))
      .rows,
    tables: (
      await client.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'",
      )
    ).rows[0]!.n,
  }));
}

async function spawnPaws(home: string) {
  const env: Record<string, string | undefined> = {
    ...process.env,
    PAWS_HOME: home,
    PAWS_PORT: "0",
    PAWS_HOST: "127.0.0.1",
  };
  for (const key of Object.keys(env))
    if (
      key.startsWith("LINEAR_") ||
      key === "PAWS_EXECUTION" ||
      key === "PAWS_PUBLIC_URL" ||
      key === "PAWS_DATABASE_URL"
    )
      delete env[key];
  const proc = Bun.spawn([process.execPath, "--no-env-file", "src/index.ts"], {
    cwd: ROOT,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  return { stderr, code };
}

describe("Postgres drizzle-kit migrations", () => {
  test("existing accounts keep their method and start unpinned at revision zero", async () => {
    await withPglite(join(tempHome(), "pglite"), async (client) => {
      await client.exec(
        "CREATE TABLE agent_account (sign_in_method text); INSERT INTO agent_account VALUES ('api-key'),(NULL)",
      );
      await client.exec(
        await Bun.file(join(PG_MIGRATIONS_FOLDER, "0219_agent_account_route.sql")).text(),
      );
      expect(
        (await client.query("SELECT * FROM agent_account ORDER BY sign_in_method")).rows,
      ).toEqual([
        { sign_in_method: "api-key", model_pin: null, route_revision: 0 },
        { sign_in_method: null, model_pin: null, route_revision: 0 },
      ]);
      await expect(client.exec("UPDATE agent_account SET route_revision = -1")).rejects.toThrow(
        /check constraint/,
      );
      await expect(client.exec("UPDATE agent_account SET model_pin = ' '")).rejects.toThrow(
        /check constraint/,
      );
    });
  });

  test("agent identifiers preserve legacy reports and constrain all eight storage sites", async () => {
    await withPglite(join(tempHome(), "pglite"), async (client) => {
      const names = [
        ["agent_account", 2],
        ["agent_account_health", 5],
        ["agent_model_catalog", 1],
        ["agent_model_probe", 1],
        ["runner_login", 1],
        ["runner_agent_policy", 1],
        ["runner_execution_usage", 1],
        ["agent_session_snapshot", 2],
      ] as const;
      const nullable = new Set(["runner_execution_usage", "agent_session_snapshot"]);
      const agents = ["claude", "codex", "grok", "opencode"];
      for (const [name, index] of names) {
        await client.exec(
          `CREATE TABLE ${name} (agent text ${nullable.has(name) ? "" : "NOT NULL"} CONSTRAINT ${name}_check_${index} CHECK (agent IN ('claude','codex','grok','opencode'))); INSERT INTO ${name} VALUES ('claude'),('codex'),('grok'),('opencode')`,
        );
      }
      const migration = await Bun.file(
        join(PG_MIGRATIONS_FOLDER, "0203_agent_identifiers.sql"),
      ).text();
      expect(migration).not.toContain("sample-agent");
      await client.exec(migration);
      for (const [name] of names) {
        await client.exec(`INSERT INTO ${name} VALUES ('sample-agent')`);
        expect((await client.query(`SELECT agent FROM ${name} ORDER BY agent`)).rows).toEqual(
          [...agents, "sample-agent"].map((agent) => ({ agent })),
        );
        for (const invalid of ["", "bad id", "a".repeat(65), "../other", "NotLowercase"]) {
          await expect(client.query(`INSERT INTO ${name} VALUES ($1)`, [invalid])).rejects.toThrow(
            /check constraint/,
          );
        }
        const insert = client.exec(`INSERT INTO ${name} VALUES (NULL)`);
        if (nullable.has(name)) await insert;
        else await expect(insert).rejects.toThrow(/null value/);
      }
    });
  });

  test("sign-in IDs keep a Google plan and an account without a recorded method", async () => {
    await withPglite(join(tempHome(), "pglite"), async (client) => {
      await client.exec(
        "CREATE TABLE agent_account (sign_in_method text CONSTRAINT agent_account_sign_in_method_check CHECK (sign_in_method IN ('google-ai-plan'))); INSERT INTO agent_account VALUES ('google-ai-plan'),(NULL)",
      );
      await client.exec(
        await Bun.file(join(PG_MIGRATIONS_FOLDER, "0193_agent_sign_in_ids.sql")).text(),
      );
      expect(
        (await client.query("SELECT sign_in_method FROM agent_account ORDER BY sign_in_method"))
          .rows,
      ).toEqual([{ sign_in_method: "google-ai-plan" }, { sign_in_method: null }]);
      await client.exec("INSERT INTO agent_account VALUES ('setup-token')");
      await expect(client.exec("INSERT INTO agent_account VALUES ('bad id')")).rejects.toThrow();
    });
  });

  test("the billing backfill classifies account rows and restores subscription cost totals", async () => {
    const pgliteDir = join(tempHome(), "pglite");
    const { close } = await openPawsStore({ url: null, pgliteDir });
    await close();

    await withPglite(pgliteDir, async (client) => {
      const store = postgresDb(drizzle({ client, schema: pgSchema }));
      const workspaces = ["subscriptions", "mixed"];
      const accounts = [
        ["sub", "subscriptions", "subscription", 0],
        ["api", "mixed", "api_key", 0],
        ["extra", "mixed", "subscription", 1],
      ] as const;
      const turns = [
        ["subscriptions", "sub", null, "included"],
        ["subscriptions", "sub", "extra_usage", "included"],
        ["mixed", "api", null, "pay_per_use"],
        ["mixed", "extra", "extra_usage", "extra_usage"],
        ["mixed", "missing", null, null],
        ["mixed", null, null, null],
      ] as const;
      await seed(
        store,
        (q) =>
          q.orm
            .insert(q.t.workspace)
            .values(
              workspaces.map((id) => ({ id, linearOrganizationId: id, name: id, createdAt: 0 })),
            ),
        (q) =>
          q.orm.insert(q.t.agentAccount).values(
            accounts.map(([id, workspaceId, auth, extraUsage]) => ({
              id,
              workspaceId,
              auth,
              extraUsage,
              agent: "claude",
              label: id,
              createdAt: 0,
              updatedAt: 0,
            })),
          ),
        (q) =>
          q.orm.insert(q.t.agentUsage).values(
            turns.map(([workspaceId, accountId, billing], index) => ({
              id: `billing-${index}`,
              commandId: `billing-${index}`,
              workspaceId,
              accountId,
              billing,
              agent: "claude",
              costMicros: 10n,
              currency: "USD",
              reported: true,
              observedAt: 0,
            })),
          ),
      );
      const costs = async () => {
        const rows = await store.run((q) =>
          aggregateAgentCostsSteps(q, {
            workspaceId: "subscriptions",
            from: "1970-01-01",
            to: "1970-01-01",
            group: "kind",
            filters: {},
          }),
        );
        return rows.find((row) => row.total);
      };
      expect(await costs()).toMatchObject({
        micros: 20,
        includedMicros: 0,
        paidMicros: 10,
        unknownMicros: 10,
      });

      const migration = join(PG_MIGRATIONS_FOLDER, "0116_agent_usage_billing_backfill.sql");
      await client.exec(await Bun.file(migration).text());

      const rows = await store.run((q) =>
        q.all(
          q.orm
            .select({ billing: q.t.agentUsage.billing })
            .from(q.t.agentUsage)
            .orderBy(asc(q.t.agentUsage.id)),
        ),
      );
      expect(rows.map((row) => row.billing)).toEqual(turns.map((turn) => turn[3]));
      expect(await costs()).toMatchObject({
        micros: 20,
        includedMicros: 20,
        paidMicros: 0,
        unknownMicros: 0,
      });
    });
  });

  test("the delivery backfill finishes only pending deliveries for terminal items", async () => {
    const pgliteDir = join(tempHome(), "pglite");
    const { store, close } = await openPawsStore({ url: null, pgliteDir });
    try {
      for (const [id, event] of [
        ["stale", "cancel"],
        ["live", "dispatched"],
      ] as const) {
        await insertQueuedItem(store, { id });
        await applyWorkItemEvent(store, id, event);
        await enqueueJob(store, {
          queue: "core.command.deliver:old-owner",
          payload: { command: { type: "stop", itemId: id, source: "linear", requestedAt: 1 } },
          now: 1,
        });
      }
    } finally {
      await close();
    }
    await withPglite(pgliteDir, async (client) => {
      const migration = join(PG_MIGRATIONS_FOLDER, "0103_finish_stale_command_deliveries.sql");
      await client.exec(await Bun.file(migration).text());
      const result = await client.query(
        "SELECT status FROM job WHERE queue LIKE 'core.command.deliver%' ORDER BY id",
      );
      expect(result.rows).toEqual([{ status: "done" }, { status: "pending" }]);
    });
  });

  test("the turn-count backfill counts completed turns per item", async () => {
    const pgliteDir = join(tempHome(), "pglite");
    const { store, close } = await openPawsStore({ url: null, pgliteDir });
    try {
      for (const [id, turns] of [
        ["two", 2],
        ["one", 1],
        ["zero", 0],
      ] as const) {
        await insertQueuedItem(store, { id });
        for (let turn = 0; turn < turns; turn++) {
          if (turn > 0) await applyWorkItemEvent(store, id, "restart");
          await applyWorkItemEvent(store, id, "dispatched");
          await applyWorkItemEvent(store, id, "turn_ended");
        }
      }
      await applyWorkItemEvent(store, "zero", "dispatched");
    } finally {
      await close();
    }
    const migration = join(PG_MIGRATIONS_FOLDER, "0101_backfill_turn_count.sql");
    await withPglite(pgliteDir, async (client) => {
      await client.exec("UPDATE work_item SET turn_count = 0");
      await client.exec(await Bun.file(migration).text());
      const counts = await client.query("SELECT id, turn_count::int FROM work_item ORDER BY id");
      expect(counts.rows).toEqual([
        { id: "one", turn_count: 1 },
        { id: "two", turn_count: 2 },
        { id: "zero", turn_count: 0 },
      ]);
    });
  });

  test("migration and cancellation supersede only unfinished Closeout progress", async () => {
    const pgliteDir = join(tempHome(), "pglite");
    const identity = {
      taskId: "task",
      base: "base",
      head: "head",
      policyDigest: "policy",
      policyPath: null,
    };
    const opened = await openPawsStore({ url: null, pgliteDir });
    const db = opened.store;
    try {
      for (const id of ["active", "cancelled"]) {
        await insertQueuedItem(db, { id, now: 1 });
        await applyWorkItemEvent(db, id, "dispatched");
        await applyWorkItemEvent(db, id, "turn_ended");
      }
      await applyWorkItemEvent(db, "cancelled", "cancel");
      await ensureCloseoutProgress(db, "cancelled", identity, 1, false);
      await ensureCloseoutProgress(db, "active", identity, 1, false);
      await finishCloseoutProgress(
        db,
        "cancelled",
        { ...identity, head: "earlier" },
        "accepted",
        2,
      );
    } finally {
      await opened.close();
    }
    const migration = join(PG_MIGRATIONS_FOLDER, "0100_supersede_orphaned_closeout_progress.sql");
    await withPglite(pgliteDir, async (client) => {
      await client.exec(await Bun.file(migration).text());
    });
    const upgraded = await openPawsStore({ url: null, pgliteDir });
    try {
      const progress = (id: string, head = identity.head) =>
        getCloseoutProgress(upgraded.store, id, head);
      expect(await progress("cancelled")).toMatchObject({
        decision: "superseded",
        finishedAt: expect.any(Number),
      });
      expect(await progress("cancelled", "earlier")).toMatchObject({
        decision: "accepted",
        finishedAt: 2,
      });
      expect(await progress("active")).toMatchObject({ decision: null, finishedAt: null });
      await applyWorkItemEvent(upgraded.store, "active", "cancel", { now: 3 });
      expect(await progress("active")).toMatchObject({ decision: "superseded", finishedAt: 3 });
    } finally {
      await upgraded.close();
    }
  });

  test("a fresh database applies every migration and has every table", async () => {
    const pgliteDir = join(tempHome(), "pglite");
    const opened = await openPawsStore({ url: null, pgliteDir });
    await opened.close();
    await withPglite(pgliteDir, async (client) => {
      const applied = await client.query("SELECT hash FROM drizzle.__drizzle_migrations");
      expect(applied.rows).toEqual(MIGRATIONS.map(({ hash }) => ({ hash })));
      const tables = await client.query<{ table_name: string }>(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'",
      );
      const expected = Object.values(pgSchema)
        .filter((value) => is(value, PgTable))
        .map((table) => getTableName(table));
      expect(tables.rows.map((row) => row.table_name).sort()).toEqual(expected.sort());
      const triggers = await client.query<{ tgname: string }>(
        "SELECT tgname FROM pg_trigger WHERE tgrelid = 'work_item'::regclass AND NOT tgisinternal ORDER BY tgname",
      );
      expect(triggers.rows.map((row) => row.tgname)).toEqual([
        "runner_setup_hold_ends",
        "runner_setup_resume_ends",
        "work_item_paws_session_on_bind",
        "work_item_paws_session_on_insert",
        "work_item_status_added",
        "work_item_status_changed",
      ]);
      const jobTriggers = await client.query<{ tgname: string }>(
        "SELECT tgname FROM pg_trigger WHERE tgrelid = 'job'::regclass AND NOT tgisinternal",
      );
      expect(jobTriggers.rows.map((row) => row.tgname)).toEqual(["job_ready_notifies"]);
      const sequence = await client.query("SELECT nextval('job_activation_seq') AS n");
      expect(sequence.rows).toHaveLength(1);
      const equal = await client.query("SELECT 'Org/Repo'::citext = 'org/repo' AS equal");
      expect(equal.rows).toEqual([{ equal: true }]);
    });
  }, 30_000);

  test("the Postgres schema has no change without a migration", () => {
    const shipped = readdirSync(PG_MIGRATIONS_FOLDER).filter((name) => name.endsWith(".sql"));
    expect(drizzleKit(tempHome())).toEqual(shipped.sort());
  }, 60_000);

  for (const [name, createdAt, message] of [
    ["an older", BASELINE.folderMillis - 1, OLDER],
    ["a newer", BASELINE.folderMillis + 1, NEWER],
  ] as const)
    test(`a database from ${name} Paws is refused and left unchanged`, async () => {
      const home = await unknownDatabase(createdAt);
      const before = await contents(home);
      expect(before.tables).toBe(0);

      const opening = openPawsStore({ url: null, pgliteDir: join(home, "pglite") });
      await expect(opening).rejects.toBeInstanceOf(UnknownDatabaseError);
      await expect(opening).rejects.toThrow(message);

      const started = await spawnPaws(home);
      expect(started.code).toBe(1);
      expect(started.stderr.trim()).toBe(message);

      expect(await contents(home)).toEqual(before);
    }, 60_000);
});
