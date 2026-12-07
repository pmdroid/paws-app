import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { readSecretFile, saveSecret } from "../credentials";

const settingsSchema = z.object({ enabled: z.boolean() });
const legacyBucketSchema = z.object({
  bucket: z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/),
});

function settingsPath(home: string, workspaceId: string) {
  const key = createHash("sha256").update(workspaceId).digest("hex");
  return join(home, "secrets", `cost-export-${key}.json`);
}

function readSavedSettings(home: string, workspaceId: string): unknown {
  const text = readSecretFile(settingsPath(home, workspaceId), false);
  return text === null ? { enabled: false } : JSON.parse(text);
}

export function readCostSettings(home: string, workspaceId: string) {
  return settingsSchema.parse(readSavedSettings(home, workspaceId));
}

export function legacyCostBucket(home: string, workspaceId: string) {
  return legacyBucketSchema.safeParse(readSavedSettings(home, workspaceId)).data?.bucket;
}

export const parseCostSettings = (body: unknown) => settingsSchema.partial().safeParse(body);

export async function saveCostSettings(home: string, workspaceId: string, enabled: boolean) {
  const settings = { enabled };
  await saveSecret(settingsPath(home, workspaceId), JSON.stringify(settings));
  return settings;
}
