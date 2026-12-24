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
  GOOGLE_AI_PLAN_CREDENTIAL_FILE,
  type RunnerCodingAgent,
  type RunnerAgentCredentialFiles,
} from "../runner-protocol";
import type { AgentLimit } from "../install";

export const OPENCODE_CREDENTIAL_FILE = ".paws/opencode-credential.json";
export const OPENCODE_DATABASE = ".local/share/opencode/opencode.db";
const MIGRATE_MS = 120_000;
const CURRENT = `SELECT id, value, time_created FROM credential WHERE integration_id = 'opencode'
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

// Never replace the shared file. A sign-out or another login supersedes this execution.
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

function currentOpenCodeCredential(home: string) {
  const db = open(home);
  let current: string | undefined;
  try {
    current = db.query<Row, []>(CURRENT).get()?.value;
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
    writeFileSync(temporary, current, { mode: 0o660, flag: "wx" });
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
