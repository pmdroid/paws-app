import { PLUGIN_KINDS } from "../core";
import type { HasToAct } from "./workflow-parts";

export const PLUGIN_API_VERSION = 1;
export { PLUGIN_KINDS };

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | Readonly<{ [key: string]: JsonValue }>;

export type PluginId = `${(typeof PLUGIN_KINDS)[number]}:${string}`;

export type PluginSecretSlot = Readonly<{
  id: string;
  credentialKind: string;
  label: string;
  help?: string;
  // Why: A private key has several lines, and some services give it as a file. Without it the secret is one line.
  input?: "line" | "text" | "file";
  // Invariant: Names a list of the workspace. Each entry has its own secret, saved under the entry's `id`. While it's saved, the entry can't be removed or get another `url`.
  per?: string;
  // Security: Names the setting that says where this secret goes. While the secret is saved, that setting can't name another server.
  address?: string;
}>;

export type PluginSettingScope = "installation" | "workspace" | "member" | "repository";

export type PluginSettingsField = Readonly<{
  id: string;
  label?: string;
  help?: string;
  // Why: One plugin can have a setting for the whole installation beside settings for each workspace, person or repository.
  scope?: PluginSettingScope;
  // Invariant: Only for the scopes "member" and "repository". The workspace saves a value that counts for everyone without one of their own.
  workspaceDefault?: boolean;
}>;

/* Why: A button on the plugin's page, or under Connections with the scope "member". */
export type PluginAction = Readonly<{
  id: string;
  label: string;
  // Invariant: Only "connect" may answer with a page to open.
  kind: "check" | "connect" | "run";
  // Security: Only admins press a "workspace" button. A "member" button acts for the person who presses it.
  scope?: "workspace" | "member";
  confirm?: string;
  // Why: Shows only Connect or only Disconnect, going by `connected` in the plugin's `settingsStatus`.
  when?: "connected" | "disconnected";
}>;

export type PluginFact = Readonly<{ name: string; text: string }>;

export type PluginActionResult =
  | Readonly<{
      kind: "status";
      state: "working" | "limited" | "rejected" | "unreachable";
      facts: readonly PluginFact[];
    }>
  | Readonly<{ kind: "message"; text: string }>
  | Readonly<{ kind: "open"; url: string }>;

export type PluginActionContext = Readonly<{
  workspaceId: string;
  // Security: Who pressed a "member" button, from their session. Other buttons don't get it.
  memberId?: string;
  // Invariant: The form as it is on the page, checked but not saved, or else the saved values. Never keep them.
  values: Readonly<Record<string, JsonValue>>;
  // Security: The saved secrets, and in their place those typed into the form. Paws removes them from the answer.
  secrets: ReadonlyMap<string, string>;
  // Invariant: Ends after 20 seconds. Paws answers without the plugin then.
  signal: AbortSignal;
}>;

export type PluginSettingsStatus = Readonly<{
  connected?: boolean;
  facts?: readonly PluginFact[];
}>;

export interface PluginActions {
  runAction(id: string, context: PluginActionContext): Promise<PluginActionResult>;
  // Invariant: What the page shows without a press, for one member when `memberId` is set. Read only what is saved: the page waits for it.
  settingsStatus?(context: PluginActionContext): Promise<PluginSettingsStatus>;
}

/* Why: The one way a plugin of any kind says what an admin can set. Paws stores the values, draws the page and checks them against the schema. */
export type PluginSettingsDeclaration = Readonly<{
  schemaVersion: number;
  scope: "installation" | "workspace";
  // Why: The plugin reads its settings only when Paws starts.
  restartRequired?: boolean;
  // Invariant: JSON Schema 2020-12 with the type "object".
  schema: Readonly<Record<string, JsonValue>>;
  defaults?: Readonly<Record<string, JsonValue>>;
  // Security: The only settings a repository's `.agents/paws.yaml` on main may change.
  repoOverrideKeys?: readonly string[];
  // Security: Credentials go to the encrypted store, never into the values. A VM provider's own key uses the ID "token".
  secrets?: readonly PluginSecretSlot[];
  // Why: Order, labels, help and scope for the settings page. The schema's own title and description are used without it.
  fields?: readonly PluginSettingsField[];
  // Invariant: A plugin with buttons has the function `runAction`. Paws answers a tracker's "connect", "check", "disconnect", "link" and "unlink" itself.
  actions?: readonly PluginAction[];
  // Invariant: Fills these fields of the workspace's form. Nothing is saved until Save.
  presets?: readonly Readonly<{
    id: string;
    label: string;
    help?: string;
    values: Readonly<Record<string, JsonValue>>;
  }>[];
  // Security: Only https addresses on one of the plugin's `hosts`.
  links?: readonly Readonly<{ label: string; url: string }>[];
  // Why: Addresses that Paws knows and an admin enters at the other service.
  copy?: readonly Readonly<{ id: "webhook-url" | "callback-url"; label: string }>[];
}>;

