import { z } from "zod";
import {
  agentCredentialCiphertextSteps,
  agentCredentialSecretName,
  resumeAccountCredentialSteps,
  writeAgentCredentialCiphertextSteps,
  type AgentCredentialCiphertext,
  type AgentCredentialWrite,
  type Q,
  type Steps,
} from "../db";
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
