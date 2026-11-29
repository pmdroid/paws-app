import { assetPath, compiled } from "../assets";
import { pathToFileURL } from "node:url";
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
import { drizzle, type BunSQLDatabase } from "drizzle-orm/bun-sql";
import { migrate } from "drizzle-orm/bun-sql/migrator";
import { drizzle as drizzlePglite, type PgliteDatabase } from "drizzle-orm/pglite";
import { migrate as migratePglite } from "drizzle-orm/pglite/migrator";
import { PG_MIGRATIONS_FOLDER } from "./migrate";
import * as pgSchema from "./schema-pg";
import { refuseOlderDatabase } from "./db-check";
import { postgresDb, type PgDb } from "./db";

let runtimeOptions: ReturnType<typeof pgliteOptions> | undefined;

export type PostgresDb = BunSQLDatabase<typeof pgSchema> & { $client: SQL };

export type PgliteDb = PgliteDatabase<typeof pgSchema> & { $client: PGlite };

async function migratePostgres(db: PostgresDb): Promise<void> {
  await refuseOlderDatabase(db);
  await migrate(db, { migrationsFolder: PG_MIGRATIONS_FOLDER });
}

async function migrateOwnPglite(db: PgliteDb): Promise<void> {
  await refuseOlderDatabase(db);
  await migratePglite(db, { migrationsFolder: PG_MIGRATIONS_FOLDER });
}

export function openPostgres(url: string): PostgresDb {
  const max = Number(new URL(url).searchParams.get("max") ?? 10);
  const client = new SQL({ url, max, idleTimeout: 30, connectionTimeout: 10, maxLifetime: 0 });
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

function removeStaleLock(dir: string, lock: string, holder: number): void {
  const claim = `${lock}.${holder}.stale`;
  try {
    linkSync(lock, claim);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new PgliteInUseError(dir, holder);
    throw error;
  }
  try {
    const claimed = readFileSync(claim, "utf8");
    if (claimed !== String(holder)) throw new PgliteInUseError(dir, Number(claimed));
    rmSync(lock, { force: true });
  } finally {
    rmSync(claim, { force: true });
  }
}

function lockPglite(dir: string): () => void {
  const lock = `${dir}.lock`;
  const written = `${lock}.${process.pid}`;
  writeFileSync(written, String(process.pid), { mode: 0o600 });
  try {
    for (let attempt = 0; ; attempt += 1) {
      try {
        linkSync(written, lock);
        return () => rmSync(lock, { force: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      const holder = Number(readFileSync(lock, "utf8"));
      if (attempt > 0 || !(holder > 0) || (holder !== process.pid && alive(holder)))
        throw new PgliteInUseError(dir, holder);
      removeStaleLock(dir, lock, holder);
    }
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

export type PawsStore = { store: PgDb; close(): Promise<void> };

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