export type PluginDefinition = Readonly<{
  kind: (typeof PLUGIN_KINDS)[number];
  name: string;
  apiVersion: typeof PLUGIN_API_VERSION;
  implementationVersion: string;
  needs: readonly string[];
  // Security: The only sites that the plugin's links and its "connect" buttons may open, as "example.com" or "example.com:8443". A subdomain needs its own entry.
  hosts?: readonly string[];
  settings?: PluginSettingsDeclaration;
  // Why: The other plugins and settings that this one is useful with. Admins see them as a checklist on its page.
  /* Security: Its part under `events` in a repository's paws.yaml. A repository only narrows there what the workspace allows. */
  repositoryEvent?: string;
  worksWith?: readonly Readonly<{
    // Why: Another plugin is "kind:name".
    with: "background-helpers" | `${string}:${string}`;
    label: string;
    for: string;
    optional?: true;
    // Why: A ready-made entry for the other plugin's list, such as one MCP server.
    entry?: Readonly<{
      // Security: Never a key. The build refuses a field for one.
      value: Readonly<{ id: string; [key: string]: JsonValue }>;
      // Invariant: What an entry with this `id` has to contain before it counts.
      must?: Readonly<Record<string, JsonValue>>;
    }>;
  }>[];
  tools?: readonly import("./extension-api").StageTool[];
  vm?: import("./vm-api").VmLifecyclePolicy &
    Readonly<{
      label: string;
      member?: boolean;
      // Why: Paws uses only the servers that an admin set up in the plugin's own form, and books each one's cost.
      onlyAdminServers?: true;
      // Why: What an admin can do when the provider deletes a VM that Paws only stopped.
      deletedOnStop?: string;
      // Security: Two installations can share an account. A plugin's snapshots are named after this Paws alone, without the provider.
      bareSnapshotScope?: true;
    }>;
  // Why: Not settings. A check describes here what the Closeout policy passes to it. Other kinds can't use it.
  configSchema?: boolean | Readonly<Record<string, JsonValue>>;
}>;

export function definePlugin<const T extends PluginDefinition>(definition: T): T {
  return definition;
}

export type VmCreateSpec = Readonly<{
  options?: Readonly<Record<string, JsonValue>>;
  cpu?: number;
  memoryGb?: number;
  diskGb?: number;
  image?: string;
  standalone?: true;
  snapshot?: string;
  ttlSeconds?: number;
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

export const VM_LIFECYCLE_STAGES = [
  "allocating",
  "securing_network",
  "booting",
  "installing_packages",
  "installing_runner",
  "waiting_for_runner",
  "sleeping",
  "waking",
  "removing",
] as const;
export type VmLifecycleStage = (typeof VM_LIFECYCLE_STAGES)[number];

export const VM_LIFECYCLE_FAILURES = [
  "provider_unavailable",
  "network_policy",
  "install_failed",
  "timed_out",
] as const;
export type VmLifecycleFailureCode = (typeof VM_LIFECYCLE_FAILURES)[number];

export type VmLifecycleEvent =
  | { stage: VmLifecycleStage }
  | { stage: "failed"; code: VmLifecycleFailureCode };

export interface VmLifecycleReporter {
  report(event: VmLifecycleEvent): Promise<void>;
}

/* Security: Plain text, at most 120 characters each. Paws gives the meaning and adds what comes next, and only Paws says that a VM is ready.
 * A stage or failure without a line gets the one that Paws has.
 */
export type VmWords = Readonly<{
  stages?: Readonly<Partial<Record<VmLifecycleStage, string>>>;
  failures?: Readonly<Partial<Record<VmLifecycleFailureCode, VmFailureWords>>>;
}>;
export type VmFailureWords = Readonly<{
  line: string;
  who?: HasToAct["who"];
  /* Invariant: Needs `who`. */
  act?: "plugin-settings" | "connections";
}>;

/* Why: "internet" reaches only the public internet; "open" also reaches the provider's own
 * network and metadata service. A plugin says only what its provider confirms.
 */
export type VmNetwork = Readonly<{ inbound: "closed"; outbound: "open" | "internet" }>;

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
  /* Invariant: Apply or check the provider's firewall for this VM and say what holds. Throw when
   * the provider can't confirm that inbound traffic is closed: Paws then gives the VM no runner.
   */
  verifyNetwork(name: string): Promise<VmNetwork>;
  sleep?(name: string, reporter?: VmLifecycleReporter): Promise<void>;
  wake?(name: string, reporter?: VmLifecycleReporter): Promise<void>;
  exec?(name: string, command: string, options: { timeoutMs: number }): Promise<VmExecResult>;
}

