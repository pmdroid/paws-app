import { S3Client } from "bun";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { readSecretFile, saveSecret } from "../credentials";

const settingsSchema = z.strictObject({
  endpoint: z
    .url({ protocol: /^https$/ })
    .max(2048)
    .refine(
      (value) =>
        !/[?#\s]/.test(value) && !URL.parse(value)?.username && !URL.parse(value)?.password,
    )
    .optional(),
  region: z.string().regex(/^[A-Za-z0-9-]{1,64}$/),
  bucket: z
    .string()
    .regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/)
    .optional(),
  prefix: z
    .string()
    .max(512)
    .regex(/^[\w./-]*$/),
  accessKeyId: z.string().min(1).max(256).regex(/^\S+$/).optional(),
  secretAccessKey: z.string().min(1).max(4096).regex(/^\S+$/).optional(),
  enabled: z.boolean(),
});

function settingsPath(home: string, workspaceId: string) {
  const key = createHash("sha256").update(workspaceId).digest("hex");
  return join(home, "secrets", `cost-export-${key}.json`);
}

export type CostSettings = z.infer<typeof settingsSchema>;

export function readCostSettings(home: string, workspaceId: string) {
  const text = readSecretFile(settingsPath(home, workspaceId), false);
  return settingsSchema.parse({
    region: "us-east-1",
    prefix: "paws/costs",
    enabled: false,
    ...(text === null ? {} : JSON.parse(text)),
  });
}

export function publicSettings({ secretAccessKey, ...settings }: CostSettings) {
  return { ...settings, hasSecretAccessKey: secretAccessKey !== undefined };
}

export async function updateCostSettings(home: string, workspaceId: string, body: unknown) {
  const input = settingsSchema.partial().safeParse(body);
  if (!input.success) return null;
  const previous = readCostSettings(home, workspaceId);
  const settings = { ...previous, ...input.data };
  if (
    input.data.secretAccessKey === undefined &&
    previous.secretAccessKey !== undefined &&
    (settings.endpoint !== previous.endpoint ||
      settings.bucket !== previous.bucket ||
      settings.accessKeyId !== previous.accessKeyId)
  )
    return null;
  settings.prefix = settings.prefix.replace(/^\/+|\/+$/g, "") || "paws/costs";
  if (settings.enabled && !configured(settings)) return null;
  await saveSecret(settingsPath(home, workspaceId), JSON.stringify(settings));
  return publicSettings(settings);
}

function configured(settings: CostSettings) {
  return !!(settings.bucket && settings.accessKeyId && settings.secretAccessKey);
}

type CostObjects = {
  write(key: string, data: string | Bun.BunFile): Promise<unknown>;
  delete(key: string): Promise<unknown>;
};

export function costObjects(settings: CostSettings): CostObjects {
  if (!configured(settings)) throw new Error("Set the export bucket and S3 credentials first.");
  return new S3Client({ ...settings, sessionToken: "" });
}

export function safeError(error: unknown, settings: CostSettings) {
  let message = error instanceof Error ? error.message : "Cost export failed.";
  for (const credential of [settings.secretAccessKey, settings.accessKeyId]) {
    if (credential) message = message.replaceAll(credential, "[redacted]");
  }
  return message.slice(0, 2048);
}
