import { join } from "node:path";
import { GITHUB_APP_RECORD, secretFileExists, uncopiedSecretFile } from "../credentials";
import type { EnvSource } from "./env";

const SIGN_IN_FILES = [
  "linear-oauth.json",
  "linear-browser-client.json",
  "linear-client.json",
  "linear-setup-pending",
  GITHUB_APP_RECORD,
  "github-app.json",
  "github-app.pem",
];
// Security: Legacy credentials still prevent a connected home from opening in local mode.
const SIGN_IN_CREDENTIALS = [
  "LINEAR_CLIENT_ID",
  "LINEAR_CLIENT_SECRET",
  "GITHUB_APP_ID",
  "PAWS_GITHUB_CLIENT_ID",
  "PAWS_GITHUB_CLIENT_SECRET",
  "GITHUB_APP_PRIVATE_KEY_PATH",
];
const LEGACY_TOKENS = ["LINEAR_ACCESS_TOKEN", "LINEAR_REFRESH_TOKEN"];

// Security: An already installed plugin may still read these variables before its saved settings.
export function integrationEnvironment(env: EnvSource): EnvSource {
  const clean = { ...env };
  for (const key of [
    ...SIGN_IN_CREDENTIALS,
    "LINEAR_WEBHOOK_SECRET",
    "GITHUB_WEBHOOK_SECRET",
    "GITHUB_APP_INSTALLATION_ID",
  ])
    delete clean[key];
  return clean;
}

/* Why: SQL can't see these. Return the credential name, never its value. */
export function linearOrGitHubCredential(env: EnvSource, secretsDir: string): string | null {
  return (
    SIGN_IN_CREDENTIALS.find((name) => env[name]?.length) ??
    LEGACY_TOKENS.find((name) => env[name]?.trim()) ??
    SIGN_IN_FILES.find(
      (name) =>
        secretFileExists(join(secretsDir, name)) || uncopiedSecretFile(join(secretsDir, name)),
    ) ??
    null
  );
}
