// The built-in plugin contract contains only data types and the definition helper.
export const PLUGIN_API_VERSION = 1;
export const PLUGIN_KINDS = ["stage", "vm-provider", "issue-provider", "agent-provider"] as const;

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
  /**
   * For `issue_closed`: whether the issue was done or cancelled. `withdrawn` stops the work of an
   * issue a person took back from Paws; the issue stays open, so work that waits for it still waits.
   */
  outcome?: "completed" | "cancelled" | "withdrawn";
}>;

/** A raw webhook delivery, as the host read it. Providers check the signature themselves. */
export type IssueWebhookRequest = Readonly<{
  headers: Readonly<Record<string, string>>;
  body: Uint8Array;
  receivedAtMs: number;
}>;

/** A change to the source's connection to Paws. It names no person, and an issue only at times. */
export type IssueConnectionChange = Readonly<{
  instance: string;
  /** Stable across redeliveries. */
  eventId: string;
  /**
   * `revoked`: the source removed Paws. `access_changed`: what Paws or a person may read changed.
   * `notification`: the source told Paws about an issue.
   */
  change: "revoked" | "access_changed" | "notification";
  /** The issue a notification is about. */
  externalId?: string;
  occurredAtMs: number;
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
      /** What people did in mirrored sessions, when the provider mirrors sessions. */
      sessionEvents?: readonly SessionMirrorInboundEvent[];
      connectionChanges?: readonly IssueConnectionChange[];
    }>;

/** A catch-up read. `cursor` is opaque to core and comes back on the next poll. */
export type IssuePollResult = Readonly<{
  events: readonly IssueProviderEvent[];
  cursor: string | null;
  /** What people did in mirrored sessions since `cursor`, when the provider mirrors sessions. */
  sessionEvents?: readonly SessionMirrorInboundEvent[];
  connectionChanges?: readonly IssueConnectionChange[];
}>;

/** What the agent is told about the issue. */
export type IssueProviderBrief = Readonly<{
  externalId: string;
  key: string;
  title: string;
  description: string | null;
  acceptanceCriteria?: string | null;
  url?: string | null;
  team?: IssueScopeRef | null;
  project?: IssueScopeRef | null;
  labels?: readonly string[];
  /** The source's account id of the person who leads the project. */
  projectLead?: string | null;
}>;

/** A team or project as the source names it. A null name means the source gave only the id. */
export type IssueScopeRef = Readonly<{ id: string; name: string | null }>;

/**
 * An issue that blocks another: its external id, with its labels when the source reads them.
 * `closed` marks a completed one, which Paws keeps only while a label makes its dependents wait.
 */
export type IssueDependency =
  | string
  | Readonly<{ externalId: string; labels?: readonly string[]; closed?: boolean }>;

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
  /** What a person can do about a failing row. */
  fix?: string;
}>;

export type IssueRequestOptions = Readonly<{ signal?: AbortSignal }>;

/** Follow-up work of one issue: a plan's steps, a review finding, or parts left for later. */
export type IssueFollowUps = Readonly<{
  key: string;
  /** The issue the work came from. */
  externalId: string;
  kind: "plan" | "finding" | "left_for_later";
  repository: string | null;
  drafts: readonly Readonly<{
    title: string;
    description: string;
    acceptanceCriteria: readonly string[];
    /** Positions of the drafts that come first. */
    blockedBy: readonly number[];
  }>[];
}>;

export type FiledFollowUp = Readonly<{ externalId: string; key: string; url: string | null }>;

export interface IssueProvider {
  /** Verify a delivery, then normalise it. Never returns events for an unverified body. */
  webhook(request: IssueWebhookRequest): Promise<IssueWebhookResult>;
  /** Read what changed since `cursor`, null on the first poll. */
  poll(cursor: string | null, options?: IssueRequestOptions): Promise<IssuePollResult>;
  /** The issue as a brief, or null when it no longer exists or can't be read. */
  load(externalId: string, options?: IssueRequestOptions): Promise<IssueProviderBrief | null>;
  /** The open issues that block this one. Completed ones may be added, marked `closed`. */
  dependencies?(
    externalId: string,
    options?: IssueRequestOptions,
  ): Promise<readonly IssueDependency[]>;
  /**
   * The source doesn't say when a blocker closes, so Paws reads the blockers of waiting work again
   * every few minutes.
   */
  readonly recheckBlockers?: boolean;
  /** Background on the project the issue belongs to, as text for the agent's brief. */
  projectOverview?(externalId: string, options?: IssueRequestOptions): Promise<string | null>;
  /** Which of these `owner/name` repositories the issue is about, with a confidence from 0 to 1. */
  suggestRepositories?(
    externalId: string,
    repositories: readonly string[],
    options?: IssueRequestOptions,
  ): Promise<readonly Readonly<{ repository: string; confidence: number }>[]>;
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
  /**
   * File follow-up work Paws keeps for an issue as issues of its own, in the order given. Nobody is
   * assigned: a person starts them. The same `key` files nothing twice.
   */
  fileFollowUps?(
    request: IssueFollowUps,
    options?: IssueRequestOptions,
  ): Promise<readonly FiledFollowUp[]>;
  /** The line a pull request body needs to close the issue, such as `Fixes PAS-123`. */
  closingKeyword(issue: Readonly<{ externalId: string; key: string }>): string;
  connection(): Promise<IssueProviderConnection>;
  health?(): Promise<readonly IssueProviderHealthRow[]>;
}

