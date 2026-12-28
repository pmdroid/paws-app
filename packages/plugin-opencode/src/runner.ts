import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { GOOGLE_AI_PLAN, GOOGLE_AI_PLAN_FILE, OPENCODE_CREDENTIAL_FILE } from "./sign-in-files";
import {
  readGoogleAiPlanCredential,
  readOpenCodeCredential,
  writeOpenCodeCredential,
} from "./turn";

export const OPENCODE_DATABASE = ".local/share/opencode/opencode.db";
const MIGRATE_MS = 120_000;
const CURRENT = `SELECT id, value, time_created FROM credential WHERE integration_id = ?
  ORDER BY active DESC, time_created DESC, id DESC LIMIT 1`;

type Row = { value: string };

export const GOOGLE_AI_PLAN_TOO_OLD = "OpenCode v2.5.0 or newer is needed for the Google AI plan";
const ALLOWANCE =
  /You've reached your monthly .+? allowance in third-party apps\.(?: It resets in ((?:\d+[dhm] ?)+)\.)?/;
const MINUTES = { d: 1440, h: 60, m: 1 } as const;

type SpentLimit = { window: string; usedPercent: number; resetsAt: number | null };

function usesPlan(home: string): boolean {
  return existsSync(join(home, GOOGLE_AI_PLAN_FILE));
}

/* Why: The runner removes the sign-in before it reads the result of a turn, so it asks before the turn. */
export function openCodeTurn(home: string) {
  const plan = usesPlan(home);
  return {
    model: (model: string | null) =>
      model === null || !plan ? model : `${GOOGLE_AI_PLAN}/${model.split("/").at(-1)}`,
    // Why: OpenCode reports a spent plan only as the text of a failed turn.
    spentLimit: (text: string | undefined, now: number) => (plan ? planLimit(text, now) : null),
  };
}

function planLimit(text: string | undefined, now: number): SpentLimit | null {
  const match = ALLOWANCE.exec(text ?? "");
  if (!match) return null;
  const minutes = [...(match[1] ?? "").matchAll(/(\d+)([dhm])/g)].reduce(
    (sum, part) => sum + Number(part[1]) * MINUTES[part[2] as keyof typeof MINUTES],
    0,
  );
  return {
    window: "monthly allowance",
    usedPercent: 100,
    resetsAt: minutes > 0 ? now + minutes * 60_000 : null,
  };
}

export async function readOpenCodeVersion(
  command: string,
  env?: Record<string, string | undefined>,
): Promise<string | null> {
  const child = Bun.spawn([command, "--version"], {
    ...(env ? { env } : {}),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    timeout: 30_000,
  });
  const [output] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return /\d+\.\d+\.\d+/.exec(output)?.[0] ?? null;
}

function open(databaseHome: string): Database {
  const db = new Database(join(databaseHome, OPENCODE_DATABASE), { readonly: true });
  db.run("PRAGMA busy_timeout = 5000");
  return db;
}

export async function placeOpenCodeCredential(
  home: string,
  agent: string,
  migrate: () => Promise<void>,
  version: () => Promise<string | null> = async () => null,
  databaseHome = home,
): Promise<boolean> {
  if (agent !== "opencode") return false;
  if (usesPlan(home)) {
    const installed = await version();
    if (!installed || Bun.semver.order(installed, "2.5.0") < 0)
      throw new Error(GOOGLE_AI_PLAN_TOO_OLD);
    const value = readGoogleAiPlanCredential(join(home, GOOGLE_AI_PLAN_FILE));
    if (!existsSync(join(databaseHome, OPENCODE_DATABASE))) await migrate();
    if (!existsSync(join(databaseHome, OPENCODE_DATABASE)))
      throw new Error("OpenCode did not create its database");
    writeOpenCodeCredential(join(databaseHome, OPENCODE_DATABASE), value, GOOGLE_AI_PLAN);
    return true;
  }
  const file = join(home, OPENCODE_CREDENTIAL_FILE);
  if (!existsSync(file)) return false;
  const value = readOpenCodeCredential(file);
  if (!existsSync(join(databaseHome, OPENCODE_DATABASE))) await migrate();
  if (!existsSync(join(databaseHome, OPENCODE_DATABASE)))
    throw new Error("OpenCode did not create its database");
  writeOpenCodeCredential(join(databaseHome, OPENCODE_DATABASE), value);
  return true;
}

