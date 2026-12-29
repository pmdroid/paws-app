import type { InferenceProtocol, ModelFamily } from "../core";
import type { PluginActions, PluginDefinition, JsonValue } from "./api";
import type { OptionText } from "./option-text";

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
    /* Invariant: Older versions whose saved sessions this version was tested to import. Others start a new session. */
    sessionVersions?: string[];
  };
  /* Why: The agent's own command line program, when Paws reviews with it. It comes from the same install. */
  review?: { package: PerPlatform; command: PerPlatform };
  /* Invariant: The text of a `bun.lock` that covers x64 and arm64. Its packages come from npm, each with an exact version and a sha512. */
  lockfile: string;
}

export interface AgentProvider extends Partial<PluginActions> {
  definition: Omit<PluginDefinition, "kind"> & Readonly<{ kind: "agent-provider" }>;
  label: string;
  program?: AgentProgram;
  runnerIntegrationId: string;
  restoresSessions: boolean;
  /* Why: Paws offers its skills and hooks only to agents that take them. */
  skills: boolean;
  hooks: boolean;
  /* Why: Reviews run through the agent's own review command or as a normal session. Without a way, the agent can't review. */
  review: "command" | "session" | null;
  /* Why: What starts a review inside a session, such as "/review". Only for `review: "session"`. */
  reviewCommand?: string;
  models?(): readonly AgentModel[];
  /* Why: Lets "opus" in paws.yaml mean the newest model of that family. Null for an ID that names no family. */
  modelFamily?(model: string): ModelFamily | null;
  /* Why: Paws adds newer models from models.dev to the list above, so a new model needs no new package. */
  modelsDev?: Readonly<{ provider: string; prefix: string }>;
  /* Why: A turn whose agent reports no cost is priced from models.dev. This names where a model
   * is listed there. Without it, Paws looks under `modelsDev.provider` with the model's own ID.
   */
  modelsDevModel?(model: string): Readonly<{ provider: string; model: string }> | null;
  /* Why: An agent holds no login. It works with the providers that have a sign-in for it, and with
   * the keys of those that speak one of its formats, the preferred one first. The key of its own
   * maker works in the agent directly. Paws offers the usual provider first when an admin adds the agent. */
  inference: Readonly<{
    usualProvider: string;
    ownProvider?: string;
    protocols: readonly InferenceProtocol[];
    modelNote?(model: string): string | null;
  }>;
}

/* Invariant: Each has the text that the settings page shows for it. */
export type AgentSignIn = AgentDeviceSignIn | AgentBrowserSignIn | AgentTokenSignIn;

interface SignInUsage {
  /* Invariant: "sign-in-refused" stops new work on the account. An expired token never does.
   * On an account with extra usage on, a turn counts as "extra usage" only when a reading shows a
   * spent limit. Without a reader or a reading it stays "included".
   */
  usage?(credential: AgentCredential): Promise<AgentUsageResult>;
}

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

export interface AgentDeviceSignIn extends AgentRenewal, SignInUsage, OptionText {
  kind: "device";
  id: string;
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

export interface AgentBrowserSignIn extends AgentRenewal, SignInUsage, OptionText {
  kind: "browser";
  quotaRecheckMs?: number;
  id: string;
  /* Invariant: Accounts signed in this way run only these models, and no other account runs them. */
  models?: readonly string[];
  /* Invariant: A boolean setting of the provider's plugin. Accounts signed in this way take a run only while it is on for the run. */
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

/* Why: Its description also says how to get the token. */
export interface AgentTokenSignIn extends SignInUsage, OptionText {
  kind: "token";
  id: string;
  tokenHealth?(
    credential: AgentCredential,
    now: number,
  ): { expiresAt: number; health: "healthy" | "expiring" } | null;
  check(token: string): Promise<AgentCredential | null>;
  /* Invariant: The access a runner gets. Core sets a short `expiresAt` and asks again while work runs. */
  runnerFiles(credential: AgentCredential): readonly AgentCredentialFile[];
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
