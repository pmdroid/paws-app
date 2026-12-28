import { homedir } from "node:os";
import { join } from "node:path";
import { noteIgnoredAgentVariables } from "./agents";
import { DEFAULT_CI_FIX_ATTEMPTS, MAX_CI_FIX_ATTEMPTS } from "./merge";
import { deploymentEnv, ENV_SETTINGS, envSetting } from "./env-settings";

export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 8787;

export type EnvSource = Record<string, string | undefined>;

export type PawsEnv = {
  defaults: DeploymentDefaults;
  home: string;
  host: string;
  port: number;
  publicUrl: string | null;
  githubAppId: string | null;
  githubWebhookSecret: string | null;
};

export function loadEnv(source: EnvSource = process.env): PawsEnv {
  return {
    defaults: loadDeploymentDefaults(source),
    home: optional(source, "PAWS_HOME") ?? join(homedir(), ".paws"),
    host: optional(source, "PAWS_HOST") ?? DEFAULT_HOST,
    port: readPort(source["PAWS_PORT"]),
    publicUrl: optional(source, "PAWS_PUBLIC_URL"),
    githubAppId: null,
    githubWebhookSecret: null,
  };
}

export type DeploymentDefaults = {
  agentsFile?: string;
  ciFixAttempts: number;
  env?: EnvSource;
};

export function loadDeploymentDefaults(source: EnvSource = process.env): DeploymentDefaults {
  const raw = envSetting(source, "merge", "ciFixAttempts");
  const ciFixAttempts = raw === undefined ? DEFAULT_CI_FIX_ATTEMPTS : Number(raw);
  if (!Number.isInteger(ciFixAttempts) || ciFixAttempts < 1 || ciFixAttempts > MAX_CI_FIX_ATTEMPTS)
    throw new Error(
      `${ENV_SETTINGS.merge.ciFixAttempts} must be an integer from 1 to ${MAX_CI_FIX_ATTEMPTS}`,
    );
  noteIgnoredAgentVariables(source);
  const agentsFile = optional(source, "PAWS_YAML_PATH");
  return {
    ...(agentsFile === null ? {} : { agentsFile }),
    ciFixAttempts,
    env: deploymentEnv(source),
  };
}

function readPort(value: string | undefined): number {
  if (value === undefined || value.length === 0) return DEFAULT_PORT;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`PAWS_PORT must be an integer from 0 to 65535, got ${value}`);
  }
  return port;
}

function optional(source: EnvSource, key: string): string | null {
  const value = source[key];
  if (value === undefined || value.length === 0) return null;
  return value;
}
