import { rmSync } from "node:fs";
import { join } from "node:path";
import { readSecretFile, removeSecret, saveSecret } from "../credentials";

export const SETUP_TOKEN_FILE = "setup-token";

function tokenFile(secretsDir: string): string {
  return join(secretsDir, SETUP_TOKEN_FILE);
}

export async function setupToken(secretsDir: string): Promise<string> {
  const saved = readSecretFile(tokenFile(secretsDir))?.trim();
  if (saved) return saved;
  const token = crypto.randomUUID() + crypto.randomUUID();
  await saveSecret(tokenFile(secretsDir), token);
  return token;
}

export async function forgetSetupToken(secretsDir: string): Promise<void> {
  await removeSecret(tokenFile(secretsDir));
  rmSync(tokenFile(secretsDir), { force: true });
}

export function setupLink(secretsDir: string, publicUrl: string | null): string {
  const token = readSecretFile(tokenFile(secretsDir), false)?.trim();
  if (!token) return "Setup is complete.";
  return (publicUrl ?? "") + "/setup?token=" + token;
}
