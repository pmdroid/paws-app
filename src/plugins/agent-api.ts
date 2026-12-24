import type { PluginDefinition, JsonValue, PluginSettingsSpec } from "./api";

export type AgentCredentialFile = Readonly<{ path: string; data: string }>; // base64
/** Everything Paws stores for one sign-in. Core encrypts it and never reads inside it. */
export type AgentCredential = Readonly<{
  files: readonly AgentCredentialFile[];
  expiresAt: number;
}>;

export interface AgentProvider {
  definition: Omit<PluginDefinition, "kind"> & Readonly<{ kind: "agent-provider" }>;
  label: string;
  settings: PluginSettingsSpec;
  /** Names an integration that ships in the runner. Never a command or a package. */
  runnerIntegrationId: string;
  signIns: readonly AgentSignIn[];
  /** For accounts that have no stored sign-in ID. */
  defaultSignIn: Readonly<{ subscription?: string; api_key?: string }>;
  /** The paths and commands for this stay on the runner. */
  restoresSessions: boolean;
  models?(): readonly AgentModel[];
  /** Left out: the account says that this agent doesn't report usage. */
  usage?(credential: AgentCredential): Promise<AgentUsageResult>;
}

export type AgentSignIn =
  | AgentDeviceSignIn
  | AgentBrowserSignIn
  | AgentTokenSignIn
  | AgentApiKeySignIn;

/** Shared by the sign-ins whose access token Paws renews. */
export interface AgentRenewal {
  refresh(credential: AgentCredential): Promise<AgentCredential>;
  /** The files a runner may have. They never contain the refresh token. */
  runnerFiles(credential: AgentCredential): readonly AgentCredentialFile[];
  revoke?(credential: AgentCredential): Promise<void>;
  /** What the Agent accounts page may show, such as an email address. */
  accountName?(credential: AgentCredential): string | null;
}

/** The member opens a page and enters a code. */
export interface AgentDeviceSignIn extends AgentRenewal {
  kind: "device";
  id: string;
  billing: "subscription";
  start(): Promise<AgentDevicePrompt>;
  poll(prompt: AgentDevicePrompt): Promise<AgentDeviceResult>;
}
export type AgentDevicePrompt = Readonly<{
  deviceId: string; // secret, never shown
  userCode: string;
  verificationUri: string;
  intervalSeconds: number;
  expiresAt: number;
}>;
export type AgentDeviceResult =
  | Readonly<{ state: "pending"; intervalSeconds?: number }>
  | Readonly<{ state: "denied" | "expired" }>
  | Readonly<{ state: "signed-in"; credential: AgentCredential }>;

/** The member signs in on a page and pastes the address it ends on. */
export interface AgentBrowserSignIn extends AgentRenewal {
  kind: "browser";
  id: string;
  billing: "subscription";
  /** An admin must accept this before a member can use the sign-in. */
  notice?: Readonly<{ text: string; url: string }>;
  start(
    options: Readonly<{ askConsentAgain: boolean }>,
  ): Promise<Readonly<{ url: string; flow: JsonValue }>>; // `flow` is secret
  finish(
    flow: JsonValue,
    pastedAddress: string,
  ): Promise<
    | Readonly<{ state: "signed-in"; credential: AgentCredential }>
    | Readonly<{ state: "ask-consent-again"; message?: string }>
    | Readonly<{ state: "refused"; message: string; canRetry: boolean }>
  >;
}

/** The member pastes a long-lived token. */
export interface AgentTokenSignIn {
  kind: "token";
  id: string;
  billing: "subscription";
  help: string;
  /** Null when the vendor refuses it. Throws when the vendor can't be reached. */
  check(token: string): Promise<AgentCredential | null>;
}

export interface AgentApiKeySignIn {
  kind: "api-key";
  id: string;
  billing: "api_key";
  vendor: string; // "Anthropic", for messages
  /** False when the vendor refuses it. Throws when the vendor can't be reached. */
  check(key: string): Promise<boolean>;
}

export type AgentModel = Readonly<{
  id: string;
  label: string;
  efforts: readonly string[]; // empty: no effort choice
  fast: boolean;
}>;
export type AgentUsageResult =
  | Readonly<{
      state: "ok";
      limits: readonly Readonly<{
        window: string;
        usedPercent: number;
        resetsAt: number | null;
      }>[];
    }>
  /** The vendor refused the sign-in. Core marks the account as expired, which stops new work on it.
      Null: core waits for a new sign-in and doesn't retry. */
  | Readonly<{ state: "sign-in-refused"; retryAfterMs: number | null }>
  /** Only the usage reading is old. The account can still get work. */
  | Readonly<{
      state: "unavailable";
      code: "token-expired" | "no-access" | "vendor-error";
      message: string;
    }>;

export type AgentSessionRef = Readonly<{ sessionId: string; cwd: string }>;
/** Relative to the agent home. list returns entry names, with a trailing slash for directories.
 * Return the required session file first, followed by any optional files. */
export type AgentFileSession = Readonly<{
  kind: "files";
  validId(sessionId: string): boolean;
  find(
    list: (folder: string) => readonly string[],
    session: AgentSessionRef,
  ): readonly string[] | null;
  accepts(path: string, session: AgentSessionRef): boolean;
}>;

/** Core runs these arguments against the installed agent program, without a shell. */
export type AgentCommandSession = Readonly<{
  kind: "commands";
  validId(sessionId: string): boolean;
  exportArgs(session: AgentSessionRef): readonly string[];
  /** When an import can silently do nothing, require this exact stdout line before ACP load. */
  importConfirmation?(session: AgentSessionRef): string;
  importArgs(session: AgentSessionRef, file: string): readonly (readonly string[])[];
}>;
export type AgentSessionSupport = AgentFileSession | AgentCommandSession;
