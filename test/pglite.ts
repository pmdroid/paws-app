import { PGlite } from "@electric-sql/pglite";
import { citext } from "@electric-sql/pglite/contrib/citext";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { afterAll } from "bun:test";
import { is, sql, type Logger, type SQL as Query } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { PgTable, getTableConfig } from "drizzle-orm/pg-core";
import { SQL } from "bun";
import { createHash, randomUUID } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  openPawsStore,
  openPostgres,
  PG_MIGRATIONS_FOLDER,
  pgSchema,
  postgresDb,
  type Db,
  type PgliteDb,
  type PostgresDb,
} from "../src/db";

const PGLITE_PACKAGE = Bun.resolveSync("@electric-sql/pglite/package.json", import.meta.dir);

const CACHE = join(dirname(PGLITE_PACKAGE), "..", "..", ".cache");

const JOURNAL = readFileSync(join(PG_MIGRATIONS_FOLDER, "meta/_journal.json"));

const FINGERPRINT = createHash("sha256")
  .update(JOURNAL)
  .update(readFileSync(PGLITE_PACKAGE))
  .digest("hex")
  .slice(0, 16);

const TEMPLATE = join(CACHE, `paws-pglite-template-${FINGERPRINT}`);

const DUMP = join(CACHE, `paws-pglite-dump-v2-${FINGERPRINT}.tar`);

const OBJECTS_CACHE = join(CACHE, `paws-pglite-objects-${FINGERPRINT}.json`);

let cachedSchemaTables: string[] | undefined;

function schemaTables(): string[] {
  return (cachedSchemaTables ??= Object.values(pgSchema)
    .filter((value) => is(value, PgTable))
    .map((table) => getTableConfig(table as PgTable).name));
}

const QUOTED = (names: string[]) =>
  names.map((name) => `'${name.replaceAll("'", "''")}'`).join(", ");

type MigrationObjects = { triggers: string[]; functions: string[] };

let cachedMigrationObjects: MigrationObjects | undefined;

/**
 * The triggers and functions the migrations own. A test may create its own, which the reset
 * drops, but these must survive a reset or a reused store loses the NOTIFY and setup hooks.
 * Parsed lazily and cached on disk so normal test files never scan all migration SQL files.
 */
