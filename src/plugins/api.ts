// The built-in plugin contract contains only data types and the definition helper.
export const PLUGIN_API_VERSION = 1;
export const PLUGIN_KINDS = ["stage", "vm-provider", "issue-provider"] as const;

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | Readonly<{ [key: string]: JsonValue }>;

export type PluginDefinition = Readonly<{
  kind: (typeof PLUGIN_KINDS)[number];
  name: string;
  apiVersion: typeof PLUGIN_API_VERSION;
  implementationVersion: string;
  needs: readonly string[];
  configSchema: boolean | Readonly<Record<string, JsonValue>>;
}>;

export function definePlugin<const T extends PluginDefinition>(definition: T): T {
  return definition;
}

// VM adapters describe provider operations, not scheduling, storage, or enrollment.
export type VmCreateSpec = Readonly<{
  cpu?: number;
  memoryGb?: number;
  diskGb?: number;
  image?: string;
  standalone?: true;
  snapshot?: string;
  // Host-generated first-boot data; never taken from repository settings.
  startupData?: string;
  // Optional trusted runner release image selected by the host, not the repository.
  runnerImage?: string;
}>;

export type ProviderVmRef = Readonly<{ name: string; id: string }>;
export type ProviderVmState =
  | "running"
  | "starting"
  | "stopped"
  | "paused"
  | "stopping"
  | "error"
  | "unknown"
  | "missing";
export type VmExecResult = Readonly<{ exitCode: number; stdout: string; stderr: string }>;

export type VmLifecycleStage =
  | "allocating"
  | "securing_network"
  | "booting"
  | "installing_packages"
  | "installing_runner"
  | "waiting_for_runner"
  | "sleeping"
  | "waking"
  | "removing";

export type VmLifecycleFailureCode =
  | "provider_unavailable"
  | "network_policy"
  | "install_failed"
  | "timed_out";

export type VmLifecycleEvent =
  | { stage: VmLifecycleStage }
  | { stage: "failed"; code: VmLifecycleFailureCode };

export interface VmLifecycleReporter {
  report(event: VmLifecycleEvent): Promise<void>;
}

export interface VmAdapter {
  // The host chooses both values. After an uncertain create, look up that same name.
  create(
    name: string,
    spec: VmCreateSpec,
    operationId: string,
    reporter?: VmLifecycleReporter,
  ): Promise<ProviderVmRef>;
  status(name: string): Promise<ProviderVmState>;
  delete(name: string, reporter?: VmLifecycleReporter): Promise<"deleted" | "missing">;
  // Apply or verify the provider's inbound firewall. Failure must block readiness.
  closeInbound?(name: string): Promise<void>;
  sleep?(name: string, reporter?: VmLifecycleReporter): Promise<void>;
  wake?(name: string, reporter?: VmLifecycleReporter): Promise<void>;
  exec?(name: string, command: string, options: { timeoutMs: number }): Promise<VmExecResult>;
}

/** Provider owns setup; the host keeps the claim, enrollment secret and ready decision. */
export type VmRemoteInstallStatus = "started" | "running" | "succeeded" | "failed";

export type VmRemoteInstall = Readonly<{
  reporter?: VmLifecycleReporter;
  name: string;
  deadlineAt: number;
  now(): number;
  wait(ms: number): Promise<void>;
  assertCurrent(): Promise<void>;
  /** Shared, pinned installer bound by the host to this VM and claim. */
  begin(): Promise<VmRemoteInstallStatus>;
  inspect(): Promise<VmRemoteInstallStatus>;
}>;

export type VmRunnerBootstrap =
  | Readonly<{
      kind: "remote-exec";
      install(context: VmRemoteInstall): Promise<void>;
    }>
  | Readonly<{
      kind: "first-boot";
      plan(): Readonly<{ image: string; startPoweredOff: true }>;
      render(context: VmFirstBootContext): string;
    }>;

export type VmFirstBootContext = Readonly<{
  name: string;
  operationId: string;
  runnerVersion: string;
  generation: number;
  enrollment: Readonly<{ token: string; expiresAt: number }>;
}>;

export type VmSettingsDescription = Readonly<{
  scope: "workspace" | "installation";
  restartRequired: boolean;
  fields: readonly Readonly<{
    id: string;
    label: string;
    type: "boolean" | "text" | "password";
    help?: string;
    required?: boolean;
    pattern?: string;
    choices?: readonly Readonly<{ value: string; label: string }>[];
  }>[];
}>;

// Issue providers bring work in from an outside issue system. They verify and normalise what the
// source sends; core keeps de-duplication, replay handling, authorisation and who owns the work.
// Conversations (questions, answers, messages) and provider extras such as plan sub-issues are not
// part of this contract.

/** What happened to an outside issue, after the provider verified where it came from. */
export type IssueLifecycleEvent = "start_requested" | "issue_changed" | "issue_closed";

/** Who acted in the source, by the source's own user id. Core decides what they may do. */
export type IssueProviderActor = Readonly<{ id: string }>;

