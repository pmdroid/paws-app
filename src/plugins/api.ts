export const PLUGIN_API_VERSION = 1;
export const PLUGIN_KINDS = [
  "stage",
  "vm-provider",
  "issue-provider",
  "agent-provider",
  "exporter",
] as const;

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
  vm?: Readonly<{ label: string; secret: { name: string; label: string }; member?: boolean }>;
  configuration?: Readonly<{
    schemaVersion: number;
    defaults?: Readonly<Record<string, JsonValue>>;
    repoOverrideKeys: readonly string[];
    secretSlots?: readonly { id: string; credentialKind: string }[];
  }>;
  configSchema: boolean | Readonly<Record<string, JsonValue>>;
}>;

export function definePlugin<const T extends PluginDefinition>(definition: T): T {
  return definition;
}

export type VmCreateSpec = Readonly<{
  cpu?: number;
  memoryGb?: number;
  diskGb?: number;
  image?: string;
  standalone?: true;
  snapshot?: string;
  // Security: Host-generated first-boot data; never taken from repository settings.
  startupData?: string;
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
  // Invariant: The host chooses both values. After an uncertain create, look up that same name.
  create(
    name: string,
    spec: VmCreateSpec,
    operationId: string,
    reporter?: VmLifecycleReporter,
  ): Promise<ProviderVmRef>;
  status(name: string): Promise<ProviderVmState>;
  delete(name: string, reporter?: VmLifecycleReporter): Promise<"deleted" | "missing">;
  // Invariant: Apply or verify the provider's inbound firewall. Failure must block readiness.
  closeInbound?(name: string): Promise<void>;
  sleep?(name: string, reporter?: VmLifecycleReporter): Promise<void>;
  wake?(name: string, reporter?: VmLifecycleReporter): Promise<void>;
  exec?(name: string, command: string, options: { timeoutMs: number }): Promise<VmExecResult>;
}

export type VmRemoteInstallStatus = "started" | "running" | "succeeded" | "failed";

export type VmRemoteInstall = Readonly<{
  reporter?: VmLifecycleReporter;
  name: string;
  deadlineAt: number;
  now(): number;
  wait(ms: number): Promise<void>;
  assertCurrent(): Promise<void>;
  begin(): Promise<VmRemoteInstallStatus>;
  inspect(): Promise<VmRemoteInstallStatus>;
}>;

