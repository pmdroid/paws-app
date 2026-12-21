import { journalCaught } from "../journal";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_MAX_AWAKE_MS } from "../core";
import { loadEnv, type EnvSource, type PawsEnv } from "./env";
import { emptyConfigFile, loadSettings, type PawsConfigFile } from "./file";
import { gitHubWebhookSecret, loadGitHubAppCredentials } from "./github-app";
import { checkDatabaseUrl } from "./database";
import { parseRepositoryList } from "./repositories";

export const LINEAR_WORKSPACE_REQUIRED =
  "Paws needs a Linear workspace. Set PAWS_PUBLIC_DASHBOARD=1 with PAWS_PUBLIC_URL and the Linear app OAuth client, restart Paws, then sign in to the dashboard as a Linear workspace admin (docs/workspace-access.md).";

export type PawsRole = "all" | "web" | "worker";

const PAWS_ROLES: readonly PawsRole[] = ["all", "web", "worker"];

export type RuntimeConfig = {
  env: PawsEnv;
  role: PawsRole;
  file: PawsConfigFile;
  configError: string | null;
  linearTeam: string | null;
  linearTeamId: string | null;
  linearViewerId: string | null;
  /** `LINEAR_ACCESS_TOKEN`, stored once when no token is in the database. Not logged. */
  linearAccessToken: string | null;
  linearRefreshToken: string | null;
  /** Token file an older install wrote; startup imports it once. */
  linearTokenFile: string;
  linearClientId: string | null;
  linearClientSecret: string | null;
  linearOrganizationId: string | null;
  /** `PAWS_GITHUB_REPOS`. Workspaces choose theirs in the dashboard. */
  repos: string[];
  publicUrl: string | null;
  maxAwakeMs: number;
  webhooks: boolean;
  databaseUrl: string | null;
};

const RETIRED_CONFIG_FILE = "config.toml";

export const CONFIG_FILE_RETIRED = `Set PAWS_DATABASE_URL in the service environment; ${RETIRED_CONFIG_FILE} is no longer read`;

export function startupSettings(source: EnvSource = process.env) {
  const env = loadEnv(source);
  const url = optional(source, "PAWS_DATABASE_URL");
  if (url === null && existsSync(join(env.home, RETIRED_CONFIG_FILE)))
    throw new Error(CONFIG_FILE_RETIRED);
  return {
    env,
    role: readRole(optional(source, "PAWS_ROLE")),
    publicUrl: env.publicUrl ?? null,
    databaseUrl: url === null ? null : checkDatabaseUrl(url, "PAWS_DATABASE_URL"),
  };
}

export function databaseUrlOf(source: EnvSource = process.env): string | null {
  return startupSettings(source).databaseUrl;
}

export function loadRuntime(source: EnvSource = process.env): RuntimeConfig {
  const env = loadEnv(source);
  const app = loadGitHubAppCredentials(env.home, source);
  env.githubWebhookSecret = gitHubWebhookSecret(env.home, source);
  if (app !== null) {
    env.githubAppId = app.appId;
    env.githubAppInstallationId = app.installationId;
  }
  let file = emptyConfigFile(env.defaults);
  let configError: string | null = null;
  try {
    file = loadSettings(env.home, env.defaults);
  } catch (error) {
    journalCaught(error, "runtime.loadRuntime.loadSettings", null);
    configError = error instanceof Error ? error.message : "Saved settings could not be parsed";
  }

  let databaseUrl: string | null = null;
  const databaseEnv = optional(source, "PAWS_DATABASE_URL");
  if (databaseEnv !== null) {
    try {
      databaseUrl = checkDatabaseUrl(databaseEnv, "PAWS_DATABASE_URL");
    } catch (error) {
      configError ??= (error as Error).message;
    }
  }
  let repos: string[] = [];
  const reposEnv = optional(source, "PAWS_GITHUB_REPOS");
  if (reposEnv !== null) {
    try {
      repos = parseRepositoryList(reposEnv);
    } catch (error) {
      configError ??= `PAWS_GITHUB_REPOS: ${(error as Error).message}`;
    }
  }

  return {
    env,
    role: readRole(optional(source, "PAWS_ROLE")),
    file,
    configError,
    linearTeam: optional(source, "LINEAR_TEAM"),
    linearTeamId: optional(source, "LINEAR_TEAM_ID"),
    linearViewerId: optional(source, "LINEAR_APP_USER_ID") ?? optional(source, "LINEAR_VIEWER_ID"),
    linearAccessToken: optional(source, "LINEAR_ACCESS_TOKEN"),
    linearRefreshToken: optional(source, "LINEAR_REFRESH_TOKEN"),
    linearTokenFile: join(env.home, "secrets/linear-oauth.json"),
    linearClientId: optional(source, "LINEAR_CLIENT_ID"),
    linearClientSecret: optional(source, "LINEAR_CLIENT_SECRET"),
    linearOrganizationId: optional(source, "LINEAR_ORGANIZATION_ID"),
    repos,
    publicUrl: optional(source, "PAWS_PUBLIC_URL"),
    maxAwakeMs: maxAwakeMsFrom(source),
    webhooks: resolveWebhooks(source),
    databaseUrl,
  };
}

export function maxAwakeMsFrom(source: EnvSource = process.env): number {
  return positiveInt(optional(source, "PAWS_MAX_AWAKE_MS")) ?? DEFAULT_MAX_AWAKE_MS;
}

/**
 * How people sign in to the public dashboard: `linear` (the default) or `github`, which runs
 * Paws with no Linear installation. Null when `PAWS_SIGN_IN` names neither.
 */
export function signInModeOf(source: EnvSource): "linear" | "github" | null {
  const value = optional(source, "PAWS_SIGN_IN") ?? "linear";
  return value === "linear" || value === "github" ? value : null;
}

export function roleOf(source: EnvSource): PawsRole {
  return readRole(optional(source, "PAWS_ROLE"));
}

function readRole(value: string | null): PawsRole {
  if (value === null) return "all";
  const role = PAWS_ROLES.find((known) => known === value);
  if (role === undefined)
    throw new Error(`PAWS_ROLE must be one of ${PAWS_ROLES.join(", ")}, got ${value}`);
  return role;
}

function resolveWebhooks(source: EnvSource): boolean {
  const flagged = optional(source, "LINEAR_WEBHOOKS");
  return flagged === "1" || flagged === "true";
}

function optional(source: EnvSource, key: string): string | null {
  const value = source[key];
  if (value === undefined || value.trim().length === 0) return null;
  return value.trim();
}

function positiveInt(value: string | null): number | null {
  if (value === null) return null;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) return null;
  return parsed;
}
