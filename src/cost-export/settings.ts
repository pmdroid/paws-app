import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { readSecretFile, saveSecret } from "../credentials";

const settingsSchema = z.object({ enabled: z.boolean() });
function settingsPath(home: string, workspaceId: string) {
  const key = createHash("sha256").update(workspaceId).digest("hex");
  return join(home, "secrets", `cost-export-${key}.json`);
}

export function readCostSettings(home: string, workspaceId: string) {
  const text = readSecretFile(settingsPath(home, workspaceId), false);
  return settingsSchema.parse(text === null ? { enabled: false } : JSON.parse(text));
}

export const parseCostSettings = (body: unknown) => settingsSchema.partial().safeParse(body);

export async function saveCostSettings(home: string, workspaceId: string, enabled: boolean) {
  const settings = { enabled };
  await saveSecret(settingsPath(home, workspaceId), JSON.stringify(settings));
  return settings;
}
