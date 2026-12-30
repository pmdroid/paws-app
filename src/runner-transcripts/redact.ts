import { join } from "node:path";
import { API_KEY_FILE, openSecretAt } from "../credentials";
import { type Db, secretRowsSteps } from "../db";
import { redactSecretShapes } from "../project-context";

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
]);

const PREFIXES = ["AWS_", "AZURE_", "CLOUDSDK_", "GH_", "GITHUB_", "GOOGLE_"];

function credentialValues(env: NodeJS.ProcessEnv): string[] {
  const found = new Set<string>();
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || value.length < 8) continue;
    if (!isCredential(key)) continue;
    found.add(value);
  }
  return [...found];
}

function isCredential(key: string): boolean {
  if (DENY.has(key)) return true;
  if (PREFIXES.some((prefix) => key.startsWith(prefix))) return true;
  if (key.includes("OAUTH") && key.includes("TOKEN")) return true;
  return /API_KEY|PASSWORD|SECRET|TOKEN/i.test(key);
}

export async function sessionSecrets(store: Db, secretsDir: string, env = process.env) {
  const secrets = new Set(credentialValues(env));
  for (const row of await store.run(secretRowsSteps)) {
    const value = openSecretAt(join(secretsDir, row.name), row.ciphertext);
    if (value) secrets.add(value);
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      continue;
    }
    // Security: Saved provider keys live inside base64-encoded account files.
    if (Array.isArray(parsed)) {
      for (const file of parsed) {
        if (file?.path !== API_KEY_FILE || typeof file.data !== "string") continue;
        const decoded = JSON.parse(Buffer.from(file.data, "base64").toString("utf8"));
        if (typeof decoded.key === "string") secrets.add(decoded.key);
      }
    }
    const pending = [parsed];
    while (pending.length > 0) {
      const part = pending.pop();
      if (typeof part === "string" && part.length >= 8) secrets.add(part);
      if (part && typeof part === "object")
        for (const child of Object.values(part)) pending.push(child);
    }
  }
  return [...secrets];
}

function variants(secrets: readonly string[]) {
  const found = new Set<string>();
  for (const value of secrets) {
    if (!value) continue;
    const bytes = Buffer.from(value);
    found.add(value);
    found.add(encodeURIComponent(value));
    found.add(bytes.toString("base64"));
    found.add(bytes.toString("base64url"));
  }
  return [...found].sort((a, b) => b.length - a.length);
}

export function sessionCleaner(secrets: readonly string[]) {
  const values = variants(secrets);
  return (text: string) => {
    for (const secret of values) text = text.replaceAll(secret, "[redacted]");
    if (text.includes("\n")) {
      const compact = text.replace(/\r?\n[ \t]*/g, "");
      if (values.some((value) => compact.includes(value))) return null;
    }
    const clean = stripUrlDetails(redactSecretShapes(text));
    // Security: A credential wrapped across lines can survive ordinary replacement.
    const joined = clean.replace(/\r?\n[ \t]*/g, "");
    if (
      redactSecretShapes(joined, false) !== joined ||
      values.some((value) => joined.includes(value))
    )
      return null;
    return clean;
  };
}

export function redactCloseoutText(text: string, env: NodeJS.ProcessEnv): string {
  for (const secret of variants(credentialValues(env)))
    text = text.replaceAll(secret, "[redacted]");
  return redactSecretShapes(text);
}

function stripUrlDetails(text: string) {
  return text.replace(/https?:\/\/[^\s<>"']+/g, (raw) => {
    try {
      const url = new URL(raw);
      url.username = "";
      url.password = "";
      url.search = "";
      url.hash = "";
      return url.href;
    } catch {
      return "[redacted URL]";
    }
  });
}

export function redactTranscriptText(text: string, env: NodeJS.ProcessEnv) {
  return stripUrlDetails(redactCloseoutText(text, env));
}