/**
 * One verified source event. `instance` names the provider installation it came through,
 * `externalId` is the source's immutable issue id and `eventId` is stable for the same event, so a
 * redelivery or a poll that sees it again is the same event. `actor` is null when the source does
 * not say who acted; core refuses a start without one.
 */
export type IssueProviderEvent = Readonly<{
  instance: string;
  eventId: string;
  externalId: string;
  /** The readable key, such as `PAS-123`, when the source sent it. */
  key: string | null;
  event: IssueLifecycleEvent;
  actor: IssueProviderActor | null;
  /** When the source says the event happened. Core drops an event older than one it handled. */
  occurredAtMs: number;
  /** For `issue_closed`: whether the issue was done or cancelled. */
  outcome?: "completed" | "cancelled";
}>;

/** A raw webhook delivery, as the host read it. Providers check the signature themselves. */
export type IssueWebhookRequest = Readonly<{
  headers: Readonly<Record<string, string>>;
  body: Uint8Array;
  receivedAtMs: number;
}>;

/**
 * What the provider made of a webhook. Events exist only on a verified delivery: an unverified one
 * names why and carries nothing.
 */
export type IssueWebhookResult =
  | Readonly<{
      verified: false;
      reason: "missing_signature" | "bad_signature" | "stale" | "missing_secret" | "bad_payload";
    }>
  | Readonly<{
      verified: true;
      /** The source's delivery id, when it sends one. */
      deliveryId: string | null;
      events: readonly IssueProviderEvent[];
    }>;

/** A catch-up read. `cursor` is opaque to core and comes back on the next poll. */
export type IssuePollResult = Readonly<{
  events: readonly IssueProviderEvent[];
  cursor: string | null;
}>;

/** What the agent is told about the issue. */
export type IssueProviderBrief = Readonly<{
  externalId: string;
  key: string;
  title: string;
  description: string | null;
  acceptanceCriteria?: string | null;
  url?: string | null;
}>;

/** A person the source knows, as far as Paws needs to match them to a workspace member. */
export type ResolvedIssueActor = Readonly<{
  id: string;
  name: string | null;
  email: string | null;
}>;

export type IssueProviderStatus = "started" | "in_review" | "done" | "cancelled";

export type IssuePullRequestLink = Readonly<{
  repository: string;
  number: number;
  url: string;
  state: "open" | "closed" | "merged";
}>;

/** Whether the provider can take intake now. A disconnected provider takes none. */
export type IssueProviderConnection =
  | Readonly<{ connected: true }>
  | Readonly<{ connected: false; reason: string }>;

/** One row for Doctor. */
export type IssueProviderHealthRow = Readonly<{
  id: string;
  label: string;
  ok: boolean;
  detail?: string;
}>;

export type IssueRequestOptions = Readonly<{ signal?: AbortSignal }>;

export interface IssueProvider {
  /** Verify a delivery, then normalise it. Never returns events for an unverified body. */
  webhook(request: IssueWebhookRequest): Promise<IssueWebhookResult>;
  /** Read what changed since `cursor`, null on the first poll. */
  poll(cursor: string | null, options?: IssueRequestOptions): Promise<IssuePollResult>;
  /** The issue as a brief, or null when it no longer exists or can't be read. */
  load(externalId: string, options?: IssueRequestOptions): Promise<IssueProviderBrief | null>;
  /** The external ids of the issues that block this one. */
  dependencies?(externalId: string, options?: IssueRequestOptions): Promise<readonly string[]>;
  /** Who the actor is, or null when the source doesn't know them. */
  resolveActor(
    actor: IssueProviderActor,
    options?: IssueRequestOptions,
  ): Promise<ResolvedIssueActor | null>;
  setStatus(
    externalId: string,
    status: IssueProviderStatus,
    options?: IssueRequestOptions,
  ): Promise<void>;
  /** Leave a link to the Paws session on the issue when work starts. */
  postSessionLink(
    externalId: string,
    link: Readonly<{ url: string; title: string }>,
    options?: IssueRequestOptions,
  ): Promise<void>;
  /** Link the issue and a pull request when it opens or changes state. */
  linkPullRequest(
    externalId: string,
    pull: IssuePullRequestLink,
    options?: IssueRequestOptions,
  ): Promise<void>;
  /** The line a pull request body needs to close the issue, such as `Fixes PAS-123`. */
  closingKeyword(issue: Readonly<{ externalId: string; key: string }>): string;
  connection(): Promise<IssueProviderConnection>;
  health?(): Promise<readonly IssueProviderHealthRow[]>;
}

/** An installed issue provider. `instance` names it in its webhook address and its events. */
export type IssueProviderInstance = Readonly<{
  instance: string;
  definition: PluginDefinition & Readonly<{ kind: "issue-provider" }>;
  provider: IssueProvider;
  /** How often core polls for what webhooks missed. */
  pollIntervalMs?: number;
}>;