export type VmOperation =
  | "createVm"
  | "deleteVm"
  | "pauseVm"
  | "execVm"
  | "getVm"
  | "listVms"
  | "listPools"
  | "adoptVm"
  | "stopVm"
  | "resumeVm"
  | "closeInbound"
  | "saveSnapshot"
  | "readSnapshots"
  | "deleteSnapshot";

export type VmErrorCode =
  | "invalid_name"
  | "invalid_command"
  | "no_token"
  | "timeout"
  | "invalid_response"
  | "unauthorized"
  | "conflict"
  | "name_unavailable"
  | "missing"
  | "rate_limited"
  | "unknown";

/* Why: A package brings its own copy of this class, so instanceof can't recognise its errors. */
const VM_ERROR = Symbol.for("paws.vm-provider-error");

export class VmProviderError extends Error {
  readonly [VM_ERROR] = true;
  readonly operation: VmOperation;
  readonly code: VmErrorCode;
  readonly status: number | null;
  readonly detail: string | null;
  readonly retryAfterMs: number | null;

  constructor(
    operation: VmOperation,
    code: VmErrorCode,
    message: string,
    status: number | null = null,
    detail: string | null = null,
    retryAfterMs: number | null = null,
  ) {
    super(message);
    this.name = "ProvisioningError";
    this.operation = operation;
    this.code = code;
    this.status = status;
    this.detail = detail;
    this.retryAfterMs = retryAfterMs;
  }
}

export function isVmProviderError(value: unknown): value is VmProviderError {
  return value instanceof Error && VM_ERROR in value;
}

/* Security: Every name is kept under the plugin's own provider, so a plugin reaches no other setting or key. */
export type VmPluginSetupHost = Readonly<{
  isPrivateAddress?: (host: string) => boolean;
  publicUrl: string | null;
  serverCa: string | null;
  runner: Readonly<{
    accepts(version: string): boolean;
    latest(): Promise<string | null>;
    sha256(version: string, architecture: "amd64" | "arm64"): Promise<string | null>;
  }>;
  // Why: For an error that the plugin survives. Paws writes it to its log.
  report(error: unknown): void;
  keyReadable(): boolean;
  saveKey(key: string): Promise<void>;
  // Why: What the cost record of each open VM names, so a VM can be deleted without the settings that made it.
  openVms(): Promise<
    readonly Readonly<{ installationId: string; serverType: string; location: string }>[]
  >;
  read(name: string): Promise<string | null>;
  // Invariant: Saves only while the setting still holds `from`, where null means unset. The check for open VMs shares its transaction.
  replace(
    name: string,
    from: string | null,
    to: string,
    options?: Readonly<{ onlyWithoutVms?: boolean }>,
  ): Promise<"saved" | "changed" | "open_vm">;
}>;