function migrationObjects(): MigrationObjects {
  if (cachedMigrationObjects !== undefined) return cachedMigrationObjects;
  if (existsSync(OBJECTS_CACHE)) {
    try {
      cachedMigrationObjects = JSON.parse(readFileSync(OBJECTS_CACHE, "utf8")) as MigrationObjects;
      return cachedMigrationObjects;
    } catch {
      // Rebuild cache if unreadable.
    }
  }
  const triggers = new Set<string>();
  const functions = new Set<string>();
  const journal = JSON.parse(JOURNAL.toString()) as { entries: { tag: string }[] };
  for (const { tag } of journal.entries) {
    const sqlText = readFileSync(join(PG_MIGRATIONS_FOLDER, `${tag}.sql`), "utf8");
    for (const match of sqlText.matchAll(
      /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+([A-Za-z_]\w*)/gi,
    ))
      functions.add(match[1]!);
    for (const match of sqlText.matchAll(/CREATE\s+TRIGGER\s+([A-Za-z_]\w*)/gi))
      triggers.add(match[1]!);
  }
  cachedMigrationObjects = { triggers: [...triggers], functions: [...functions] };
  try {
    mkdirSync(CACHE, { recursive: true });
    const temporary = `${OBJECTS_CACHE}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(cachedMigrationObjects));
    try {
      renameSync(temporary, OBJECTS_CACHE);
    } catch {
      rmSync(temporary, { force: true });
    }
  } catch {
    // Cache write is best-effort.
  }
  return cachedMigrationObjects;
}

const FAST_RESET_SETUP = `
CREATE SCHEMA IF NOT EXISTS _paws_test;
CREATE TABLE _paws_test.state (
  id int PRIMARY KEY CHECK (id = 1),
  ddl_dirty boolean NOT NULL DEFAULT false
);
INSERT INTO _paws_test.state (id, ddl_dirty) VALUES (1, false);
CREATE TABLE _paws_test.tables AS
  SELECT c.oid, c.relname::text AS name
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind = 'r';
CREATE TABLE _paws_test.seqs AS
  SELECT c.oid, c.relname::text AS name
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind = 'S';
CREATE FUNCTION _paws_test.mark_ddl() RETURNS event_trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE _paws_test.state SET ddl_dirty = true WHERE id = 1;
END $$;
CREATE FUNCTION _paws_test.fast_reset() RETURNS text[] LANGUAGE plpgsql AS $$
DECLARE
  is_ddl boolean;
  r record;
  cleaned text[] := ARRAY[]::text[];
  reset_seq boolean := false;
BEGIN
  SELECT ddl_dirty INTO is_ddl FROM _paws_test.state WHERE id = 1;
  IF COALESCE(is_ddl, true) THEN
    RETURN NULL;
  END IF;
  PERFORM pg_catalog.set_config('session_replication_role', 'replica', true);
  FOR r IN SELECT name FROM _paws_test.tables WHERE pg_catalog.pg_relation_size(oid) > 0 LOOP
    EXECUTE pg_catalog.format('DELETE FROM public.%I', r.name);
    cleaned := pg_catalog.array_append(cleaned, r.name);
  END LOOP;
  FOR r IN SELECT name FROM _paws_test.seqs WHERE pg_catalog.pg_sequence_last_value(oid) IS NOT NULL LOOP
    EXECUTE pg_catalog.format('ALTER SEQUENCE public.%I RESTART', r.name);
    reset_seq := true;
  END LOOP;
  IF reset_seq THEN
    UPDATE _paws_test.state SET ddl_dirty = false WHERE id = 1;
  END IF;
  PERFORM pg_catalog.set_config('session_replication_role', 'origin', true);
  RETURN cleaned;
END $$;
CREATE EVENT TRIGGER _paws_test_ddl_end ON ddl_command_end EXECUTE FUNCTION _paws_test.mark_ddl();
ALTER EVENT TRIGGER _paws_test_ddl_end ENABLE ALWAYS;
CREATE EVENT TRIGGER _paws_test_ddl_drop ON sql_drop EXECUTE FUNCTION _paws_test.mark_ddl();
ALTER EVENT TRIGGER _paws_test_ddl_drop ENABLE ALWAYS;
`;

/**
 * Empty a reused test database without rebuilding it. One transaction-owning block deletes
 * only the tables with rows, restarts their sequences, drops the objects a test created, and
 * leaves the session settings a test changed reset. Foreign keys are off for the deletes, so
 * the order of the tables does not matter.
 */
let resetScript: string | undefined;

function resetDatabaseScript(): string {
  if (resetScript !== undefined) return resetScript;
  const expected = QUOTED(schemaTables());
  const objects = migrationObjects();
  const migrationTriggers = QUOTED(objects.triggers);
  const migrationFunctions = QUOTED(objects.functions);
  resetScript = `DO $paws$
DECLARE r record;
BEGIN
  PERFORM set_config('session_replication_role', 'replica', true);
  FOR r IN SELECT t.tgname, c.relname FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE NOT t.tgisinternal AND n.nspname = 'public'
      AND t.tgname <> ALL (ARRAY[${migrationTriggers}]::text[])
  LOOP EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', r.tgname, r.relname); END LOOP;
  FOR r IN SELECT c.relname FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
      AND c.relname <> ALL (ARRAY[${expected}]::text[])
  LOOP EXECUTE format('DROP TABLE IF EXISTS %I CASCADE', r.relname); END LOOP;
  FOR r IN SELECT c.relname FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'v'
  LOOP EXECUTE format('DROP VIEW IF EXISTS %I CASCADE', r.relname); END LOOP;
  FOR r IN SELECT c.relname FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'm'
  LOOP EXECUTE format('DROP MATERIALIZED VIEW IF EXISTS %I CASCADE', r.relname); END LOOP;
  FOR r IN SELECT c.relname FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'S'
      AND NOT EXISTS (SELECT 1 FROM pg_depend d
        WHERE (d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype IN ('a', 'i'))
          OR (d.refclassid = 'pg_class'::regclass AND d.refobjid = c.oid))
  LOOP EXECUTE format('DROP SEQUENCE IF EXISTS %I CASCADE', r.relname); END LOOP;
  FOR r IN SELECT p.oid::regprocedure::text AS name FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname <> ALL (ARRAY[${migrationFunctions}]::text[])
      AND NOT EXISTS (SELECT 1 FROM pg_depend d
        WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
  LOOP EXECUTE 'DROP ROUTINE IF EXISTS ' || r.name || ' CASCADE'; END LOOP;
  FOR r IN SELECT c.oid::regclass::text AS name FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind = 'r' AND n.nspname = 'public' AND pg_relation_size(c.oid) > 0
  LOOP EXECUTE 'DELETE FROM ' || r.name; END LOOP;
  FOR r IN SELECT sequencename FROM pg_sequences
    WHERE schemaname = 'public' AND last_value IS NOT NULL
  LOOP EXECUTE format('ALTER SEQUENCE %I RESTART', r.sequencename); END LOOP;
  IF to_regclass('_paws_test.state') IS NOT NULL THEN
    UPDATE _paws_test.state SET ddl_dirty = false WHERE id = 1;
  END IF;
  PERFORM set_config('session_replication_role', 'origin', true);
END $paws$`;
  return resetScript;
}

type Execute = (text: string) => Promise<unknown>;
type Scan = (text: string) => Promise<Record<string, unknown>[]>;

/** A migrated store whose schema is still whole can be reset; one a test altered must be rebuilt. */
async function schemaIntact(scan: Scan): Promise<boolean> {
  const tables = schemaTables();
  const objects = migrationObjects();
  const [row] = await scan(`SELECT
    (SELECT count(DISTINCT c.relname) FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
        AND c.relname = ANY (ARRAY[${QUOTED(tables)}]::text[])) AS tables,
    (SELECT count(DISTINCT t.tgname) FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE NOT t.tgisinternal AND n.nspname = 'public'
        AND t.tgname = ANY (ARRAY[${QUOTED(objects.triggers)}]::text[])) AS triggers,
    (SELECT count(DISTINCT p.proname) FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.proname = ANY (ARRAY[${QUOTED(objects.functions)}]::text[])) AS functions`);
  return (
    Number(row?.tables) === tables.length &&
    Number(row?.triggers) === objects.triggers.length &&
    Number(row?.functions) === objects.functions.length
  );
}

async function resetConnection(
  exec: Execute,
  scan: Scan,
): Promise<{ ok: boolean; cleaned: string[] }> {
  try {
    await exec("ROLLBACK");
  } catch {
    // No transaction is the usual case; a failed transaction is cleared before the reset.
  }
  try {
    await exec("RESET ALL");
    try {
      const [fast] = await scan("SELECT _paws_test.fast_reset() AS cleaned");
      if (Array.isArray(fast?.cleaned)) return { ok: true, cleaned: fast.cleaned as string[] };
    } catch {
      // Fall back to full catalog scan when _paws_test is absent or altered.
    }
    if (!(await schemaIntact(scan))) return { ok: false, cleaned: [] };
    await exec(resetDatabaseScript());
    await exec("RESET ALL");
    return { ok: true, cleaned: [] };
  } catch {
    return { ok: false, cleaned: [] };
  }
}

let template: Promise<string> | undefined;

export function migratedTemplate(): Promise<string> {
  template ??= (async () => {
    if (existsSync(join(TEMPLATE, "PG_VERSION"))) return TEMPLATE;
    mkdirSync(CACHE, { recursive: true });
    const work = mkdtempSync(join(CACHE, "paws-pglite-build-"));
    const dir = join(work, "pglite");
    const client = new PGlite(dir, { extensions: { citext } });
    await migrate(drizzle({ client, schema: pgSchema }), {
      migrationsFolder: PG_MIGRATIONS_FOLDER,
    });
    await client.close();
    try {
      renameSync(dir, TEMPLATE);
    } catch (error) {
      if (!existsSync(join(TEMPLATE, "PG_VERSION"))) throw error;
    }
    rmSync(work, { recursive: true, force: true });
    return TEMPLATE;
  })();
  return template;
}

export async function copyMigratedPglite(dir: string): Promise<void> {
  cpSync(await migratedTemplate(), dir, { recursive: true });
}

let dump: Promise<Blob> | undefined;

/**
 * The migrated template as the tar PGlite loads at startup, with the _paws_test fast-reset
 * event triggers pre-installed. Writing it once to the cache turns every later worker's boot
 * into a fast read instead of a 1.3-2.3 s dump.
 */
function migratedDump(): Promise<Blob> {
  dump ??= (async () => {
    const cached = Bun.file(DUMP);
    if (await cached.exists()) return cached;
    const dir = join(mkdtempSync(join(tmpdir(), "paws-pglite-dump-")), "pglite");
    await copyMigratedPglite(dir);
    const client = await PGlite.create(dir, { extensions: { citext } });
    await client.exec(FAST_RESET_SETUP);
    const blob = await client.dumpDataDir("none");
    await client.close();
    rmSync(join(dir, ".."), { recursive: true, force: true });
    const temporary = `${DUMP}.${process.pid}.tmp`;
    await Bun.write(temporary, blob);
    renameSync(temporary, DUMP);
    return blob;
  })();
  return dump;
}

async function migratedClient(): Promise<PGlite> {
  return await PGlite.create({
    extensions: { citext },
    loadDataDir: await migratedDump(),
  });
}

export async function pgliteDb(
  options: {
    migrationsFolder?: string;
    migrated?: boolean;
    logger?: Logger;
  } = {},
): Promise<PgliteDb> {
  const { logger } = options;
  if (options.migrated !== false && options.migrationsFolder === undefined)
    return drizzle({
      client: await migratedClient(),
      schema: pgSchema,
      logger,
    });
  const client = new PGlite({ extensions: { citext } });
  const db = drizzle({ client, schema: pgSchema, logger });
  if (options.migrated !== false)
    await migrate(db, {
      migrationsFolder: options.migrationsFolder ?? PG_MIGRATIONS_FOLDER,
    });
  return db;
}

/** Rows of a raw query on either Postgres driver: PGlite returns `{ rows }`, Bun's SQL an array. */
export async function rows<T>(db: Db, query: Query): Promise<T[]> {
  const result = (await db.orm.execute(query)) as unknown as T[] | { rows: T[] };
  return Array.isArray(result) ? result : result.rows;
}

/** Rows of a raw statement with `?` placeholders, for tests that seed or read rows by hand. */
export function sqlRows<T = Record<string, unknown>>(
  db: Db,
  text: string,
  params: unknown[] = [],
): Promise<T[]> {
  const [first, ...rest] = text.split("?");
  const chunks = [sql.raw(first!)];
  rest.forEach((part, index) => chunks.push(sql`${params[index]}`, sql.raw(part)));
  return rows<T>(db, sql.join(chunks));
}

export async function sqlRun(db: Db, text: string, params: unknown[] = []): Promise<void> {
  await sqlRows(db, text, params);
}

const idlePglite: PgliteDb[] = [];
const pgliteDirtyResets = new WeakMap<PgliteDb, Map<string, number>>();
const VACUUM_AFTER_RESETS = 25;

let closingStores = false;
/** Only the test runner keeps idle stores; a fixture script must close its client to exit. */
let inTestRunner = false;

async function acquirePglite(): Promise<PgliteDb> {
  let pg = idlePglite.pop();
  if (pg !== undefined) {
    const result = await resetConnection(
      (text) => pg!.$client.exec(text),
      async (text) =>
        (await pg!.$client.query<Record<string, unknown>>(text)).rows as Record<string, unknown>[],
    );
    if (!result.ok) {
      await pg.$client.close().catch(() => {});
      pg = undefined;
    } else if (result.cleaned.length > 0) {
      let counts = pgliteDirtyResets.get(pg);
      if (counts === undefined) {
        counts = new Map();
        pgliteDirtyResets.set(pg, counts);
      }
      const due: string[] = [];
      for (const table of result.cleaned) {
        const next = (counts.get(table) ?? 0) + 1;
        if (next >= VACUUM_AFTER_RESETS) {
          due.push(table);
          counts.set(table, 0);
        } else {
          counts.set(table, next);
        }
      }
      if (due.length > 0) {
        const list = due.map((table) => `public."${table.replaceAll('"', '""')}"`).join(", ");
        await pg.$client.exec(`VACUUM ${list}`).catch(() => {});
      }
    }
  }
  return pg ?? (await pgliteDb());
}

