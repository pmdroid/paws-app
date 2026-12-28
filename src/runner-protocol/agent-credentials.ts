import { z } from "zod";
import { ProviderCapabilitySchema, type RunnerAccount, type ProviderCapability } from "./accounts";

export const API_KEY_FILE = ".paws/api-key.json";
export const PROVIDER_ACCESS_FILE = ".paws/agent-credential.json";

/* Security: Only the shape of a path inside the account's own folder. The runner writes a file only when it knows that the agent has it. */
const CredentialPath = z
  .string()
  .max(128)
  .regex(/^\.[a-z0-9]+(?:\/\.?[a-z0-9][a-z0-9_-]*)+\.json$/)
  .refine((path) => path !== PROVIDER_ACCESS_FILE);

export type RunnerAgentSignIn = "central" | "api_key" | "oauth_token";

export const RunnerAgentCredentialFilesSchema = z
  .array(
    z.object({
      path: CredentialPath,
      data: z.base64().max(262_144),
    }),
  )
  .max(4);

// Security: The folder of one OpenCode turn in the account's `.paws` holds a copy of the provider's key.
export const ROUTED_TURN_FOLDER = "inference-";

// Security: Keep plugin credentials out of the schema of the built-in agents.
const ProviderFiles = z.tuple([
  z.strictObject({ path: z.literal(PROVIDER_ACCESS_FILE), data: z.base64().max(262_144) }),
]);

const ProviderKey = z.strictObject({
  agent: ProviderCapabilitySchema.shape.providerId,
  kind: z.literal("api_key"),
  key: z
    .string()
    .min(1)
    .max(4096)
    .regex(/^[!-~]+$/),
});

const ProviderAccess = z.strictObject({
  agent: ProviderCapabilitySchema.shape.providerId,
  accessToken: z
    .string()
    .min(1)
    .max(32768)
    .regex(/^[!-~]+$/),
  expiresAt: z.number().int().positive(),
  fields: z.record(
    z
      .string()
      .regex(/^[a-z][a-zA-Z0-9_]{0,39}$/)
      .refine((key) => !/secret|token|pass|auth|key|refresh|credential/i.test(key)),
    z.string().regex(/^[A-Za-z0-9._-]{1,128}$/),
  ),
});

export type ProviderAccessPolicy = {
  provider: ProviderCapability;
  auth: "access-only" | "api-key";
  publicFields: Readonly<Record<string, readonly string[]>>;
};

function parseProviderAccess(files: unknown) {
  const decoded = ProviderFiles.safeParse(files);
  if (decoded.success) {
    const payload = z
      .union([ProviderAccess, ProviderKey])
      .safeParse(parseCredentialJson(Buffer.from(decoded.data[0].data, "base64").toString()));
    if (payload.success) return payload.data;
  }
  throw new Error("Invalid plugin agent credential");
}

export function providerAccess(policy: ProviderAccessPolicy, files: unknown, now: number) {
  const access = parseProviderAccess(files);
  if ("key" in access) {
    if (
      policy.auth !== "api-key" ||
      !ProviderCapabilitySchema.safeParse(policy.provider).success ||
      access.agent !== policy.provider.providerId
    )
      throw new Error("Invalid plugin agent credential");
    return access;
  }
  if (policy.auth !== "access-only") throw new Error("This harness cannot use access-only sign-in");
  if (
    access.agent !== policy.provider.providerId ||
    !ProviderCapabilitySchema.safeParse(policy.provider).success ||
    Object.entries(access.fields).some(
      ([key, value]) =>
        !Object.hasOwn(policy.publicFields, key) || !policy.publicFields[key]?.includes(value),
    )
  )
    throw new Error("Invalid plugin agent credential");
  if (!Number.isSafeInteger(now) || access.expiresAt <= now || access.expiresAt - now > 3_600_000)
    throw new Error("Plugin agent needs a fresh access token. Sign in again.");
  return access;
}

export function providerAccessFiles(
  policy: ProviderAccessPolicy,
  stored: { accessToken: string; expiresAt: number; fields: Record<string, string> },
  now: number,
) {
  const { accessToken, expiresAt, fields } = stored;
  const data = Buffer.from(
    JSON.stringify({ agent: policy.provider.providerId, accessToken, expiresAt, fields }),
  ).toString("base64");
  const files = [{ path: PROVIDER_ACCESS_FILE, data }];
  providerAccess(policy, files, now);
  return files;
}

const RunnerDeliveredFilesSchema = z.union([RunnerAgentCredentialFilesSchema, ProviderFiles]);

export const RunnerAgentCredentialSchema = z.strictObject({
  version: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  files: RunnerDeliveredFilesSchema.optional(),
});

export const RunnerCredentialRefreshRequestSchema = z.strictObject({
  accountId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/),
  commandId: z.string().min(1).max(128),
  afterVersion: RunnerAgentCredentialSchema.shape.version.optional(),
});

export const RunnerCredentialRefreshReplySchema = z.discriminatedUnion("state", [
  RunnerAgentCredentialSchema.required().extend({ state: z.literal("ready") }),
  z.strictObject({ state: z.literal("wait") }),
]);

export const RUNNER_CREDENTIAL_REFRESH_MS = 45_000;
export const RUNNER_CREDENTIAL_REFRESH_PROVIDER_MS = 30_000;

export type RunnerAgentCredentialFiles = z.infer<typeof RunnerAgentCredentialFilesSchema>;
export type RunnerAgentCredential = z.infer<typeof RunnerAgentCredentialSchema>;

export type RunnerAgentCredentialStore = {
  writeProvider?(
    account: RunnerAccount,
    policy: ProviderAccessPolicy,
    files: unknown,
    now: number,
  ): void;
  removeProvider?(account: RunnerAccount, provider: ProviderCapability): void;
  write(
    account: RunnerAccount,
    agent: string,
    files: RunnerAgentCredentialFiles,
    replace?: boolean,
  ): void;
  busy(account: RunnerAccount): boolean;
  remove(account: RunnerAccount, agent: string): void;
  removeIdle?(keep: ReadonlySet<string>): void;
};

export function providerAccessEnd(files: unknown): number | null {
  const access = parseProviderAccess(files);
  return "key" in access ? null : access.expiresAt;
}

function parseCredentialJson(value: string) {
  try {
    return JSON.parse(value);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}
