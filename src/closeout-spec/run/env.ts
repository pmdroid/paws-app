/**
 * Environment for a command started by the runner.
 *
 * Same idea as `closeoutEnv` in `src/closeout`: copy the parent environment
 * and drop credentials before the child starts. This module does not import
 * `src/closeout`. GitHub tokens, the OAuth token, the ssh-agent socket, and
 * cloud keys stay out of the command.
 */

import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DENY = new Set([
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_PAT",
  "PAWS_GITHUB_TOKEN",
  "OAUTH_TOKEN",
  "SSH_AUTH_SOCK",
  "SSH_AGENT_PID",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "PAWS_DATABASE_URL",
]);

const PREFIXES = ["AWS_", "AZURE_", "CLOUDSDK_", "GH_", "GITHUB_", "GOOGLE_"];

export function scrubCommandEnv(parent: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(parent)) {
    if (value === undefined) continue;
    if (isScrubbed(key, value) || key === "PAWS_TEST_BAIL") continue;
    env[key] = value;
  }
  return env;
}

export function credentialSecrets(parent: NodeJS.ProcessEnv = process.env): string[] {
  const found = new Set<string>();
  for (const [key, value] of Object.entries(parent)) {
    if (value === undefined || value.length < 8) continue;
    if (!isScrubbed(key, value)) continue;
    found.add(value);
    for (const password of urlPasswords(value)) if (password.length >= 8) found.add(password);
  }
  return [...found].sort((left, right) => right.length - left.length);
}

function isScrubbed(key: string, value: string): boolean {
  if (DENY.has(key)) return true;
  if (hasUserinfo(value)) return true;
  if (PREFIXES.some((prefix) => key.startsWith(prefix))) return true;
  if (key.includes("OAUTH") && key.includes("TOKEN")) return true;
  return /API_KEY|PASSWORD|SECRET|TOKEN/i.test(key);
}

function parsedUrl(value: string): URL | undefined {
  if (!value.includes("@") || !value.includes("://")) return undefined;
  try {
    return new URL(value.trim());
  } catch {
    return undefined;
  }
}

function hasUserinfo(value: string): boolean {
  const url = parsedUrl(value);
  return url !== undefined && (url.username !== "" || url.password !== "");
}

function urlPasswords(value: string): string[] {
  const password = parsedUrl(value)?.password ?? "";
  if (password === "") return [];
  try {
    return [password, decodeURIComponent(password)];
  } catch {
    return [password];
  }
}

export type PullRequestDraft = { title: string; body: string; labels?: readonly string[] };

const DRAFT_VARIABLES = ["PAWS_PR_TITLE", "PAWS_PR_BODY_FILE", "PAWS_PR_LABELS"];

export function usesPullRequestDraft(argv: readonly string[]): boolean {
  return argv.some((arg) => DRAFT_VARIABLES.some((name) => arg.includes(name)));
}

export function pullRequestDraftKey(draft: PullRequestDraft | undefined): string {
  if (draft === undefined) return "";
  const labels = draft.labels?.length ? `\0${JSON.stringify(draft.labels)}` : "";
  return createHash("sha256").update(`${draft.title}\0${draft.body}${labels}`).digest("hex");
}

export async function withPullRequestDraft<T>(
  env: Record<string, string>,
  draft: PullRequestDraft | undefined,
  work: (env: Record<string, string>) => Promise<T>,
): Promise<T> {
  if (draft === undefined) return work(env);
  const folder = mkdtempSync(join(tmpdir(), "paws-pr-"));
  try {
    const body = join(folder, "body.md");
    writeFileSync(body, draft.body, { mode: 0o600 });
    const labels: Record<string, string> = draft.labels?.length
      ? { PAWS_PR_LABELS: draft.labels.join("\n") }
      : {};
    return await work({ ...env, PAWS_PR_TITLE: draft.title, ...labels, PAWS_PR_BODY_FILE: body });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

export async function withPrivateTemp<T>(
  env: Record<string, string>,
  work: (env: Record<string, string>) => Promise<T>,
): Promise<T> {
  const folder = mkdtempSync(join(env.TMPDIR || tmpdir(), "paws-check-"));
  try {
    return await work({ ...env, TMPDIR: folder, TMP: folder, TEMP: folder });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
