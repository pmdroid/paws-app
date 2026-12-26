import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  X509Certificate,
  type KeyObject,
} from "node:crypto";
import { z } from "zod";
import { ProviderCapabilitySchema, type RunnerAccount, type ProviderCapability } from "./accounts";
import { legacyAgent, type RunnerCodingAgent } from "./agents";

const API_KEY_FILE = ".paws/api-key.json";
export const GOOGLE_AI_PLAN_CREDENTIAL_FILE = ".paws/opencode-google-ai-plan.json";

export const RUNNER_AGENT_CREDENTIAL_FILES: Record<RunnerCodingAgent, readonly string[]> = {
  claude: [
    ".claude/.credentials.json",
    ".claude/.claude.json",
    ".claude/paws-oauth.json",
    API_KEY_FILE,
  ],
  codex: [".codex/auth.json", API_KEY_FILE],
  grok: [".grok/auth.json", API_KEY_FILE],
  opencode: [
    ".local/share/opencode/auth.json",
    ".paws/opencode-credential.json",
    GOOGLE_AI_PLAN_CREDENTIAL_FILE,
    API_KEY_FILE,
  ],
};

export type RunnerAgentSignIn = "central" | "api_key" | "oauth_token";

export const RunnerAgentCredentialFilesSchema = z
  .array(
    z.object({
      path: z.enum(Object.values(RUNNER_AGENT_CREDENTIAL_FILES).flat() as [string, ...string[]]),
      data: z.base64().max(262_144),
    }),
  )
  .max(4);

export const PROVIDER_ACCESS_FILE = ".paws/agent-credential.json";

// Security: Keep plugin credentials out of the built-in upload and refresh-return schemas.
const ProviderFiles = z.tuple([
  z.strictObject({ path: z.literal(PROVIDER_ACCESS_FILE), data: z.base64().max(262_144) }),
]);

const ProviderKey = z.strictObject({
  agent: ProviderCapabilitySchema.shape.providerId.refine((agent) => !legacyAgent(agent)),
  kind: z.literal("api_key"),
  key: z
    .string()
    .min(1)
    .max(4096)
    .regex(/^[!-~]+$/),
});

const ProviderAccess = z.strictObject({
  agent: ProviderCapabilitySchema.shape.providerId.refine((agent) => !legacyAgent(agent)),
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

export const RunnerAgentCredentialSchema = z.strictObject({
  version: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  sealed: z.base64url().max(1_048_576).optional(),
});

export const RunnerAgentCredentialUploadSchema = z.object({
  accountId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/),
  version: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  files: RunnerAgentCredentialFilesSchema,
});

export const RunnerCredentialRefreshRequestSchema = z.strictObject({
  accountId: RunnerAgentCredentialUploadSchema.shape.accountId,
  commandId: z.string().min(1).max(128),
  afterVersion: RunnerAgentCredentialSchema.shape.version.optional(),
});

export const RunnerCredentialRefreshReturnSchema = RunnerCredentialRefreshRequestSchema.omit({
  afterVersion: true,
}).extend({
  leaseId: z.uuid(),
  files: RunnerAgentCredentialFilesSchema,
});

export const RunnerCredentialRefreshReplySchema = z.discriminatedUnion("state", [
  RunnerAgentCredentialSchema.required().extend({ state: z.literal("ready") }),
  RunnerAgentCredentialSchema.required().extend({
    state: z.literal("refresh"),
    leaseId: z.uuid(),
  }),
  z.strictObject({ state: z.literal("wait") }),
]);

export const RUNNER_CREDENTIAL_REFRESH_MS = 45_000;
export const RUNNER_CREDENTIAL_REFRESH_PROVIDER_MS = 30_000;

export const RunnerAgentCredentialReceiptSchema = z.strictObject({
  result: z.enum(["written", "stale_version"]),
});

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
    agent: RunnerCodingAgent,
    files: RunnerAgentCredentialFiles,
    replace?: boolean,
  ): void;
  validate?(agent: RunnerCodingAgent, files: RunnerAgentCredentialFiles): void;
  hasHome?(account: RunnerAccount): boolean;
  busy(account: RunnerAccount): boolean;
  readReturned?(account: RunnerAccount, executionId: string): Buffer | null;
  dropReturned?(account: RunnerAccount, executionId: string): void;
  leased?(account: RunnerAccount, agent: RunnerCodingAgent): boolean;
  clearSignIn?(account: RunnerAccount, agent: RunnerCodingAgent): void;
  remove(account: RunnerAccount, agent: RunnerCodingAgent): void;
};

export function fixedRunnerSignIn(files: RunnerAgentCredentialFiles) {
  return files.some(
    (file) => file.path === API_KEY_FILE || file.path === ".claude/paws-oauth.json",
  );
}

export function agentCredentialDigest(files: RunnerAgentCredentialFiles): string {
  return createHash("sha256")
    .update(JSON.stringify(files.toSorted((a, b) => a.path.localeCompare(b.path))))
    .digest("hex");
}

const HKDF_INFO = Buffer.from("paws-runner-agent-credential-v1");

function contentKey(secret: Buffer, ephemeral: Buffer): Buffer {
  return Buffer.from(hkdfSync("sha256", secret, ephemeral, HKDF_INFO, 32));
}

export function sealForRunner(certificatePem: string, plaintext: string, context: string): string {
  const recipient = new X509Certificate(certificatePem).publicKey;
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const ephemeral = publicKey.export({ type: "spki", format: "der" });
  const key = contentKey(diffieHellman({ privateKey, publicKey: recipient }), ephemeral);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv).setAAD(Buffer.from(context));
  const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const header = Buffer.alloc(2);
  header.writeUInt16BE(ephemeral.length);
  return Buffer.concat([header, ephemeral, iv, cipher.getAuthTag(), body]).toString("base64url");
}

