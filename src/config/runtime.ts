import { secretFileExists, uncopiedSecretFile } from "../credentials";
import { journalCaught } from "../journal";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_MAX_AWAKE_MS } from "../core";
import { loadEnv, type EnvSource, type PawsEnv } from "./env";
import { emptyConfigFile, loadSettings, type PawsConfigFile } from "./file";
import { gitHubWebhookSecret, loadGitHubAppCredentials } from "./github-app";
import { checkDatabaseUrl } from "./database";
import { parseRepositoryList } from "./repositories";

export type PawsRole = "all" | "web" | "worker";

const PAWS_ROLES: readonly PawsRole[] = ["all", "web", "worker"];

export type RuntimeConfig = {
  env: PawsEnv;
  role: PawsRole;
  file: PawsConfigFile;
  configError: string | null;
  repos: string[];
  publicUrl: string | null;
  maxAwakeMs: number;
  webhooks: boolean;
  localWebhooks: LocalWebhooks | null;
  databaseUrl: string | null;
};

/* Invariant: Where a local Paws takes signed webhooks: a port of its own on this computer, and the public address that leads there. */
export type LocalWebhooks = Readonly<{ port: number; url: string }>;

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
  const app = loadGitHubAppCredentials(env.home);
  env.githubWebhookSecret = gitHubWebhookSecret(env.home);
  env.githubAppId = app?.appId ?? null;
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
    repos,
    publicUrl: optional(source, "PAWS_PUBLIC_URL"),
    maxAwakeMs: maxAwakeMsFrom(source),
    webhooks: resolveWebhooks(source),
    localWebhooks: localWebhooksOf(source, env.port),
    databaseUrl,
  };
}

/* Security: The dashboard's port is refused, because whoever reaches a local dashboard is its owner. */
function localWebhooksOf(source: EnvSource, dashboardPort: number): LocalWebhooks | null {
  const port = optional(source, "PAWS_WEBHOOK_PORT");
  const address = optional(source, "PAWS_WEBHOOK_URL");
  if (port === null && address === null) return null;
  if (port === null || address === null)
    throw new Error("Set PAWS_WEBHOOK_PORT and PAWS_WEBHOOK_URL together.");
  const number = Number(port);
  if (!Number.isInteger(number) || number < 0 || number > 65535)
    throw new Error(`PAWS_WEBHOOK_PORT must be an integer from 0 to 65535, got ${port}`);
  if (number !== 0 && number === dashboardPort)
    throw new Error("PAWS_WEBHOOK_PORT must differ from the dashboard's port.");
  const url = URL.parse(address);
  if (url?.protocol !== "https:" || url.username !== "" || url.href !== `${url.origin}/`)
    throw new Error("PAWS_WEBHOOK_URL must be an https address without a path.");
  if (["0", "false"].includes(optional(source, "PAWS_WEBHOOKS") ?? "")) return null;
  return { port: number, url: url.origin };
}

export function maxAwakeMsFrom(source: EnvSource = process.env): number {
  return positiveInt(optional(source, "PAWS_MAX_AWAKE_MS")) ?? DEFAULT_MAX_AWAKE_MS;
}

// Security: Older installed plugins may otherwise read these variables before saved settings.
export function integrationEnvironment(env: EnvSource): EnvSource {
  const clean = { ...env };
  for (const key of [
    "GITHUB_APP_ID",
    "PAWS_GITHUB_CLIENT_ID",
    "PAWS_GITHUB_CLIENT_SECRET",
    "GITHUB_APP_PRIVATE_KEY_PATH",
    "GITHUB_WEBHOOK_SECRET",
    "GITHUB_APP_INSTALLATION_ID",
    "LINEAR_CLIENT_ID",
    "LINEAR_CLIENT_SECRET",
    "LINEAR_WEBHOOK_SECRET",
  ])
    delete clean[key];
  return clean;
}

// Security: These files identify a former sign-in. Local owners can save both Apps in Integrations.
const LEGACY_SIGN_IN_FILES = [
  "linear-oauth.json",
  "linear-browser-client.json",
  "linear-setup-pending",
];

export function linearOrGitHubCredential(secretsDir: string): string | null {
  return (
    LEGACY_SIGN_IN_FILES.find((name) => {
      const path = join(secretsDir, name);
      return secretFileExists(path) || uncopiedSecretFile(path);
    }) ?? null
  );
}

export type SignInSetting = "github" | "local";

/* Invariant: An unset value keeps a local workspace local. New connected workspaces use GitHub. */
export function signInModeOf(source: EnvSource): SignInSetting | null {
  const value = optional(source, "PAWS_SIGN_IN");
  if (value === null || value === "github" || value === "local") return value;
  throw new Error('PAWS_SIGN_IN must be "github" or "local".');
}

export function roleOf(source: EnvSource): PawsRole {
  return readRole(optional(source, "PAWS_ROLE"));
}

/* Why: The way back in when an installed plugin stops Paws from starting. */
export function installedPluginsOff(source: EnvSource): boolean {
  const value = optional(source, "PAWS_PLUGINS");
  if (value === null || value === "on") return false;
  if (value === "off") return true;
  throw new Error(`PAWS_PLUGINS must be on or off, got ${value}`);
}

function readRole(value: string | null): PawsRole {
  if (value === null) return "all";
  const role = PAWS_ROLES.find((known) => known === value);
  if (role === undefined)
    throw new Error(`PAWS_ROLE must be one of ${PAWS_ROLES.join(", ")}, got ${value}`);
  return role;
}

function resolveWebhooks(source: EnvSource): boolean {
  const flagged = optional(source, "PAWS_WEBHOOKS");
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

export function webhookChecksNeeded(source: EnvSource = process.env): boolean {
  const value = source["PAWS_WEBHOOKS"];
  return value === "1" || value === "true";
}
