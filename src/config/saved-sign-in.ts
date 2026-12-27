import { join } from "node:path";
import { secretFileExists } from "../credentials";
import type { EnvSource } from "./env";
import { envSettingVariable } from "./env-settings";

const SIGN_IN_FILES = [
  "linear-oauth.json",
  "linear-browser-client.json",
  "linear-setup-pending",
  "github-browser-app.json",
  "github-app.json",
  "github-app.pem",
];

/* Why: SQL can't see these. Names the first credential that people sign in with, or that of a GitHub App, never its value. An issue source's own client isn't one. */
export function signInCredential(env: EnvSource, secretsDir: string): string | null {
  return (
    envSettingVariable(env, "github", ["appId", "clientId", "clientSecret", "privateKeyPath"]) ??
    SIGN_IN_FILES.find((name) => secretFileExists(join(secretsDir, name))) ??
    null
  );
}
