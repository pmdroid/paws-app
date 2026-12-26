import { join } from "node:path";
import { secretFileExists } from "../credentials";
import type { EnvSource } from "./env";
import { envSettingVariable } from "./env-settings";

const SIGN_IN_FILES = [
  "linear-oauth.json",
  "linear-browser-client.json",
  "linear-client.json",
  "linear-setup-pending",
  "github-browser-app.json",
  "github-app.json",
  "github-app.pem",
];
const LINEAR_TOKENS = ["LINEAR_ACCESS_TOKEN", "LINEAR_REFRESH_TOKEN"];

/* Why: SQL can't see these. Names the first Linear or GitHub App credential that this Paws holds, never its value. */
export function linearOrGitHubCredential(env: EnvSource, secretsDir: string): string | null {
  return (
    envSettingVariable(env, "linear", ["clientId", "clientSecret"]) ??
    envSettingVariable(env, "github", ["appId", "clientId", "clientSecret", "privateKeyPath"]) ??
    LINEAR_TOKENS.find((name) => env[name]?.trim()) ??
    SIGN_IN_FILES.find((name) => secretFileExists(join(secretsDir, name))) ??
    null
  );
}