// The session mirror is an optional capability beside the issue provider interface. A provider
// that has one shows the Paws session in its own system and sends back what people do there. Paws
// stays the record: the mirror only gets copies, and a mirror that is off or failing loses nothing.

type SessionMirrorEventBase = Readonly<{
  /** Stable for the same event. Delivery is at least once, so the mirror drops a repeat by it. */
  eventId: string;
  /** The Paws session id. The mirror keeps its own mapping from it to the outside session. */
  sessionId: string;
  /** The Paws work item. */
  itemId: string;
  /** The outside issue behind the work item. */
  issue: Readonly<{ externalId: string; key: string }>;
  /** The position among all session events Paws stored: a later event has a higher number. */
  sequence: number;
  occurredAtMs: number;
  /**
   * How much of the session the person who asked for the work wants to see: their own choice, or
   * the workspace default. Without it the mirror uses its own setting.
   */
  level?: SessionMirrorLevel;
}>;

export type SessionMirrorLevel = "quiet" | "standard" | "detailed";

export type SessionMirrorPlanStep = Readonly<{
  content: string;
  status: "pending" | "inProgress" | "completed" | "canceled";
}>;

/** One event of a Paws session, as core hands it to the mirror, in the order it happened. */
export type SessionMirrorEvent = SessionMirrorEventBase &
  (
    | Readonly<{ kind: "session_started" }>
    | Readonly<{
        kind: "thought" | "action" | "response" | "error";
        body: string;
        /**
         * Set when the entry records an act a person did in this mirror's outside session, such
         * as the timeline line for a message sent from there. The mirror may leave it out, since
         * the outside session already shows the act.
         */
        origin?: Readonly<{ instance: string; eventId: string }>;
        /**
         * Set on a response that comes before the one that finishes the session. A mirror whose
         * system ends a session at a response shows it without ending the session.
         */
        interim?: true;
      }>
    | Readonly<{ kind: "plan"; steps: readonly SessionMirrorPlanStep[] }>
    | Readonly<{
        kind: "question_opened";
        questionId: string;
        body: string;
        /** The answers the question offers, when it offers any. An answer sends back a `value`. */
        options: readonly Readonly<{ value: string; label: string }>[];
        /** Whether an answer sent back through the mirror can settle it. */
        answerable: boolean;
      }>
    | Readonly<{
        kind: "question_answered";
        questionId: string;
        answer: string;
        /** The workspace member who answered, when Paws knows their name. */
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

/**
 * What a person did in the mirrored session, after the provider verified where it came from. Core
 * treats each exactly like the same act on the Paws session page: the actor must be an invited
 * member who may do it. `eventId` is stable for the same act, so a redelivery is the same event.
 */
export type SessionMirrorInboundEvent = Readonly<{
  instance: string;
  eventId: string;
  /** The Paws session id the mirror got with the session's events. */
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
  /**
   * Show one session event in the outside system. Core calls it for one session at a time, in
   * order, away from the work: a throw is retried later and never delays or fails the work item.
   * The event's `level` says how much of the session to show; a mirror may ignore it.
   */
  deliver(event: SessionMirrorEvent, options?: IssueRequestOptions): Promise<void>;
}

/** An installed issue provider. `instance` names it in its webhook address and its events. */
export type IssueProviderInstance = Readonly<{
  instance: string;
  definition: PluginDefinition & Readonly<{ kind: "issue-provider" }>;
  provider: IssueProvider;
  /** Present when the provider mirrors sessions. */
  sessionMirror?: SessionMirror;
  /** How often core polls for what webhooks missed. */
  pollIntervalMs?: number;
}>;

// Source plugins are issue providers a workspace connects: a sign-in or app install, a webhook
// address, settings, health rows and a storage area of their own. A workspace has at most one
// install of each source, and can have several sources connected at once. The host keeps the
// install record, the connect state, the webhook route and who may act; the plugin talks to the
// source.

/** The account at the source that an install is connected to, as the Integrations page shows it. */
export type IssueSourceAccount = Readonly<{ id: string; name: string | null }>;

export type IssueSourceBudget = Readonly<{
  /** Requests allowed in each window. */
  limit: number;
  windowMs: number;
  /** How many requests this call spends. One when left out. */
  cost?: number;
}>;

export type IssueSourceSpend =
  | Readonly<{ ok: true; remaining: number }>
  /** The budget is spent until `retryAtMs`. Nothing was taken. */
  | Readonly<{ ok: false; retryAtMs: number }>;

/**
 * The storage area of one install. It survives restarts and is emptied when the workspace
 * disconnects the source. Nothing in it is shared with another install or another plugin.
 */
export interface IssueSourceState {
  /** A named position in the source, such as a catch-up cursor. */
  cursor(name: string): Promise<string | null>;
  setCursor(name: string, value: string | null): Promise<void>;
  /** Small values the plugin keeps. Not for secrets. */
  get(key: string): Promise<JsonValue | null>;
  set(key: string, value: JsonValue): Promise<void>;
  delete(key: string): Promise<void>;
  /** A token or signing secret, encrypted at rest. Null removes it. */
  secret(name: string): Promise<string | null>;
  setSecret(name: string, value: string | null): Promise<void>;
  /** Remember which Paws id a source id of this kind stands for. */
  mapId(kind: string, externalId: string, localId: string): Promise<void>;
  localId(kind: string, externalId: string): Promise<string | null>;
  externalId(kind: string, localId: string): Promise<string | null>;
  /** Take from a request budget shared by every Paws process. */
  spend(name: string, budget: IssueSourceBudget): Promise<IssueSourceSpend>;
}

/**
 * Linked identities: which workspace member a source account is. Core checks them before it lets
 * a source account start work, and links an account itself when the source reports the email of
 * an invited member.
 */
export interface IssueSourceIdentities {
  /** The member linked to this source account, or null. */
  member(externalAccountId: string): Promise<Readonly<{ userId: string }> | null>;
  /** Link a source account to a member of the install's workspace. */
  link(externalAccountId: string, userId: string): Promise<void>;
  unlink(externalAccountId: string): Promise<void>;
}

/** What the host hands a source plugin for one install. */
export type IssueSourceContext = Readonly<{
  install: Readonly<{
    id: string;
    workspaceId: string;
    /** Names the install in its webhook address and its events. */
    instance: string;
    /** Where the source sends webhooks, or null when Paws has no public address. */
    webhookUrl: string | null;
  }>;
  /** The saved settings, already checked against the definition's `configSchema`. */
  config: JsonValue;
  state: IssueSourceState;
  identities: IssueSourceIdentities;
  now(): number;
}>;

export type IssueSourceConnectRequest = Readonly<{
  /** Where the source sends the browser back after a sign-in or app install. */
  callbackUrl: string;
  /** The source must return this unchanged as the `state` query parameter. */
  state: string;
}>;

/** A connected account, and the source account of the person who connected it when known. */
export type IssueSourceConnected = Readonly<{
  account: IssueSourceAccount;
  /** Linked to the member who connected the source. */
  actor?: IssueProviderActor;
}>;

export type IssueSourceConnectStart =
  /** Send the browser to the source. The connection completes in `callback`. */
  | Readonly<{ kind: "redirect"; url: string }>
  /** Nothing more to do, as with a source that connects from its saved settings. */
  | (Readonly<{ kind: "connected" }> & IssueSourceConnected);

export type IssueSourceCallback = Readonly<{
  /** The query the source sent the browser back with, without `state`. */
  query: Readonly<Record<string, string>>;
  callbackUrl: string;
}>;

export interface IssueSource {
  definition: PluginDefinition & Readonly<{ kind: "issue-provider" }>;
  /** The name the Integrations page shows. */
  label: string;
  /** How often core polls a connected install for what webhooks missed. */
  pollIntervalMs?: number;
  /** Identify a member of the connected tracker. Never retain a sign-in token. */
  identify?: {
    start(
      context: IssueSourceContext,
      request: IssueSourceConnectRequest,
    ): Promise<{ kind: "redirect"; url: string }>;
    callback(
      context: IssueSourceContext,
      request: IssueSourceCallback & { state: string },
    ): Promise<string>;
  };
  /** Begin connecting. Throws with a message for the person when it can't. */
  start(
    context: IssueSourceContext,
    request: IssueSourceConnectRequest,
  ): Promise<IssueSourceConnectStart>;
  /** Finish a sign-in or app install the browser came back from. */
  callback(
    context: IssueSourceContext,
    callback: IssueSourceCallback,
  ): Promise<IssueSourceConnected>;
  /** Give up the source's side of the connection: revoke tokens, remove the webhook. */
  disconnect(context: IssueSourceContext): Promise<void>;
  /**
   * The provider of a connected install. It verifies its own webhook signatures, and its `health`
   * rows show in Doctor only while the install is connected.
   */
  provider(context: IssueSourceContext): IssueProvider;
  /** The session mirror of a connected install, for a source that shows Paws sessions. */
  sessionMirror?(context: IssueSourceContext): SessionMirror;
}

// Agent providers implement vendor operations. The host owns storage, eligibility and scheduling.
export type * from "./agent-api";
export { defineApiKeySignIn } from "./key-check";
export type * from "./vm-api";