/* Security: All answers cover only the provider that the installed package was approved for. */
export type VmPluginHost = Readonly<{
  setup?: VmPluginSetupHost;
  // Invariant: Read it for each request and don't keep it. An admin can replace the key at any time.
  readKey(): Promise<string | null>;
  // Invariant: The provider's own ID of a VM that Paws created through this plugin.
  vmId(name: string): Promise<string | null>;
}>;

/* Invariant: What Paws passes to a package's default export. */
export type PluginHost = Readonly<{
  apiVersion: typeof PLUGIN_API_VERSION;
  vm?: VmPluginHost;
  network?: import("./network-api").NetworkPluginHost;
}>;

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
      // Security: Runs a step only while the VM's firewall is closed. Paws calls it around each step of the runner's install.
      withBootstrapFirewall?<T>(name: string, action: () => Promise<T>): Promise<T>;
    }>
  | Readonly<{
      kind: "first-boot";
      // Why: A plugin that pins the runner package also names its release.
      runnerVersion?: string;
      plan(): Readonly<{ image: string; startPoweredOff: true }>;
      render(context: VmFirstBootContext): string;
    }>;

export type VmFirstBootContext = Readonly<{
  name: string;
  operationId: string;
  runnerVersion: string;
  generation: number;
  enrollment: Readonly<{ token: string; expiresAt: number }>;
  // Security: The plugin has root write this to /etc/paws-runner/agents.sha256 (0644) before the runner starts. Null means no file, and then the VM installs no agents.
  agentsSha256: string | null;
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
  | Readonly<{
      externalId: string;
      /* Why: The key a person knows the issue by, such as PAS-5114. Paws shows it until the issue is work in Paws. */
      key?: string;
      labels?: readonly string[];
      closed?: boolean;
    }>;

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

/* Invariant: How a plugin reports its own setup checks. A row that passes may say "note" (worth
 * knowing) or "warn" (works, but needs a look). A row that warns or fails says what to do in fix.
 */
export type IssueProviderHealthRow = Readonly<{
  id: string;
  label: string;
  ok: boolean;
  detail?: string;
  fix?: string;
  level?: "note" | "warn";
  /* Why: When it last worked, so a page can say for how long it hasn't. */
  lastOkAt?: number;
}>;

export type IssueRequestOptions = Readonly<{ signal?: AbortSignal }>;

/* Invariant: `id` stays the same in every try for one issue, so a provider can find that issue again. */
export type IssueCreateRequest = Readonly<{
  id: string;
  title: string;
  body: string;
  /* Why: The work's page in Paws, or null when Paws has no public address. */
  workUrl: string | null;
  /* Invariant: Set when an earlier try may have made the issue. It can't be older than this time. Look for it first. */
  checkSince?: number;
}> &
  Readonly<
    /* Why: The issue that the work came from. The new one goes next to it and links back to it. */
    | { sourceId: string; place?: undefined }
    /* Why: The id of one of the provider's `places`, for an issue that stands on its own. */
    | { place: string; sourceId?: undefined }
  >;

/* Invariant: `refused` means that this try made no issue. `missing` answers a check that found none. A provider that can't tell throws. */
export type IssueCreateResult = Readonly<
  | {
      kind: "created";
      /* Invariant: The id that `load` and the events of this issue use. */
      externalId: string;
      key: string;
      url: string;
      team?: IssueScopeRef;
      project?: IssueScopeRef;
    }
  | { kind: "refused"; reason: string }
  | { kind: "missing" }
>;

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
  /* Why: A person names an issue by its key or its address. Gives the id that `load` takes, or null. Without it, `load` takes the text. */
  named?(text: string): string | null;
  /* Invariant: Whether an issue that loads could still ask Paws for work, by the rule its own starts follow. Without it, every issue that loads could. */
  accepts?(issue: IssueProviderBrief, options?: IssueRequestOptions): Promise<boolean>;
  canReadTeam?(teamId: string, options?: IssueRequestOptions): Promise<boolean>;
  /* Invariant: A project can be shared across teams. Its id belongs to this installation. */
  projects?(
    cursor: string | null,
    options?: IssueRequestOptions,
  ): Promise<{
    items: { id: string; name: string }[];
    next: string | null;
  }>;
  /* Invariant: Where `create` can put a new issue. A place keeps its id, and the id belongs to this installation. */
  places?(
    cursor: string | null,
    options?: IssueRequestOptions,
  ): Promise<{
    items: { id: string; name: string }[];
    next: string | null;
  }>;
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
  /* Invariant: The new issue has no assignee and asks Paws for no work. */
  create?(request: IssueCreateRequest, options?: IssueRequestOptions): Promise<IssueCreateResult>;
  /* Invariant: What stops new issues, in words for an admin, or null. It reads only what is saved, because the tracker's page waits for it. */
  createProblem?(): Promise<string | null>;
  closingKeyword(issue: Readonly<{ externalId: string; key: string }>): string;
  connection(): Promise<IssueProviderConnection>;
  health?(): Promise<readonly IssueProviderHealthRow[]>;
  /* Invariant: Whether webhooks arrive, or null when they aren't used. It reads only what is saved, because the overview waits for it too. */
  webhookHealth?(): Promise<IssueProviderHealthRow | null>;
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

/* Security: All that a place outside of Paws gets to know of a piece of work. It has no text of an issue, no raw error and no name of
 * a person. */
export type SessionMirrorStatus = Readonly<{
  means:
    | "not_started"
    | "waiting"
    | "working"
    | "person"
    | "paused"
    | "failed"
    | "done"
    | "cancelled"
    | "unknown";
  code: string;
  /* Invariant: The headline, one line. */
  line: string;
  outcome: "merged" | "completed" | "cancelled" | "failed" | null;
  /* Invariant: The id of the step that the line speaks of. */
  step: string | null;
  steps: readonly Readonly<{
    id: string;
    title: string;
    means: SessionMirrorStatus["means"];
  }>[];
  /* Invariant: The kind of person who has to act, as `starter` or `admin`. */
  who: string | null;
  until: string | null;
}>;

export type SessionMirrorEvent = SessionMirrorEventBase &
  (
    | Readonly<{
        kind: "session_started";
        /* Why: Someone started this work again in Paws, so the source has no session of its own to show it in. */
        startedInPaws?: true;
      }>
    | Readonly<{
        kind: "thought" | "action" | "response" | "error";
        body: string;
        origin?: Readonly<{ instance: string; eventId: string }>;
        /* Invariant: Set on a response that comes before the one that finishes the session. A mirror whose system ends a session at a response shows it without ending the session. */
        interim?: true;
        /* Why: On a thought or an action that only matters until the next message, such as a step of the start. A mirror may replace it with that message. */
        temporary?: true;
        /* Why: The body links to Paws pages by path, so a mirror outside of Paws adds the public address. */
        pawsLinks?: true;
      }>
    /* Invariant: The newest status, which replaces the one before. Only one comes at a time, and it can pass the other events. Nothing
     * may decide from its words. `plan` is the list that the agent made for itself. */
    | Readonly<{
        kind: "status";
        status: SessionMirrorStatus;
        plan: readonly SessionMirrorPlanStep[];
      }>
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
  /* Invariant: Show one session event in the outside system. Core calls it for one session at a time, in order, away from the work: a throw is retried later and never delays or fails the work item. The event's `level` says how much of the session to show; a mirror may ignore it. `not_started` is for a status of work whose session the outside system doesn't show yet, and then it counts as not sent. */
  deliver(event: SessionMirrorEvent, options?: IssueRequestOptions): Promise<void | "not_started">;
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

export type {
  ActionDetails,
  CandidateRepository,
  ConnectionChangedEvent,
  DependencyEdge,
  EpicSnapshot,
  IssueBrief,
  IssueClosedEvent,
  IssueSchedulingMetadata,
  ProgressUpdate,
  RepositoryHints,
  RepositorySuggestion,
  SelectOption,
  SessionUpdate,
  SessionUrl,
  SourceIssue,
  SubIssue,
} from "../core";

export { IssueSourceRateLimit, isIssueSourceRateLimit } from "../core";

type Labels = Readonly<Record<string, string>>;
export type IssueSourceHost = Readonly<{
  env?: Readonly<Record<string, string | undefined>>;
  fetch?: typeof fetch;
  /* Invariant: What is saved now for each connected install, by its id. `config` can be older when another Paws process saved the settings. */
  savedConfigs?(workspaceId?: string): Promise<ReadonlyMap<string, unknown>>;
  /* Invariant: When the source's last verified webhook arrived, and whether work of this instance is open. */
  webhookDeliveries?(instance: string): Promise<{ lastAt: number | null; openWork: boolean }>;
  issueHistory?(
    instance: string,
    issueId: string,
  ): Promise<{ open: boolean; latest: { state: string; createdAt: number } | null }>;
  handledStart?(instance: string, issueId: string, eventId: string): Promise<boolean>;
  activityDetail?(kind: string, sourceKey: string): "quiet" | "standard" | "detailed";
  sessionUrl?(sessionId: string, itemId?: string): string | null;
  log?(line: string): void;
  count?: {
    recordDuration(name: string, labels: Labels, ms: number): void;
    incrementCounter(name: string, labels: Labels, by?: number): void;
    setGauge(name: string, labels: Labels, value: number): void;
  };
}>;

export type IssueSourceContext = Readonly<{
  host?: IssueSourceHost;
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

export type IssueSessionTarget = { kind: "issue" | "comment"; id: string };
export type StartedIssueSession = { id: string; url: string | null };
export interface IssueSessionStart {
  /* Why: What a person can enter, shown under the field. */
  hint: string;
  example: string;
  /* Why: Reads what a person entered. A refusal says what this source takes instead. */
  target(input: string): IssueSessionTarget | { refused: string };
  start(
    workspaceId: string,
    target: IssueSessionTarget,
    url: string,
    signal: AbortSignal | undefined,
    authorize: (accountId: string) => Promise<void>,
    receive: (
      session: {
        sessionId: string;
        issueId: string;
        key: string | null;
        actorId: string | null;
        createdAtMs: number;
      },
      eventId: string,
    ) => Promise<boolean>,
  ): Promise<StartedIssueSession>;
}
export type IssueProjectScope = { organizationId: string; teamId: string; projectId: string };

export interface IssueSource extends Partial<PluginActions> {
  /* Security: A fixed-address delivery must be verified before returning its account. Null rejects it. */
  receive?(request: Request): Promise<{ accountId: string | null; session: boolean } | null>;
  webhookReady?(): Promise<boolean>;
  /* Why: The dashboard offers "Start from an issue" for a connected source that declares this. */
  sessionStart?: IssueSessionStart;
  member?(
    workspaceId: string,
    userId: string,
    signal?: AbortSignal,
    options?: { fresh?: boolean },
  ): Promise<{
    userId: string;
    organizationId: string;
    active: boolean;
    guest: boolean;
    teamIds: readonly string[];
  }>;
  testIssues?(
    workspaceId: string,
    scope: IssueProjectScope,
    identifier: string,
    signal: AbortSignal,
  ): Promise<{
    id: string;
    identifier: string;
    url: string | null;
    state: string;
    delegated: boolean;
  } | null>;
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
export type { OptionText } from "./option-text";
export type * from "./agent-runner-api";
export { agentLimit } from "./agent-limits";
export { MONTHS, providerFailure, resetTime, usageLimit } from "./agent-failure";
export type * from "./inference-api";
export { floatEmbeddings, helperText } from "./helper-adapter";
export type * from "./model-catalog-api";
export { makerProvider } from "./maker-provider";
export type * from "./code-host-api";
export type * from "./code-host-parts";
export type * from "./connected-app";
export type * from "./language-api";
export { credentialJson, usageHttpError, usageTokenExpired } from "./usage-response";
export type * from "./vm-api";

export type * from "./stage-api";
export type * from "./extension-api";
export type * from "./extension-parts";
export type * from "./member";
export { extension } from "./extension";
export {
  button,
  page,
  type ExtensionPage,
  type PageButton,
  type PageIcon,
  type Press,
  type Pressed,
} from "./page";
export * from "./workflow-parts";
export {
  collection,
  type Collection,
  type DataPart,
  type Removed,
  type Row,
  type Saved,
} from "./store";

export type * from "./exporter-api";
export type * from "./repository-tracker";

export type * from "./extensions";
export type * from "./network-api";

export { optionsSchema, pluginSettings } from "./settings-schema";

export { CodeHostError, isCodeHostError, lockedVersion } from "../core";
