import { assetPath, compiled } from "../assets";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { linkSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { citext } from "@electric-sql/pglite/contrib/citext";
async function pgliteOptions() {
  if (!compiled()) return { extensions: { citext } };
  const pgliteAssets = assetPath("node_modules/@electric-sql/pglite/dist");
  return {
    extensions: {
      citext: {
        name: "citext",
        setup: async () => ({ bundlePath: pathToFileURL(`${pgliteAssets}/citext.tar.gz`) }),
      },
    },
    pgliteWasmModule: await WebAssembly.compile(
      await Bun.file(`${pgliteAssets}/pglite.wasm`).arrayBuffer(),
    ),
    initdbWasmModule: await WebAssembly.compile(
      await Bun.file(`${pgliteAssets}/initdb.wasm`).arrayBuffer(),
    ),
    fsBundle: Bun.file(`${pgliteAssets}/pglite.data`),
  };
}
import { SQL } from "bun";
import { sql } from "drizzle-orm";
import { drizzle, type BunSQLDatabase } from "drizzle-orm/bun-sql";
import { migrate } from "drizzle-orm/bun-sql/migrator";
import { drizzle as drizzlePglite, type PgliteDatabase } from "drizzle-orm/pglite";
import { migrate as migratePglite } from "drizzle-orm/pglite/migrator";
import { PG_MIGRATIONS_FOLDER } from "./migrate";
import * as pgSchema from "./schema-pg";
import { refuseOlderDatabase } from "./db-check";
import { postgresDb, type Db } from "./db";

let runtimeOptions: ReturnType<typeof pgliteOptions> | undefined;

export type PostgresDb = BunSQLDatabase<typeof pgSchema> & { $client: SQL };

export type PgliteDb = PgliteDatabase<typeof pgSchema> & { $client: PGlite };

/* Invariant: Several control planes may start at once. One updates the database, the others wait and find it done.
 * Why: After an error the caller closes the connections, which gives the lock back. */
async function migratePostgres({ $client }: PostgresDb): Promise<void> {
  const client = await $client.reserve();
  const db = drizzle({ client, schema: pgSchema });
  const key = sql`hashtextextended(${"migrations"}, 0)`;
  try {
    await db.execute(sql`SELECT pg_advisory_lock(${key})`);
    await refuseOlderDatabase(db);
    await migrate(db, { migrationsFolder: PG_MIGRATIONS_FOLDER });
    await db.execute(sql`SELECT pg_advisory_unlock(${key})`);
  } finally {
    client.release();
  }
}

async function migrateOwnPglite(db: PgliteDb): Promise<void> {
  await refuseOlderDatabase(db);
  await migratePglite(db, { migrationsFolder: PG_MIGRATIONS_FOLDER });
}

export function openPostgres(url: string): PostgresDb {
  const connectionUrl = new URL(url);
  const { searchParams } = connectionUrl;
  const max = Number(searchParams.get("max") ?? 10);
  const maxLifetime = Number(searchParams.get("maxLifetime") ?? 1800);
  searchParams.delete("max");
  searchParams.delete("maxLifetime");
  const client = new SQL({
    url: connectionUrl.href,
    max,
    idleTimeout: 30,
    connectionTimeout: 10,
    maxLifetime,
    connection: { jit: "off" },
  });
  return drizzle({ client, schema: pgSchema });
}

export class PgliteInUseError extends Error {
  constructor(
    readonly dir: string,
    readonly pid: number,
  ) {
    super(`PGlite ${dir} is in use by process ${pid}`);
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

const heldLocks = new Set<string>();

function stale(pid: number, path: string): boolean {
  return pid > 0 && (pid === process.pid ? !heldLocks.has(path) : !alive(pid));
}

function linked(written: string, path: string): boolean {
  try {
    linkSync(written, path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return false;
  }
}

function holderOf(path: string): number | null {
  try {
    return Number(readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return null;
  }
}

function removeStale(dir: string, path: string, holder: number, written: string): void {
  const claim = `${path}.claim`;
  if (!linked(written, claim)) {
    const claimant = holderOf(claim);
    if (claimant === null || !stale(claimant, claim))
      throw new PgliteInUseError(dir, claimant ?? holder);
    removeStale(dir, claim, claimant, written);
    if (!linked(written, claim)) throw new PgliteInUseError(dir, holder);
  }
  try {
    const current = holderOf(path);
    if (current !== null && current !== holder) throw new PgliteInUseError(dir, current);
    rmSync(path, { force: true });
  } finally {
    rmSync(claim, { force: true });
  }
}

function lockPglite(dir: string): () => void {
  const lock = resolve(`${dir}.lock`);
  const written = `${lock}.${process.pid}`;
  writeFileSync(written, String(process.pid), { mode: 0o600 });
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (linked(written, lock)) {
        heldLocks.add(lock);
        return () => {
          heldLocks.delete(lock);
          rmSync(lock, { force: true });
        };
      }
      const holder = holderOf(lock);
      if (holder === null) continue;
      if (!stale(holder, lock)) throw new PgliteInUseError(dir, holder);
      removeStale(dir, lock, holder, written);
    }
    throw new PgliteInUseError(dir, holderOf(lock) ?? 0);
  } finally {
    rmSync(written, { force: true });
  }
}

export async function openPglite(dir: string): Promise<PgliteDb> {
  const client = new PGlite(dir, await (runtimeOptions ??= pgliteOptions()));
  const db = drizzlePglite({ client, schema: pgSchema });
  try {
    await migrateOwnPglite(db);
  } catch (error) {
    await client.close();
    throw error;
  }
  return db;
}

export type PawsStore = { store: Db; close(): Promise<void> };

export async function openPawsStore(input: {
  url: string | null;
  pgliteDir: string;
}): Promise<PawsStore> {
  if (input.url === null) {
    const release = lockPglite(input.pgliteDir);
    try {
      const pg = await openPglite(input.pgliteDir);
      return { store: postgresDb(pg), close: () => pg.$client.close().finally(release) };
    } catch (error) {
      release();
      throw error;
    }
  }
  const db = openPostgres(input.url);
  try {
    await migratePostgres(db);
  } catch (error) {
    await db.$client.close();
    throw error;
  }
  return { store: postgresDb(db), close: () => db.$client.close() };
}
