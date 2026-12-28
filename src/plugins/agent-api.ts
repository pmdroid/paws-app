import type { InferenceProtocol } from "../core";
import type { PluginDefinition, JsonValue } from "./api";

export type AgentCredentialFile = Readonly<{ path: string; data: string }>;
/* Invariant: Everything Paws stores for one sign-in. Core encrypts it and never reads inside it. */
export type AgentCredential = Readonly<{
  files: readonly AgentCredentialFile[];
  expiresAt: number;
}>;

type PerPlatform = string | Record<"linux-x64" | "linux-arm64", string>;

/* Security: Data, not code. Each VM installs exactly the packages of `lockfile` and starts `command`, a file inside `package`, without a shell. */
export interface AgentProgram {
  agent: string;
  /* Invariant: The version that the lockfile has for the program's package. */
  version: string;
  program: {
    package: PerPlatform;
    command: PerPlatform;
    args: string[];
    limitPhrases: string[];
    restoresSessions: boolean;
    /* Invariant: Older versions whose saved OpenCode sessions this version was tested to import. Others start a new session. */
    sessionVersions?: string[];
  };
  /* Why: The agent's own command line program, when Paws reviews with it. It comes from the same install. */
  review?: { package: PerPlatform; command: PerPlatform };
  /* Invariant: The text of a `bun.lock` that covers x64 and arm64. Its packages come from npm, each with an exact version and a sha512. */
  lockfile: string;
}

export interface AgentProvider {
  definition: Omit<PluginDefinition, "kind"> & Readonly<{ kind: "agent-provider" }>;
  label: string;
  program?: AgentProgram;
  runnerIntegrationId: string;
  signIns: readonly AgentSignIn[];
  defaultSignIn: Readonly<{ subscription?: string; api_key?: string }>;
  restoresSessions: boolean;
  models?(): readonly AgentModel[];
  /* Why: Paws adds newer models from models.dev to the list above, so a new model needs no new package. */
  modelsDev?: Readonly<{ provider: string; prefix: string }>;
  /* Why: A turn whose agent reports no cost is priced from models.dev. This names where a model
   * is listed there. Without it, Paws looks under `modelsDev.provider` with the model's own ID.
   */
  modelsDevModel?(model: string): Readonly<{ provider: string; model: string }> | null;
  /* Invariant: "sign-in-refused" stops new work on the account. An expired token never does.
   * On an account with extra usage on, a turn counts as "extra usage" only when a reading shows a
   * spent limit. Without a reader or a reading it stays "included".
   */
  usage?(credential: AgentCredential): Promise<AgentUsageResult>;
  /* Why: Says which providers' models the agent can use: those that speak one of its formats, the preferred one first. The key of its own maker works in the agent directly. */
  inference?: Readonly<{
    ownProvider?: string;
    protocols: readonly InferenceProtocol[];
    modelNote?(model: string): string | null;
  }>;
}

export type AgentSignIn =
  | AgentDeviceSignIn
  | AgentBrowserSignIn
  | AgentTokenSignIn
  | AgentApiKeySignIn;

export interface AgentRenewal {
  /* Invariant: "refused" only when the vendor says that this refresh token no longer works, because
   * the person then has to sign in again. Any other failure throws, and Paws tries again later.
   */
  refresh(credential: AgentCredential): Promise<AgentCredential | Readonly<{ state: "refused" }>>;
  /* Invariant: The files a runner may have. They never contain the refresh token. */
  runnerFiles(credential: AgentCredential): readonly AgentCredentialFile[];
  revoke?(credential: AgentCredential): Promise<void>;
  accountName?(credential: AgentCredential): string | null;
}

export interface AgentDeviceSignIn extends AgentRenewal {
  kind: "device";
  id: string;
  billing: "subscription";
  start(): Promise<AgentDevicePrompt>;
  poll(prompt: AgentDevicePrompt): Promise<AgentDeviceResult>;
}
export type AgentDevicePrompt = Readonly<{
  deviceId: string; // Security: secret, never shown
  userCode: string;
  verificationUri: string;
  intervalSeconds: number;
  expiresAt: number;
}>;
export type AgentDeviceResult =
  | Readonly<{ state: "pending"; intervalSeconds?: number }>
  | Readonly<{ state: "denied" | "expired" }>
  | Readonly<{ state: "signed-in"; credential: AgentCredential }>;

export interface AgentBrowserSignIn extends AgentRenewal {
  kind: "browser";
  quotaRecheckMs?: number;
  id: string;
  label: string;
  billing: "subscription";
  /* Invariant: Accounts signed in this way run only these models, and no other account runs them. */
  models?: readonly string[];
  /* Invariant: A boolean setting of this agent. Accounts signed in this way take a run only while it is on for the run. */
  neededSetting?: string;
  /* Invariant: An admin must accept this before a member can use the sign-in. */
  notice?: Readonly<{ text: string; url: string }>;
  start(
    options: Readonly<{ askConsentAgain: boolean }>,
  ): Promise<Readonly<{ url: string; flow: JsonValue }>>; // Security: `flow` is secret
  finish(
    flow: JsonValue,
    pastedAddress: string,
  ): Promise<
    | Readonly<{ state: "signed-in"; credential: AgentCredential }>
    | Readonly<{ state: "ask-consent-again"; message?: string }>
    | Readonly<{ state: "refused"; message: string; canRetry: boolean }>
  >;
}

export interface AgentTokenSignIn {
  kind: "token";
  id: string;
  billing: "subscription";
  help: string;
  tokenHealth?(
    credential: AgentCredential,
    now: number,
  ): { expiresAt: number; health: "healthy" | "expiring" } | null;
  check(token: string): Promise<AgentCredential | null>;
  /* Invariant: The access a runner gets. Core sets a short `expiresAt` and asks again while work runs. */
  runnerFiles(credential: AgentCredential): readonly AgentCredentialFile[];
}

export interface AgentApiKeySignIn {
  kind: "api-key";
  id: string;
  billing: "api_key";
  vendor: string;
  check(key: string): Promise<boolean>;
}

export type AgentModel = Readonly<{
  id: string;
  label: string;
  efforts: readonly string[];
  fast: boolean;
  /* Invariant: At most one model of an agent. Paws offers it until a runner reports the real default. */
  default?: true;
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
  | Readonly<{ state: "sign-in-refused"; retryAfterMs: number | null }>
  | Readonly<{
      state: "unavailable";
      code: "token-expired" | "no-access" | "vendor-error";
      message: string;
    }>;

export type AgentSessionRef = Readonly<{ sessionId: string; cwd: string }>;
export type AgentFileSession = Readonly<{
  kind: "files";
  validId(sessionId: string): boolean;
  find(
    list: (folder: string) => readonly string[],
    session: AgentSessionRef,
  ): readonly string[] | null;
  accepts(path: string, session: AgentSessionRef): boolean;
}>;

/* Invariant: Core runs these arguments against the installed agent program, without a shell. */
export type AgentCommandSession = Readonly<{
  kind: "commands";
  validId(sessionId: string): boolean;
  exportArgs(session: AgentSessionRef): readonly string[];
  /* Invariant: When an import can silently do nothing, require this exact stdout line before ACP load. */
  importConfirmation?(session: AgentSessionRef): string;
  importArgs(session: AgentSessionRef, file: string): readonly (readonly string[])[];
}>;
export type AgentSessionSupport = AgentFileSession | AgentCommandSession;