/** A migrated store, reused with a reset between tests instead of rebuilt. */
export async function tempStore(
  env: Record<string, string | undefined> = process.env,
): Promise<{ db: Db; close(): Promise<void> }> {
  closingStores = false;
  const base = env.PAWS_TEST_DATABASE_URL;
  if (base) {
    const server = await serverPostgres(base, 1);
    return { db: server.store, close: server.close };
  }
  const store = await acquirePglite();
  let released = false;
  return {
    db: postgresDb(store),
    async close() {
      if (released) return;
      released = true;
      if (closingStores || !inTestRunner) await store.$client.close();
      else idlePglite.push(store);
    },
  };
}

try {
  afterAll(async () => {
    closingStores = true;
    for (const entry of idlePostgres.splice(0)) await entry.pg.$client.close().catch(() => {});
    for (const pg of idlePglite.splice(0)) await pg.$client.close().catch(() => {});
  });
  inTestRunner = true;
} catch {
  // Fixture processes import this module outside the test runner; they have no afterAll hooks.
}

const EXTENDED = new Set([..."PBDECH"].map((type) => type.charCodeAt(0)));

function syncedSession(client: PGlite): PGlite {
  let unsynced = false;
  return new Proxy(client, {
    get(target, property) {
      if (property === "isInTransaction") return () => unsynced || target.isInTransaction();
      if (property === "execProtocolRawStream")
        return (message: Uint8Array, options: Parameters<PGlite["execProtocolRawStream"]>[1]) => {
          unsynced = EXTENDED.has(message[0]!);
          return target.execProtocolRawStream(message, options);
        };
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

type TestPostgres = { url: string; store: Db; close(): Promise<void> };

function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

async function onServer<T>(base: string, work: (admin: SQL) => Promise<T>): Promise<T> {
  const admin = new SQL({ url: base, max: 1 });
  try {
    return await work(admin);
  } finally {
    await admin.close();
  }
}

const exists = async (admin: SQL, name: string) =>
  (await admin`SELECT 1 FROM pg_database WHERE datname = ${name}`).length > 0;

const uniqueName = (prefix: string) => `${prefix}_${randomUUID().replaceAll("-", "")}`;

const SERVER_FINGERPRINT = createHash("sha256")
  .update("v2:")
  .update(JOURNAL)
  .digest("hex")
  .slice(0, 16);
const APPLICATION_NAME = `paws-test-${process.pid}`;

let serverTemplate: Promise<string> | undefined;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Databases whose worker has exited; a live worker keeps its connections open. */
async function removeAbandonedDatabases(admin: SQL): Promise<void> {
  const abandoned = await admin<{ datname: string }[]>`
    SELECT d.datname FROM pg_database d
    WHERE d.datname LIKE 'paws_test_%'
      AND NOT EXISTS (SELECT 1 FROM pg_stat_activity a WHERE a.datname = d.datname)
  `;
  for (const { datname } of abandoned) {
    const pid = Number(datname.split("_")[3]);
    if (!Number.isSafeInteger(pid) || alive(pid)) continue;
    await admin.unsafe(`DROP DATABASE IF EXISTS "${datname}" WITH (FORCE)`);
  }
}

function migratedServerTemplate(base: string): Promise<string> {
  serverTemplate ??= onServer(base, async (admin) => {
    // A previous file in this worker may have left a connection behind.
    await admin`SELECT pg_terminate_backend(pid) FROM pg_stat_activity
      WHERE application_name = ${APPLICATION_NAME} AND pid <> pg_backend_pid()`;
    await removeAbandonedDatabases(admin);
    const name = `paws_template_${SERVER_FINGERPRINT}`;
    if (await exists(admin, name)) return name;
    const build = uniqueName("paws_build");
    await admin.unsafe(`CREATE DATABASE ${build}`);
    const buildUrl = databaseUrl(base, build);
    const migrated = await openPawsStore({
      url: buildUrl,
      pgliteDir: "",
    });
    await migrated.close();
    await onServer(buildUrl, async (dbAdmin) => {
      try {
        await dbAdmin.unsafe(FAST_RESET_SETUP);
      } catch {
        // Non-superuser Postgres roles cannot install event triggers; slow reset remains the fallback.
      }
    });
    try {
      await admin.unsafe(`ALTER DATABASE ${build} RENAME TO ${name}`);
    } catch (error) {
      await admin.unsafe(`DROP DATABASE ${build} WITH (FORCE)`);
      if (!(await exists(admin, name))) throw error;
    }
    return name;
  });
  return serverTemplate;
}

type PooledPostgres = { name: string; url: string; pg: PostgresDb; store: Db; max?: number };

function openPool(base: string, name: string, max?: number): PooledPostgres {
  const url = new URL(databaseUrl(base, name));
  if (max !== undefined) url.searchParams.set("max", String(max));
  url.searchParams.set("application_name", APPLICATION_NAME);
  const pg = openPostgres(url.toString());
  return { name, url: url.toString(), pg, store: postgresDb(pg), max };
}

const idlePostgres: PooledPostgres[] = [];
let nextSlot = 0;

/** Reset a pooled database, rebuilding it from the template when a test left its schema altered. */
async function resetPooled(
  base: string,
  pooled: PooledPostgres,
  max?: number,
): Promise<PooledPostgres> {
  const result = await resetConnection(
    (text) => pooled.pg.$client.unsafe(text),
    async (text) => (await pooled.pg.$client.unsafe(text)) as Record<string, unknown>[],
  );
  // A fresh store, so nothing a module cached per store (such as merge queue answers) carries over.
  if (result.ok) return { ...pooled, store: postgresDb(pooled.pg) };
  const name = pooled.name;
  await pooled.pg.$client.close().catch(() => {});
  const source = await migratedServerTemplate(base);
  await onServer(base, async (admin) => {
    await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin.unsafe(`CREATE DATABASE "${name}" TEMPLATE "${source}"`);
  });
  return openPool(base, name, max);
}

/**
 * A migrated database on the test server. Each worker clones one per concurrent store the
 * first time it needs it, then reuses it by a stable name and resets it before every test.
 */
export async function serverPostgres(base: string, max?: number): Promise<TestPostgres> {
  closingStores = false;
  const idle = idlePostgres.findLastIndex((candidate) => candidate.max === max);
  let entry = idle === -1 ? undefined : idlePostgres.splice(idle, 1)[0];
  if (entry !== undefined) {
    entry = await resetPooled(base, entry, max);
  } else {
    const source = await migratedServerTemplate(base);
    const name = `paws_test_${SERVER_FINGERPRINT}_${process.pid}_${++nextSlot}`;
    let created = false;
    await onServer(base, async (admin) => {
      if (!(await exists(admin, name))) {
        await admin.unsafe(`CREATE DATABASE "${name}" TEMPLATE "${source}"`);
        created = true;
      }
    });
    entry = openPool(base, name, max);
    // A previous file in this process may have used the same slot and left it dirty.
    if (!created) entry = await resetPooled(base, entry, max);
  }
  const pooled = entry;
  let released = false;
  return {
    url: pooled.url,
    store: pooled.store,
    async close() {
      if (released) return;
      released = true;
      if (closingStores || !inTestRunner) await pooled.pg.$client.close();
      else idlePostgres.push(pooled);
    },
  };
}

export async function pgliteServer(
  env: Record<string, string | undefined> = process.env,
  options: { maxConnections?: number } = {},
): Promise<TestPostgres> {
  closingStores = false;
  const base = env.PAWS_TEST_DATABASE_URL;
  if (base) return await serverPostgres(base);
  const pg = await acquirePglite();
  const server = new PGLiteSocketServer({
    db: syncedSession(pg.$client),
    host: "127.0.0.1",
    port: 0,
    maxConnections: options.maxConnections ?? 8,
  });
  await server.start();
  const url = `postgres://postgres@${server.getServerConn()}/postgres?max=1&prepare=false`;
  const database = openPostgres(url);
  let released = false;
  return {
    url,
    store: postgresDb(database),
    async close() {
      if (released) return;
      released = true;
      await database.$client.close().catch(() => {});
      await server.stop();
      if (closingStores || !inTestRunner) await pg.$client.close();
      else idlePglite.push(pg);
    },
  };
}
