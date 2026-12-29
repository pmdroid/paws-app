import { GITHUB_APP_RECORD, sealSecret, readSecretFile, saveSecret } from "../credentials";
import { createPrivateKey } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { pawsPaths } from "./paths";

export type GitHubAppCredentials = {
  appId: string;
  clientId: string;
  clientSecret: string;
  privateKeyPem: string | null;
  installationId: string | null;
  webhookSecret: string | null;
};

export { GITHUB_APP_RECORD };

function readSavedGitHubApp(home: string): Record<string, unknown> {
  const path = join(pawsPaths(home).secretsDir, GITHUB_APP_RECORD);
  try {
    const contents = readSecretFile(path);
    if (contents === null) return {};
    const parsed: unknown = JSON.parse(contents);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error();
    return parsed as Record<string, unknown>;
  } catch {
    throw new Error(
      `Could not read secrets/${GITHUB_APP_RECORD}. Save the GitHub App again in Settings.`,
    );
  }
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function usableKey(pem: string | null): string | null {
  if (pem === null) return null;
  try {
    if (createPrivateKey(pem).asymmetricKeyType !== "rsa") return null;
    return pem;
  } catch {
    return null;
  }
}

const value = z.string().trim().min(1).max(4096).regex(/^\S+$/);
export const appSchema = z.strictObject({
  appId: z
    .string()
    .trim()
    .regex(/^[1-9][0-9]{0,19}$/),
  clientId: value,
  clientSecret: value,
  privateKeyPem: z
    .string()
    .max(8192)
    .refine((pem) => usableKey(pem) !== null),
  webhookSecret: z
    .string()
    .max(4096)
    .refine((secret) => secret.trim().length > 0),
});
export type GitHubAppFields = z.infer<typeof appSchema>;

export function validateGitHubAppFields(input: unknown): GitHubAppFields {
  const parsed = appSchema.safeParse(input);
  if (!parsed.success)
    throw new Error(
      "Enter a numeric App ID, an RSA private key in PEM format, a webhook secret, an OAuth client ID and an OAuth client secret.",
    );
  return parsed.data;
}

export function sealGitHubAppFields(home: string, input: GitHubAppFields) {
  return {
    name: GITHUB_APP_RECORD,
    ciphertext: sealSecret(pawsPaths(home).secretsDir, GITHUB_APP_RECORD, JSON.stringify(input)),
  };
}

export function gitHubAppSources(home: string) {
  const saved = readSavedGitHubApp(home);
  return Object.fromEntries(
    Object.keys(appSchema.shape).map((field) => [
      field,
      { source: text(saved[field]) ? "settings" : "unset" },
    ]),
  );
}

export function gitHubWebhookSecret(home: string): string | null {
  return text(readSavedGitHubApp(home).webhookSecret);
}

export function gitHubWebhookSecrets(home: string): string[] {
  const saved = savedGitHubWebhookSecrets(home);
  return [saved.webhookSecret, saved.pendingWebhookSecret].filter(
    (secret): secret is string => !!secret,
  );
}

export function savedGitHubWebhookSecrets(home: string) {
  const saved = readSavedGitHubApp(home);
  return {
    webhookSecret: text(saved.webhookSecret),
    pendingWebhookSecret: text(saved.pendingWebhookSecret),
    rotatingUntil: typeof saved.rotatingUntil === "number" ? saved.rotatingUntil : 0,
  };
}

export async function saveGitHubWebhookSecrets(home: string, secrets: Record<string, unknown>) {
  const cleared = {
    webhookSecret: undefined,
    pendingWebhookSecret: undefined,
    rotatingUntil: undefined,
  };
  await saveGitHubAppFields(home, { ...cleared, ...secrets });
}

export async function saveGitHubAppFields(home: string, fields: Record<string, unknown>) {
  await saveSecret(
    join(pawsPaths(home).secretsDir, GITHUB_APP_RECORD),
    JSON.stringify({ ...readSavedGitHubApp(home), ...fields }),
  );
}

export function loadGitHubAppCredentials(home: string): GitHubAppCredentials | null {
  const saved = readSavedGitHubApp(home);
  const appId = text(saved.appId);
  const clientId = text(saved.clientId);
  const clientSecret = text(saved.clientSecret);
  const key = text(saved.privateKeyPem);
  if (!appId || !clientId || !clientSecret || !key) return null;
  return {
    appId,
    clientId,
    clientSecret,
    privateKeyPem: usableKey(key),
    installationId: text(saved.installationId),
    webhookSecret: text(saved.webhookSecret),
  };
}