const FOLLOW_MS = 30_000;

/* Why: Paws can renew only a sign-in without its refresh token. Any other one stays as OpenCode has it. */
function accessExpiry(raw: string): number | null {
  const { type, refresh, expires } = JSON.parse(raw) as Record<string, unknown>;
  if (type !== "oauth" || refresh !== "") return null;
  if (!Number.isFinite(expires)) throw new Error("Missing access token expiry");
  return expires as number;
}

/* Why: Paws renews an access-only sign-in in the account home ten minutes before it ends. OpenCode
 * reads its database again five minutes before, so the turn needs the new one there by then.
 */
export function followOpenCodeRenewals(
  home: string,
  databaseHome: string,
  onError: (error: Error) => void,
  schedule: (check: () => void) => () => void = (check) => {
    const timer = setInterval(check, FOLLOW_MS);
    return () => clearInterval(timer);
  },
): () => void {
  let applied: string | null = null;
  let failed = false;
  return schedule(() => {
    try {
      const plan = usesPlan(home);
      const path = plan ? GOOGLE_AI_PLAN_FILE : OPENCODE_CREDENTIAL_FILE;
      const file = join(home, path);
      if (!existsSync(file)) return;
      const raw = readOpenCodeCredential(file);
      if (raw === applied) return;
      const expiry = accessExpiry(raw);
      const integration = plan ? GOOGLE_AI_PLAN : "opencode";
      const current = currentOpenCodeCredential(databaseHome, integration);
      // Invariant: A removed sign-in or a newer one stays as it is.
      if (expiry !== null && current && expiry > (Number(JSON.parse(current).expires) || 0))
        writeOpenCodeCredential(
          join(databaseHome, OPENCODE_DATABASE),
          plan ? readGoogleAiPlanCredential(file) : raw,
          integration,
        );
      applied = raw;
      failed = false;
    } catch {
      // Security: JSON errors may quote bytes of the sign-in.
      if (!failed) onError(new Error("A renewed OpenCode sign-in could not reach the turn"));
      failed = true;
    }
  });
}

function currentOpenCodeCredential(home: string, integration = "opencode") {
  const db = open(home);
  let current: string | undefined;
  try {
    current = db.query<Row, [string]>(CURRENT).get(integration)?.value;
  } finally {
    db.close();
  }
  return current;
}

export async function migrateOpenCodeDatabase(
  command: string,
  home: string,
  env: Record<string, string | undefined>,
): Promise<void> {
  const child = Bun.spawn([command, "auth", "list", "--standalone"], {
    cwd: home,
    env,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    timeout: MIGRATE_MS,
  });
  if ((await child.exited) !== 0 && env.OPENCODE_DB)
    throw new Error("OpenCode database setup failed");
}

/* Security: What a runner needs to know about OpenCode. It ships with the runner, which never reads it from an installed package. */
export const openCodeRunner = Object.freeze({
  storedFile: OPENCODE_CREDENTIAL_FILE,
  // Invariant: An account has at most one of its sign-in files. The first one wins.
  signInFiles: [GOOGLE_AI_PLAN_FILE, OPENCODE_CREDENTIAL_FILE] as const,
  signInFile: (home: string) =>
    join(home, usesPlan(home) ? GOOGLE_AI_PLAN_FILE : OPENCODE_CREDENTIAL_FILE),
  turnScript: fileURLToPath(new URL("./turn.ts", import.meta.url)),
  database: OPENCODE_DATABASE,
  place: placeOpenCodeCredential,
  followRenewals: followOpenCodeRenewals,
  migrate: migrateOpenCodeDatabase,
  readVersion: readOpenCodeVersion,
  turn: openCodeTurn,
});
