import { spawnSync } from "node:child_process";
import { SQL } from "bun";
import { join } from "node:path";

export const TEST_DATABASE_URL = "postgres://postgres:postgres@127.0.0.1:5432/postgres";

const root = join(import.meta.dir, "..");

export async function databaseAccepts(url: string): Promise<boolean> {
  const sql = new SQL({ url, max: 1 });
  const query = sql`SELECT 1`.then(
    () => true,
    () => false,
  );
  const timeout = new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1_000));
  try {
    return await Promise.race([query, timeout]);
  } finally {
    await sql.close();
  }
}

async function main(): Promise<number> {
  const url = process.env.PAWS_TEST_DATABASE_URL || TEST_DATABASE_URL;
  if (!(await databaseAccepts(url))) {
    const up = spawnSync("docker", ["compose", "up", "-d", "--wait", "postgres"], {
      cwd: root,
      stdio: "inherit",
    });
    if (up.error) {
      console.error(`Could not start Postgres with docker compose: ${up.error.message}`);
      return 1;
    }
    if ((up.status ?? 1) !== 0) return up.status ?? 1;
    if (!(await databaseAccepts(url))) {
      console.error(`Postgres did not accept connections at ${url}`);
      return 1;
    }
  }
  const child = spawnSync(
    process.execPath,
    ["test", "--parallel=4", "--timeout=20000", "--no-orphans", ...process.argv.slice(2)],
    { cwd: root, stdio: "inherit", env: { ...process.env, PAWS_TEST_DATABASE_URL: url } },
  );
  return child.status ?? 1;
}

if (import.meta.main) process.exit(await main());
