import { createHash } from "node:crypto";
import { join } from "node:path";
import { readSecretFile, refreshStoredSecrets, removeSecret, saveSecret } from "../credentials";
import type { AlertDestinationKind } from "../db";
import { chatSchema } from "./chat";
import { emailSchema } from "./email";

const schemas = { chat: chatSchema, email: emailSchema };
type Stored = { [K in AlertDestinationKind]: ReturnType<(typeof schemas)[K]["parse"]> };

const pathOf = (dir: string, workspaceId: string, kind: AlertDestinationKind) =>
  join(dir, `alert-${kind}-${createHash("sha256").update(workspaceId).digest("hex")}.json`);

export async function readDestination<K extends AlertDestinationKind>(
  dir: string,
  workspaceId: string,
  kind: K,
) {
  // Why: Another Paws process may have saved the destination a moment ago.
  await refreshStoredSecrets();
  const text = readSecretFile(pathOf(dir, workspaceId, kind), false);
  return text === null ? null : (schemas[kind].parse(JSON.parse(text)) as Stored[K]);
}

export function saveDestination<K extends AlertDestinationKind>(
  dir: string,
  workspaceId: string,
  kind: K,
  value: Stored[K] | null,
) {
  const path = pathOf(dir, workspaceId, kind);
  return value === null ? removeSecret(path) : saveSecret(path, JSON.stringify(value));
}