export type VmRunnerBootstrap =
  | Readonly<{
      kind: "remote-exec";
      prepare?(name: string, timeoutMs: number): Promise<void>;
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

export type VmSettingsDescription = PluginSettingsSpec;
export type PluginSettingsSpec = Readonly<{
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

export type IssueLifecycleEvent = "start_requested" | "issue_changed" | "issue_closed";

export type IssueProviderActor = Readonly<{ id: string }>;

/* Why: One verified source event. `instance` names the provider installation it came through, `externalId` is the source's immutable issue id and `eventId` is stable for the same event, so a redelivery or a poll that sees it again is the same event. `actor` is null when the source does not say who acted; core refuses a start without one. */
export type IssueProviderEvent = Readonly<{
  instance: string;
  eventId: string;
  externalId: string;
  key: string | null;
  event: IssueLifecycleEvent;
  actor: IssueProviderActor | null;
  occurredAtMs: number;
  notBeforeMs?: number;
  outcome?: "completed" | "cancelled" | "withdrawn";
}>;

export type IssueWebhookRequest = Readonly<{
  headers: Readonly<Record<string, string>>;
  body: Uint8Array;
  receivedAtMs: number;
}>;

export type IssueConnectionChange = Readonly<{
  instance: string;
  eventId: string;
  change: "revoked" | "access_changed" | "notification";
  externalId?: string;
  occurredAtMs: number;
}>;

export type IssueWebhookResult =
  | Readonly<{
      verified: false;
      reason: "missing_signature" | "bad_signature" | "stale" | "missing_secret" | "bad_payload";
    }>
  | Readonly<{
      verified: true;
      deliveryId: string | null;
      events: readonly IssueProviderEvent[];
      sessionEvents?: readonly SessionMirrorInboundEvent[];
      connectionChanges?: readonly IssueConnectionChange[];
    }>;

export type IssuePollResult = Readonly<{
  events: readonly IssueProviderEvent[];
  cursor: string | null;
  sessionEvents?: readonly SessionMirrorInboundEvent[];
  connectionChanges?: readonly IssueConnectionChange[];
}>;

export type IssueProviderBrief = Readonly<{
  openChildIds?: readonly string[];
  externalId: string;
  key: string;
  title: string;
  description: string | null;
  acceptanceCriteria?: string | null;
  url?: string | null;
  team?: IssueScopeRef | null;
  project?: IssueScopeRef | null;
  labels?: readonly string[];
  projectLead?: string | null;
}>;

export type IssueScopeRef = Readonly<{ id: string; name: string | null }>;

export type IssueDependency =
  | string
  | Readonly<{ externalId: string; labels?: readonly string[]; closed?: boolean }>;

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

export type IssueProviderConnection =
  | Readonly<{ connected: true }>
  | Readonly<{ connected: false; reason: string }>;

export type IssueProviderHealthRow = Readonly<{
  id: string;
  label: string;
  ok: boolean;
  detail?: string;
  fix?: string;
}>;

export type IssueRequestOptions = Readonly<{ signal?: AbortSignal }>;

export type IssueFollowUps = Readonly<{
  key: string;
  externalId: string;
  kind: "plan" | "finding" | "left_for_later";
  repository: string | null;
  drafts: readonly Readonly<{
    title: string;
    description: string;
    acceptanceCriteria: readonly string[];
    blockedBy: readonly number[];
  }>[];
}>;

export type FiledFollowUp = Readonly<{ externalId: string; key: string; url: string | null }>;

export interface IssueProvider {
  /* Invariant: Verify a delivery, then normalise it. Never returns events for an unverified body. */
  webhook(request: IssueWebhookRequest): Promise<IssueWebhookResult>;
  poll(cursor: string | null, options?: IssueRequestOptions): Promise<IssuePollResult>;
  closeHandled?(externalId: string, occurredAtMs: number): Promise<void>;
  prepareStart?(externalId: string, eventId: string, occurredAtMs: number): Promise<boolean>;
  startAllowed?(
    externalId: string,
    request: { eventId: string; occurredAtMs: number; finalAttempt: boolean },
  ): Promise<boolean>;
  load(externalId: string, options?: IssueRequestOptions): Promise<IssueProviderBrief | null>;
  canReadTeam?(teamId: string, options?: IssueRequestOptions): Promise<boolean>;
  dependencies?(
    externalId: string,
    options?: IssueRequestOptions,
  ): Promise<readonly IssueDependency[]>;
  readonly recheckBlockers?: boolean;
  // Security: Downloads must independently enforce the declared HTTPS origin and refuse redirects.
  readonly files?: {
    origin: string;
    download(input: {
      url: string;
      signal: AbortSignal;
    }): Promise<{ filename: string; bytes: Uint8Array }>;
  };
  projectOverview?(externalId: string, options?: IssueRequestOptions): Promise<string | null>;
  repositoryHints?(
    externalId: string,
    options?: IssueRequestOptions,
  ): Promise<{
    mentions: string[];
    issueLabels: string[];
    parentLabels: string[];
    projectLabels: string[];
  } | null>;
  suggestRepositories?(
    externalId: string,
    repositories: readonly string[],
    options?: IssueRequestOptions,
  ): Promise<readonly Readonly<{ repository: string; confidence: number }>[]>;
  resolveActor(
    actor: IssueProviderActor,
    options?: IssueRequestOptions,
  ): Promise<ResolvedIssueActor | null>;
  setStatus(
    externalId: string,
    status: IssueProviderStatus,
    options?: IssueRequestOptions,
  ): Promise<void>;
  postSessionLink(
    externalId: string,
    link: Readonly<{ url: string; title: string }>,
    options?: IssueRequestOptions,
  ): Promise<void>;
  linkPullRequest(
    externalId: string,
    pull: IssuePullRequestLink,
    options?: IssueRequestOptions,
  ): Promise<void>;
  fileFollowUps?(
    request: IssueFollowUps,
    options?: IssueRequestOptions,
  ): Promise<readonly FiledFollowUp[]>;
  closingKeyword(issue: Readonly<{ externalId: string; key: string }>): string;
  connection(): Promise<IssueProviderConnection>;
  health?(): Promise<readonly IssueProviderHealthRow[]>;
}

type SessionMirrorEventBase = Readonly<{
  /* Why: Stable for the same event. Delivery is at least once, so the mirror drops a repeat by it. */
  eventId: string;
  sessionId: string;
  itemId: string;
  issue: Readonly<{ externalId: string; key: string }>;
  sequence: number;
  occurredAtMs: number;
  /* Invariant: How much of the session the person who asked for the work wants to see: their own choice, or the workspace default. Without it the mirror uses its own setting. */
  level?: SessionMirrorLevel;
}>;

export type SessionMirrorLevel = "quiet" | "standard" | "detailed";

export type SessionMirrorPlanStep = Readonly<{
  content: string;
  status: "pending" | "inProgress" | "completed" | "canceled";
}>;

export type SessionMirrorEvent = SessionMirrorEventBase &
  (
    | Readonly<{ kind: "session_started" }>
    | Readonly<{
        kind: "thought" | "action" | "response" | "error";
        body: string;
        origin?: Readonly<{ instance: string; eventId: string }>;
        /* Invariant: Set on a response that comes before the one that finishes the session. A mirror whose system ends a session at a response shows it without ending the session. */
        interim?: true;
      }>
    | Readonly<{ kind: "plan"; steps: readonly SessionMirrorPlanStep[] }>
    | Readonly<{
        kind: "question_opened";
        questionId: string;
        body: string;
        options: readonly Readonly<{ value: string; label: string }>[];
        answerable: boolean;
      }>
    | Readonly<{
        kind: "question_answered";
        questionId: string;
        answer: string;
        answeredByName?: string | null;
      }>
    | Readonly<{ kind: "waiting_on_person"; reason: string }>
    | Readonly<{ kind: "summary"; body: string }>
    | Readonly<{
        kind: "session_ended";
        outcome: "completed" | "merged" | "cancelled" | "failed";
      }>
  );

export type SessionMirrorEventKind = SessionMirrorEvent["kind"];

/* Why: What a person did in the mirrored session, after the provider verified where it came from. Core treats each exactly like the same act on the Paws session page: the actor must be an invited member who may do it. `eventId` is stable for the same act, so a redelivery is the same event. */
export type SessionMirrorInboundEvent = Readonly<{
  instance: string;
  eventId: string;
  sessionId: string;
  actor: IssueProviderActor;
  occurredAtMs: number;
}> &
  (
    | Readonly<{ kind: "message"; body: string }>
    | Readonly<{ kind: "answer"; questionId: string; body: string }>
    | Readonly<{ kind: "stop" }>
  );

export interface SessionMirror {
  /* Invariant: Show one session event in the outside system. Core calls it for one session at a time, in order, away from the work: a throw is retried later and never delays or fails the work item. The event's `level` says how much of the session to show; a mirror may ignore it. */
  deliver(event: SessionMirrorEvent, options?: IssueRequestOptions): Promise<void>;
}

export type IssueProviderInstance = Readonly<{
  instance: string;
  definition: PluginDefinition & Readonly<{ kind: "issue-provider" }>;
  provider: IssueProvider;
  sessionMirror?: SessionMirror;
  pollIntervalMs?: number;
}>;

// Invariant: Source plugins are issue providers a workspace connects: a sign-in or app install, a webhook address, settings, health rows and a storage area of their own. A workspace has at most one install of each source, and can have several sources connected at once. The host keeps the install record, the connect state, the webhook route and who may act; the plugin talks to the source.

export type IssueSourceAccount = Readonly<{ id: string; name: string | null }>;

export type IssueSourceBudget = Readonly<{
  limit: number;
  windowMs: number;
  cost?: number;
}>;

export type IssueSourceSpend =
  | Readonly<{ ok: true; remaining: number }>
  /* Invariant: The budget is spent until `retryAtMs`. Nothing was taken. */
  | Readonly<{ ok: false; retryAtMs: number }>;

export interface IssueSourceState {
  cursor(name: string): Promise<string | null>;
  setCursor(name: string, value: string | null): Promise<void>;
  get(key: string): Promise<JsonValue | null>;
  set(key: string, value: JsonValue): Promise<void>;
  delete(key: string): Promise<void>;
  /* Security: A token or signing secret, encrypted at rest. Null removes it. */
  secret(name: string): Promise<string | null>;
  setSecret(name: string, value: string | null): Promise<void>;
  mapId(kind: string, externalId: string, localId: string): Promise<void>;
  localId(kind: string, externalId: string): Promise<string | null>;
  externalId(kind: string, localId: string): Promise<string | null>;
  spend(name: string, budget: IssueSourceBudget): Promise<IssueSourceSpend>;
}

/* Invariant: Linked identities: which workspace member a source account is. Core checks them before it lets a source account start work, and links an account itself when the source reports the email of an invited member. */
export interface IssueSourceIdentities {
  member(externalAccountId: string): Promise<Readonly<{ userId: string }> | null>;
  link(externalAccountId: string, userId: string): Promise<void>;
  unlink(externalAccountId: string): Promise<void>;
}

export type IssueSourceContext = Readonly<{
  install: Readonly<{
    id: string;
    workspaceId: string;
    instance: string;
    webhookUrl: string | null;
  }>;
  config: JsonValue;
  state: IssueSourceState;
  identities: IssueSourceIdentities;
  now(): number;
}>;

export type IssueSourceConnectRequest = Readonly<{
  callbackUrl: string;
  /* Invariant: The source must return this unchanged as the `state` query parameter. */
  state: string;
}>;

export type IssueSourceConnected = Readonly<{
  account: IssueSourceAccount;
  actor?: IssueProviderActor;
}>;

export type IssueSourceConnectStart =
  | Readonly<{ kind: "redirect"; url: string }>
  | (Readonly<{ kind: "connected" }> & IssueSourceConnected);

export type IssueSourceCallback = Readonly<{
  /* Invariant: The query the source sent the browser back with, without `state`. */
  query: Readonly<Record<string, string>>;
  callbackUrl: string;
}>;

export interface IssueSource {
  /* Security: When issue IDs are local to a site, return its canonical account ID. */
  site?(config: JsonValue): string | null;
  definition: PluginDefinition & Readonly<{ kind: "issue-provider" }>;
  label: string;
  pollIntervalMs?: number;
  /* Invariant: Identify a member of the connected tracker. Never retain a sign-in token. */
  identify?: {
    /* Invariant: False while the saved settings can't offer the sign-in. Left out: always offered. */
    ready?(context: IssueSourceContext): boolean;
    start(
      context: IssueSourceContext,
      request: IssueSourceConnectRequest,
    ): Promise<{ kind: "redirect"; url: string }>;
    callback(
      context: IssueSourceContext,
      request: IssueSourceCallback & { state: string },
    ): Promise<string>;
  };
  start(
    context: IssueSourceContext,
    request: IssueSourceConnectRequest,
  ): Promise<IssueSourceConnectStart>;
  callback(
    context: IssueSourceContext,
    callback: IssueSourceCallback,
  ): Promise<IssueSourceConnected>;
  disconnect(context: IssueSourceContext): Promise<void>;
  provider(context: IssueSourceContext): IssueProvider;
  sessionMirror?(context: IssueSourceContext): SessionMirror;
}

export type * from "./agent-api";
export { defineApiKeySignIn } from "./key-check";
export { credentialJson, usageHttpError, usageTokenExpired } from "./usage-response";
export type * from "./vm-api";

export type * from "./stage-api";

export type CostTable = "agent_usage" | "infra_cost";
export type CostColumn = Readonly<{
  name: string;
  type: "boolean" | "int64" | "string" | "date" | "timestamp";
}>;
/* Invariant: int64 values are bigint, date and timestamp values are epoch milliseconds. */
export type CostValue = null | boolean | number | bigint | string;

/* Why: Core reads the rows, keeps the schedule, the run history and the storage key, and uploads what `send` gets. The exporter only turns rows into its file format. */
export type CostExportBatch = Readonly<{
  table: CostTable;
  workspaceId: string;
  day: string;
  columns: readonly CostColumn[];
  rows: AsyncIterable<readonly CostValue[]>;
  signal: AbortSignal;
  send(file: Blob): Promise<void>;
}>;

export type Exporter = Readonly<{
  definition: PluginDefinition & Readonly<{ kind: "exporter" }>;
  costs?: Readonly<{ extension: string; export(batch: CostExportBatch): Promise<void> }>;
}>;
