import { z } from "zod";
import {
  agentCredentialCiphertextSteps,
  agentCredentialSecretName,
  clearLegacyAgentCredentialSteps,
  legacyAgentCredentialsSteps,
  putAgentCredentialSecretSteps,
  resumeAccountCredentialSteps,
  writeAgentCredentialCiphertextSteps,
  type AgentCredentialCiphertext,
  type AgentCredentialWrite,
  type Db,
  type Q,
  type Steps,
} from "../db";
import { journal, journalCaught } from "../journal";
import { openSecret, sealSecret } from "./files";

export const API_KEY_FILE = ".paws/api-key.json";

export function agentCredentialAuth(files: { path: string }[]) {
  return files.some((file) => file.path === API_KEY_FILE) ? "api_key" : "subscription";
}

export type AgentCredential = Omit<AgentCredentialCiphertext, "ciphertext"> & {
  blob: string | null;
};

export function* readAgentCredentialSteps(
  q: Q,
  secretsDir: string,
  accountId: string,
  lock = false,
): Steps<AgentCredential | null> {
  const stored = yield* agentCredentialCiphertextSteps(q, accountId, lock);
  if (!stored) return null;
  const { ciphertext, ...rest } = stored;
  return {
    ...rest,
    blob:
      ciphertext === ""
        ? null
        : openSecret(secretsDir, agentCredentialSecretName(accountId), ciphertext),
  };
}

const SavedKey = z.object({ kind: z.literal("api_key"), key: z.string().min(1) });

export function* savedProviderKeySteps(q: Q, secretsDir: string, accountIds: readonly string[]) {
  for (const id of accountIds) {
    const saved = yield* readAgentCredentialSteps(q, secretsDir, id, true);
    const files: { path: string; data: string }[] = saved?.blob ? JSON.parse(saved.blob) : [];
    const file = files.find(({ path }) => path === API_KEY_FILE);
    if (file)
      return SavedKey.parse(JSON.parse(Buffer.from(file.data, "base64").toString("utf8"))).key;
  }
  return null;
}

export function* writeAgentCredentialSteps(
  q: Q,
  secretsDir: string,
  input: {
    accountId: string;
    runnerId: string | null;
    version: number;
    blob: string;
    now: number;
    replaced?: boolean;
    signInMethod?: string;
    auth?: "subscription" | "api_key";
  },
): Steps<AgentCredentialWrite> {
  const { blob, replaced, signInMethod, ...write } = input;
  const result = yield* writeAgentCredentialCiphertextSteps(q, {
    ...write,
    signInMethod: signInMethod ?? null,
    ciphertext: sealSecret(secretsDir, agentCredentialSecretName(input.accountId), blob),
  });
  if (result === "written" && replaced)
    yield* resumeAccountCredentialSteps(q, input.accountId, input.now);
  return result;
}

export async function migrateAgentCredentials(store: Db, secretsDir: string): Promise<number> {
  let moved = 0;
  for (const row of await store.run(legacyAgentCredentialsSteps)) {
    const name = agentCredentialSecretName(row.accountId);
    try {
      await store.transaction(function* (q) {
        const blob = openSecret(
          secretsDir,
          `agent-account-credential:${row.accountId}`,
          row.ciphertext,
        );
        const sealed = sealSecret(secretsDir, name, blob);
        yield* putAgentCredentialSecretSteps(q, row.accountId, sealed, Date.now());
        const stored = yield* agentCredentialCiphertextSteps(q, row.accountId);
        if (stored?.ciphertext !== sealed || openSecret(secretsDir, name, sealed) !== blob)
          throw new Error("The moved agent account credential did not verify.");
        if (!(yield* clearLegacyAgentCredentialSteps(q, row.accountId, row.ciphertext)))
          throw new Error("The agent account credential changed while it was moved.");
      });
      moved += 1;
    } catch (error) {
      journalCaught(error, "credentials.migrateAgentCredentials", null);
    }
  }
  if (moved > 0)
    journal(`Moved ${moved} agent account ${moved === 1 ? "sign-in" : "sign-ins"} into secrets.`);
  return moved;
}
