import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { GOOGLE_AI_PLAN, GOOGLE_AI_PLAN_FILE } from "./sign-in-files";

const MIGRATE_MS = 120_000;
const CURRENT = `SELECT id, value, time_created FROM credential WHERE integration_id = ?
  ORDER BY active DESC, time_created DESC, id DESC LIMIT 1`;

export function readOpenCodeCredential(file: string): string {
  const value = readFileSync(file, "utf8");
  const parsed = JSON.parse(value) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new Error("OpenCode credential is not an object");
  return value;
}

export function readGoogleAiPlanCredential(file: string): string {
  const parsed = JSON.parse(readOpenCodeCredential(file)) as Record<string, unknown>;
  if (parsed.type !== "oauth" || typeof parsed.access !== "string")
    throw new Error("Google AI plan credential is not an OAuth credential");
  const { type, access, refresh, expires, metadata } = parsed;
  return JSON.stringify({
    type,
    methodID: "google",
    refresh: typeof refresh === "string" ? refresh : "",
    access,
    expires: Math.max(0, Math.trunc(Number(expires) || 0)),
    ...(metadata === undefined ? {} : { metadata }),
  });
}

export function writeOpenCodeCredential(
  database: string,
  value: string,
  integration: "opencode" | typeof GOOGLE_AI_PLAN = "opencode",
): void {
  const db = new Database(database, { readwrite: true });
  db.run("PRAGMA busy_timeout = 5000");
  try {
    db.transaction(() => {
      const kept = db
        .query<{ id: string; time_created: number }, [string]>(CURRENT)
        .get(integration);
      const now = Date.now();
      db.run("DELETE FROM credential WHERE integration_id IN ('opencode', ?)", [integration]);
      db.run(
        `INSERT INTO credential (id, integration_id, label, value, active, time_created, time_updated)
         VALUES (?, ?, 'OAuth', ?, 1, ?, ?)`,
        [
          kept?.id ?? `cred_${randomUUID().replaceAll("-", "")}`,
          integration,
          value,
          kept?.time_created ?? now,
          now,
        ],
      );
    })();
  } finally {
    db.close();
  }
}

async function main(argv: readonly string[]): Promise<number> {
  const [credential, database, cwd, command, ...args] = argv;
  if (!credential || !database || !cwd || !command) return 2;
  if (existsSync(credential)) {
    const google = credential.endsWith(`/${GOOGLE_AI_PLAN_FILE}`);
    const value = google
      ? readGoogleAiPlanCredential(credential)
      : readOpenCodeCredential(credential);
    await Bun.spawn([command, "auth", "list", "--standalone"], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      timeout: MIGRATE_MS,
    }).exited;
    if (!existsSync(database)) throw new Error("OpenCode did not create its turn database");
    writeOpenCodeCredential(database, value, google ? GOOGLE_AI_PLAN : "opencode");
  }
  const child = Bun.spawn([command, ...args], { cwd, stdio: ["inherit", "inherit", "inherit"] });
  await child.exited;
  return child.exitCode ?? 1;
}

// Why: Paws bundles this file through `runner.ts`, and its binary can't start with a top-level `await` in it.
if (import.meta.main)
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(error);
      process.exit(1);
    },
  );
