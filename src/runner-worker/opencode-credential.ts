import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  readGoogleAiPlanCredential,
  readOpenCodeCredential,
  writeOpenCodeCredential,
} from "../acp";
import {
  accessCredentialExpiry,
  GOOGLE_AI_PLAN_CREDENTIAL_FILE,
  type RunnerCodingAgent,
  type RunnerAgentCredentialFiles,
} from "../runner-protocol";
import type { AgentLimit } from "../install";

import { openCodeCredentials } from "../runner-execution";

export const OPENCODE_CREDENTIAL_FILE = openCodeCredentials.stored;
export const OPENCODE_DATABASE = ".local/share/opencode/opencode.db";
const MIGRATE_MS = 120_000;
const CURRENT = `SELECT id, value, time_created FROM credential WHERE integration_id = ?
  ORDER BY active DESC, time_created DESC, id DESC LIMIT 1`;

type Row = { value: string };

export const GOOGLE_AI_PLAN_TOO_OLD = "OpenCode v2.5.0 or newer is needed for the Google AI plan";
const ALLOWANCE =
  /You've reached your monthly .+? allowance in third-party apps\.(?: It resets in ((?:\d+[dhm] ?)+)\.)?/;
const MINUTES = { d: 1440, h: 60, m: 1 } as const;

export function usesGoogleAiPlan(home: string, agent: RunnerCodingAgent): boolean {
  return agent === "opencode" && existsSync(join(home, GOOGLE_AI_PLAN_CREDENTIAL_FILE));
}

export function googleAiPlanModel(model: string | null): string | null {
  return model === null ? null : `google-ai-plan/${model.split("/").at(-1)}`;
}

export function googleAiPlanAllowance(text: string | undefined, now: number): AgentLimit | null {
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
  agent: RunnerCodingAgent,
  migrate: () => Promise<void>,
  version: () => Promise<string | null> = async () => null,
  databaseHome = home,
): Promise<string | null> {
  if (agent !== "opencode") return null;
  if (usesGoogleAiPlan(home, agent)) {
    const installed = await version();
    if (!installed || Bun.semver.order(installed, "2.5.0") < 0)
      throw new Error(GOOGLE_AI_PLAN_TOO_OLD);
    const value = readGoogleAiPlanCredential(join(home, GOOGLE_AI_PLAN_CREDENTIAL_FILE));
    if (!existsSync(join(databaseHome, OPENCODE_DATABASE))) await migrate();
    if (!existsSync(join(databaseHome, OPENCODE_DATABASE)))
      throw new Error("OpenCode did not create its database");
    writeOpenCodeCredential(join(databaseHome, OPENCODE_DATABASE), value, "google-ai-plan");
    return null;
  }
  const file = join(home, OPENCODE_CREDENTIAL_FILE);
  if (!existsSync(file)) return null;
  const value = readOpenCodeCredential(file);
  if (!existsSync(join(databaseHome, OPENCODE_DATABASE))) await migrate();
  if (!existsSync(join(databaseHome, OPENCODE_DATABASE)))
    throw new Error("OpenCode did not create its database");
  writeOpenCodeCredential(join(databaseHome, OPENCODE_DATABASE), value);
  return value;
}

const FOLLOW_MS = 30_000;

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
      const plan = usesGoogleAiPlan(home, "opencode");
      const path = plan ? GOOGLE_AI_PLAN_CREDENTIAL_FILE : OPENCODE_CREDENTIAL_FILE;
      const file = join(home, path);
      if (!existsSync(file)) return;
      const raw = readOpenCodeCredential(file);
      if (raw === applied) return;
      const expiry = accessCredentialExpiry([{ path, data: Buffer.from(raw).toString("base64") }]);
      const integration = plan ? "google-ai-plan" : "opencode";
      const current = currentOpenCodeCredential(databaseHome, integration);
      // Invariant: OpenCode renews a sign-in that has its own refresh token. A removed or newer one stays as it is.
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

export function refreshOpenCodeReturn(
  files: RunnerAgentCredentialFiles,
  directory: string,
  placed: string,
) {
  const file = files.find((f) => f.path === OPENCODE_CREDENTIAL_FILE);
  if (!file || Buffer.from(file.data, "base64").toString() !== placed) return;
  const value = currentOpenCodeCredential(directory);
  if (!value) throw new Error("OpenCode did not return its sign-in");
  file.data = Buffer.from(value).toString("base64");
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

export function collectOpenCodeCredential(home: string, placed: string): boolean {
  const current = currentOpenCodeCredential(home);
  if (current === undefined || current === placed) return false;
  const target = join(home, OPENCODE_CREDENTIAL_FILE);
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, current, { mode: 0o600, flag: "wx" });
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { force: true });
  }
  return true;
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