export function openForRunner(privateKey: string | KeyObject, sealed: string, context: string) {
  const bytes = Buffer.from(sealed, "base64url");
  const length = bytes.readUInt16BE(0);
  const ephemeral = bytes.subarray(2, 2 + length);
  const iv = bytes.subarray(2 + length, 14 + length);
  const tag = bytes.subarray(14 + length, 30 + length);
  const own = typeof privateKey === "string" ? createPrivateKey(privateKey) : privateKey;
  const peer = createPublicKey({ key: ephemeral, format: "der", type: "spki" });
  const key = contentKey(diffieHellman({ privateKey: own, publicKey: peer }), ephemeral);
  const decipher = createDecipheriv("aes-256-gcm", key, iv).setAAD(Buffer.from(context));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(bytes.subarray(30 + length)), decipher.final()]).toString(
    "utf8",
  );
}

export function agentCredentialContext(commandId: string, accountId: string, version: number) {
  return `paws-agent-credential:${commandId}:${accountId}:${version}`;
}

export function agentCredentialReturnContext(executionId: string) {
  return `paws-agent-credential-return:${executionId}`;
}

const OPENCODE_AUTH = ".paws/opencode-credential.json";
const GROK_AUTH = ".grok/auth.json";

export function retiredAgentAccess(agent: string, files: RunnerAgentCredentialFiles) {
  if (agent !== "grok") return null;
  const [file] = files;
  if (files.length !== 1 || file?.path !== GROK_AUTH)
    throw new Error("Unsupported central credential");
  const auth = JSON.parse(Buffer.from(file.data, "base64").toString());
  auth.refresh_token = null;
  return [{ ...file, data: Buffer.from(JSON.stringify(auth)).toString("base64") }];
}

export function accessCredentialExpiry(files: RunnerAgentCredentialFiles): number | null {
  if (files.some((file) => file.path === PROVIDER_ACCESS_FILE)) {
    const access = parseProviderAccess(files);
    return "key" in access ? null : access.expiresAt;
  }
  const claude = files.find((entry) => entry.path === ".claude/.credentials.json");
  if (claude) {
    const oauth = parseCredentialJson(Buffer.from(claude.data, "base64").toString())?.claudeAiOauth;
    return oauth?.refreshToken === null ? time(oauth.expiresAt) : null;
  }
  const opencode = files.find(
    (entry) => entry.path === OPENCODE_AUTH || entry.path === GOOGLE_AI_PLAN_CREDENTIAL_FILE,
  );
  if (opencode) {
    const auth = JSON.parse(Buffer.from(opencode.data, "base64").toString());
    if (auth.type !== "oauth" || auth.refresh !== "") return null;
    if (!Number.isFinite(auth.expires)) throw new Error("Missing access token expiry");
    return auth.expires;
  }
  const file = files.find((entry) => entry.path === ".codex/auth.json");
  if (!file) return null;
  const auth = parseCredentialJson(Buffer.from(file.data, "base64").toString());
  if (!auth) throw new Error("Invalid Codex sign-in");
  if (auth.tokens?.refresh_token !== "") return null;
  const expires = time(jwtTimes(auth.tokens.access_token).exp, 1000);
  if (expires === null) throw new Error("Missing access token expiry");
  return expires;
}

export function rotatingRunnerCredential(files: RunnerAgentCredentialFiles) {
  if (fixedRunnerSignIn(files)) return null;
  const file = files.find(
    (entry) => entry.path === ".claude/.credentials.json" || entry.path === ".codex/auth.json",
  );
  if (!file) return null;
  const auth = parseCredentialJson(Buffer.from(file.data, "base64").toString());
  const claude = file.path === ".claude/.credentials.json";
  const oauth = claude ? auth?.claudeAiOauth : auth?.tokens;
  const refresh = claude ? oauth?.refreshToken : oauth?.refresh_token;
  if (typeof refresh !== "string" || !refresh) return null;
  const access = claude ? oauth.accessToken : oauth.access_token;
  const claims = jwtTimes(access);
  const expiresAt = claude ? time(oauth.expiresAt) : time(claims.exp, 1000);
  const issuedAt =
    time(claims.iat, 1000) ?? (claude ? expiresAt : time(Date.parse(auth.last_refresh)));
  return {
    agent: claude ? ("claude" as const) : ("codex" as const),
    deviceAccount:
      !claude && typeof oauth.account_id === "string" && oauth.account_id ? oauth.account_id : null,
    access: typeof access === "string" ? access : null,
    expiresAt,
    issuedAt,
    accessFiles: () =>
      files.map((entry) => {
        if (entry !== file) return entry;
        if (claude) oauth.refreshToken = null;
        else oauth.refresh_token = "";
        return { ...entry, data: Buffer.from(JSON.stringify(auth)).toString("base64") };
      }),
  };
}

function time(value: unknown, scale = 1): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value * scale : null;
}

function parseCredentialJson(value: string) {
  try {
    return JSON.parse(value);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

function jwtTimes(value: unknown): { iat?: unknown; exp?: unknown } {
  if (typeof value !== "string") return {};
  const payload = value.split(".")[1];
  if (!payload) return {};
  return parseCredentialJson(Buffer.from(payload, "base64url").toString()) ?? {};
}

export const ClaudeOAuthTokenSchema = z.strictObject({
  kind: z.literal("oauth_token"),
  token: z.string().regex(/^sk-ant-oat01-[A-Za-z0-9_-]+$/),
  createdAt: z.number(),
  expiresAt: z.number(),
});

export function claudeTokenHealth(expiresAt: number, now: number): "healthy" | "expiring" {
  return expiresAt - now <= 14 * 86400000 ? "expiring" : "healthy";
}
