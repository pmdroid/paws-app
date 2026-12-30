import { journalCaught } from "../journal";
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
  webhookAddress: WebhookAddress | null;
  databaseUrl: string | null;
};

/* Invariant: The public address that GitHub, trackers and other services send webhooks to. A port is a listener of its own on this computer that takes only signed webhooks; without one they reach the dashboard's port. */
export type WebhookAddress = Readonly<{ port: number | null; url: string }>;

export function startupSettings(source: EnvSource = process.env) {
  const env = loadEnv(source);
  const url = optional(source, "PAWS_DATABASE_URL");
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
    webhookAddress: webhookAddressOf(source, env.port),
    databaseUrl,
  };
}

/* Security: The dashboard's port is refused, because whoever reaches a local dashboard is its owner. */
function webhookAddressOf(source: EnvSource, dashboardPort: number): WebhookAddress | null {
  const port = optional(source, "PAWS_WEBHOOK_PORT");
  const address = optional(source, "PAWS_WEBHOOK_URL");
  if (port === null && address === null) return null;
  if (address === null) throw new Error("PAWS_WEBHOOK_PORT needs PAWS_WEBHOOK_URL.");
  const number = port === null ? null : Number(port);
  if (number !== null && (!Number.isInteger(number) || number < 0 || number > 65535))
    throw new Error(`PAWS_WEBHOOK_PORT must be an integer from 0 to 65535, got ${port}`);
  if (number !== null && number !== 0 && number === dashboardPort)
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
