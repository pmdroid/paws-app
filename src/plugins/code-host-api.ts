import type { HostAddresses, RepositoryAccess, RepositoryId, HostAnswer } from "../core";
import type {
  IssueProviderHealthRow,
  IssueWebhookRequest,
  IssueWebhookResult,
  JsonValue,
  PluginActions,
  PluginDefinition,
} from "./api";

export type {
  RepositoryAccess,
  RepositoryBinding,
  RepositoryPermission,
  AppBotIdentity,
  MemberGitHubIdentity,
  CommitBot,
  GitAccess,
  HostAddresses,
  HostAnswer,
  RepositoryId,
} from "../core";

/* Invariant: One account that one workspace connected. On GitHub: one installation of the app. */
export type HostConnection = Readonly<{
  id: string;
  workspaceId: string;
  account: string | null;
  repositories: readonly RepositoryId[];
  /* Invariant: Goes up with every change, so an old answer can't overwrite a newer one. */
  generation: number;
  /* Invariant: Only the plugin reads this. On GitHub: the installation's ID. */
  details: JsonValue;
}>;

export interface HostConnections {
  list(): Promise<readonly HostConnection[]>;
  /* Invariant: `conflict` when someone else saved in between. */
  save(connection: HostConnection, secret?: string): Promise<"saved" | "conflict">;
  secret(id: string): Promise<string | null>;
  /* Invariant: Removes this connection and its secret, and nothing else. */
  remove(id: string): Promise<void>;
}

export type CodeHostContext = Readonly<{
  /* Invariant: For the whole Paws. On GitHub: the app's ID, its key and its webhook secrets. */
  shared: Readonly<{
    settings(): Promise<JsonValue>;
    saveSettings(value: JsonValue): Promise<void>;
    secret(name: string): Promise<string | null>;
    saveSecret(name: string, value: string | null): Promise<void>;
  }>;
  connections: HostConnections;
  now(): number;
}>;

/* Security: Paws checked the sign-in, the admin role and the origin before it calls the plugin. */
export type HostAdmin = Readonly<{ userId: string; workspaceId: string }>;

/* Invariant: The app that Paws uses at the host. On GitHub: the GitHub App. */
export type CodeHostApp = {
  appId: string;
  clientId: string;
  privateKeyPem: string;
  installationId?: string | null;
};

type SetupStep = Readonly<{ title: string; hint: string }>;

export type RepositoryWithoutAccess = Readonly<{
  repository: string;
  /* Invariant: As the host's own pages name them. Empty when the app isn't installed there. */
  missingPermissions: readonly string[];
}>;

/* Invariant: How an admin offers the host's repositories to Paws. Paws draws the pages, checks the admin and saves the choice. */
export interface HostRepositorySetup {
  text: Readonly<{
    /* Why: What the host calls its app, such as "GitHub App". */
    app: string;
    steps: Readonly<{ connect: SetupStep; repositories: SetupStep }>;
    /* Security: Where an admin changes the app's permissions. Only on one of the plugin's `hosts`. */
    permissionsUrl: string;
  }>;
  discover(
    app: CodeHostApp,
    repositories: readonly string[],
    signal: AbortSignal,
  ): Promise<{
    installationId: string | null;
    installationUrl: string;
    installed: boolean;
    withoutAccess: readonly RepositoryWithoutAccess[];
  }>;
  /* Invariant: Null when every repository passed, else the first one that didn't and why. */
  verify(
    app: CodeHostApp & { installationId: string },
    repositories: readonly string[],
    userToken: string | null,
    signal: AbortSignal,
  ): Promise<{ reason: "installation" | "read" | "token"; repository: string } | null>;
  choices(
    app: CodeHostApp,
    userToken: string,
    selected: string | null,
    signal: AbortSignal,
  ): Promise<{
    installations: { id: string; account: string; missingPermissions: readonly string[] }[];
    installationId: string | null;
    repositories: { repository: string; private: boolean }[];
    missingPermissions: readonly string[];
  }>;
}

export type CodeHostAlertText = Readonly<{ title: string; detail: string }>;

/* Invariant: What Health and the alerts say about this host. Paws checks and counts, the host only puts it in words. */
export type CodeHostTexts = Readonly<{
  health: Readonly<{
    /* Why: What an admin does when the app's credentials are missing or refused. */
    app: string;
    /* Why: What an admin does when no signed event arrives. */
    webhook: string;
    /* Why: What a local Paws, which works without a public address, misses without events. */
    withoutWebhook: string;
  }>;
  /* Invariant: The plugin counts `code_host.connection_missing` for an account that the host doesn't know any more. */
  connectionMissing(connection: string): CodeHostAlertText;
  /* Invariant: From the plugin's `code_host.rate_*` gauges and `code_host.call`. The callers come with the most calls first. */
  callsLow(budget: CodeHostCallsLeft): CodeHostAlertText;
}>;
export type CodeHostCallsLeft = Readonly<{
  connection: string;
  resource: string;
  left: number;
  limit: number;
  until: string | null;
  callers: readonly Readonly<{ name: string; calls: number }>[];
}>;

/* Invariant: A host where people link their own account declares a "connect" and a "run" button with the scope "member", and the member's value `pullRequestsAsMember`. Paws answers them itself, because it keeps the authorization, so the plugin never sees one. */
export interface CodeHostPlugin extends Partial<PluginActions> {
  definition: PluginDefinition & Readonly<{ kind: "code-host" }>;
  label: string;
  /* Security: Each address is on one of the plugin's `hosts`. Paws keeps them, so its links also work while the plugin is off. */
  addresses: HostAddresses;
  texts: CodeHostTexts;
  /* Why: Left out by a host whose repositories an admin can't choose in Paws. */
  repositorySetup?: HostRepositorySetup;
  /* Invariant: Null means that the address isn't one of the host's own setup pages or callbacks. */
  connect(context: CodeHostContext, request: Request, admin: HostAdmin): Promise<Response | null>;
  disconnect(context: CodeHostContext, connection: HostConnection): Promise<void>;
  host(context: CodeHostContext, connection: HostConnection): CodeHost;
  /* Security: No connection is known yet. The plugin checks the signature with the shared secrets and says whose event it is. */
  webhook?(context: CodeHostContext, request: IssueWebhookRequest): Promise<CodeHostWebhookResult>;
}

export type HostCall = Readonly<{ signal?: AbortSignal }>;

export interface CodeHost extends RepositoryAccess {
  repositories(call?: HostCall): Promise<HostAnswer<readonly HostRepository[]>>;
  files: HostFiles;
  changes: HostChanges;
  /* Invariant: Works for any commit, also on the main branch. Known only after a complete read. */
  checks(
    repository: RepositoryId,
    commit: string,
    call?: HostCall,
  ): Promise<Known<readonly HostCheck[]>>;
  /* Invariant: Everything a merge decision needs, read together for one commit. */
  state(change: ChangeRef, expectedHead: string, call?: HostCall): Promise<ChangeStateResult>;
  merge(input: MergeChange, call?: HostCall): Promise<MergeChangeResult>;

  /* Invariant: Optional from here on. A host leaves out what it doesn't have. */
  /* Why: A waiting merge asks for the review often. Without this part, Paws reads the whole state for it. */
  review?(change: ChangeRef, call?: HostCall): Promise<ChangeState["review"]>;
  checkLogs?(repository: RepositoryId, run: CheckRun, call?: HostCall): Promise<HostAnswer<string>>;
  checkRuns?: HostCheckRuns;
  mergeQueue?: HostMergeQueue;
  updateBranch?(input: UpdateBranch, call?: HostCall): Promise<UpdateBranchResult>;
  threads?: HostThreads;
  setLabels?(
    change: ChangeRef,
    labels: readonly string[],
    call?: HostCall,
  ): Promise<HostAnswer<null>>;
  requestReviewers?(
    change: ChangeRef,
    logins: readonly string[],
    call?: HostCall,
  ): Promise<HostAnswer<null>>;
  codeOwners?(
    repository: RepositoryId,
    commit: string,
    paths: readonly string[],
    call?: HostCall,
  ): Promise<HostAnswer<readonly string[]>>;
  memberAccess?(
    repository: RepositoryId,
    login: string,
    call?: HostCall,
  ): Promise<Known<"write" | "read" | "none">>;
  mergedSince?(
    repository: RepositoryId,
    since: number,
    call?: HostCall,
  ): Promise<Known<readonly MergedChange[]>>;
  attach?(
    change: ChangeRef,
    file: HostAttachment,
    call?: HostCall,
  ): Promise<HostAnswer<AttachResult>>;
  /* Invariant: Writes one row in the checks list of a commit. The same key on the same commit is the
   * same row, also after a restart. It is written as Paws, never as a member.
   */
  checkReport?(
    repository: RepositoryId,
    report: CheckReport,
    call?: HostCall,
  ): Promise<HostAnswer<Readonly<{ url: string | null }>>>;
  /* Security: One read that the agent's command line tool asked for. The host decides what counts as a
   * read and refuses the rest, and its sign-in stays out of the answer.
   */
  agentRead?(
    repository: RepositoryId,
    request: HostReadRequest,
    call?: HostCall,
  ): Promise<HostAnswer<Response>>;
  health?(call?: HostCall): Promise<readonly IssueProviderHealthRow[]>;
}

export type HostRepository = Readonly<{
  id: RepositoryId;
  defaultBranch: string;
  private: boolean;
  description?: string;
}>;

export interface HostFiles {
  resolve(
    repository: RepositoryId,
    ref: string | null,
    call?: HostCall,
  ): Promise<HostAnswer<Readonly<{ commit: string }>>>;
  list(
    repository: RepositoryId,
    commit: string,
    call?: HostCall,
  ): Promise<HostAnswer<readonly HostFile[]>>;
  read(
    repository: RepositoryId,
    commit: string,
    file: HostFile,
    call?: HostCall,
  ): Promise<HostAnswer<Uint8Array>>;
}
export type HostFile = Readonly<{ path: string; object: string; size: number }>;

export type ChangeRef = Readonly<{ repository: RepositoryId; number: number }>;
export type HostAccount = Readonly<{ login: string; bot: boolean }>;

export type Change = Readonly<{
  draft?: boolean;
  ref: ChangeRef;
  url: string;
  title: string;
  body: string;
  state: "open" | "closed" | "merged";
  author: HostAccount | null;
  head: Readonly<{ branch: string; commit: string }>;
  base: Readonly<{ branch: string; commit: string }>;
  mergeCommit: string | null;
  createdAt: number;
}>;

export type MergedChange = Readonly<{
  change: ChangeRef;
  title: string;
  url: string;
  mergedAt: number;
}>;

export type OpenChange = Readonly<{
  draft?: boolean;
  repository: RepositoryId;
  branch: string;
  expectedHead: string;
  base: string;
  title: string;
  body: string;
  /* Security: Open it as this person, when they linked their own account. */
  member?: Readonly<{ login: string; token: string }>;
}>;

/* Invariant: Opening twice is safe: the second time finds the first change. */
export type OpenChangeResult =
  | Readonly<{ outcome: "opened" | "found"; change: Change; memberRefused?: string }>
  | Readonly<{ outcome: "nothing_to_open" }>
  | Readonly<{ outcome: "head_moved"; head: string | null }>
  /* Invariant: `taken` means that the branch already has a change that Paws may not reuse. */
  | Readonly<{ outcome: "taken"; why: "foreign" | "closed" | "merged"; change: ChangeRef }>
  | Readonly<{ outcome: "refused" | "unavailable"; message: string }>;

export type ChangeComment = Readonly<{
  id: string;
  kind: "conversation" | "review" | "inline";
  author: HostAccount | null;
  body: string;
  url: string;
  createdAt: number;
  thread?: Readonly<{ id: string; path: string; line: number | null }>;
}>;

export interface HostChanges {
  markReady(change: ChangeRef, call?: HostCall): Promise<HostAnswer<"ready" | "closed">>;
  read(change: ChangeRef, call?: HostCall): Promise<HostAnswer<Change | null>>;
  find(
    repository: RepositoryId,
    branch: string,
    call?: HostCall,
  ): Promise<HostAnswer<readonly Change[]>>;
  open(input: OpenChange, call?: HostCall): Promise<OpenChangeResult>;
  edit(
    change: ChangeRef,
    text: Readonly<{ title?: string; body?: string }>,
    call?: HostCall,
  ): Promise<HostAnswer<Change>>;
  close(change: ChangeRef, call?: HostCall): Promise<HostAnswer<Change>>;
  comments(change: ChangeRef, call?: HostCall): Promise<HostAnswer<readonly ChangeComment[]>>;
  comment(change: ChangeRef, body: string, call?: HostCall): Promise<HostAnswer<ChangeComment>>;
  editComment(
    change: ChangeRef,
    id: string,
    body: string,
    call?: HostCall,
  ): Promise<HostAnswer<ChangeComment>>;
}

/* Invariant: Paws treats `known: false` as "don't merge", never as "no problem". */
export type Known<T> =
  | Readonly<{ known: true; value: T }>
  | Readonly<{ known: false; reason: string; retryAt?: number }>;

export type CheckRun = Readonly<{ runId: string; jobId?: string }>;

export type HostCheck = Readonly<{
  name: string;
  workflowEvent?: string;
  /* Invariant: `passed` is a real success only. GitHub's "neutral" is `skipped`, and a state that Paws doesn't know is `unknown`. */
  state: "passed" | "failed" | "queued" | "running" | "skipped" | "unknown";
  /* Why: `thirdParty` is a check from someone else than the host's own CI. Paws may treat a stuck one as optional. */
  app: string | null;
  thirdParty: boolean;
  /* Why: A cancelled check is `failed` with this set, so Paws may start it again. */
  cancelled?: true;
  url: string | null;
  run: CheckRun | null;
  startedAt: number | null;
  completedAt: number | null;
}>;

export type OpenThread = Readonly<{
  id: string;
  url: string;
  comments: Known<readonly Pick<ChangeComment, "author" | "body">[]>;
}>;

export type HostRules = Readonly<{
  upToDate: boolean;
  queue: boolean;
  /* Invariant: The names of all required checks, also of those that never reported. */
  requiredChecks: readonly string[];
}>;

export type ChangeState = Readonly<{
  change: Change;
  /* Invariant: One entry without a name, one missing page or one error makes the whole list unknown. */
  checks: Known<readonly HostCheck[]>;
  /* Invariant: Workflows that run for pull requests, but not for this commit yet. */
  missingRuns: Known<readonly string[]>;
  /* Invariant: The checks on the base commit, read together with the others. */
  baseChecks: Known<readonly HostCheck[]>;
  /* Invariant: When this commit reached the host. Null when the host doesn't say. A host may leave it out once CI has started. */
  headPushedAt: number | null;
  review: Known<"approved" | "none" | "required" | "changes_requested">;
  merges: Known<"clean" | "conflict">;
  behindBase: Known<boolean>;
  openThreads: Known<readonly OpenThread[]>;
  rules: Known<HostRules>;
}>;

export type ChangeStateResult =
  | Readonly<{ outcome: "ready"; state: ChangeState }>
  /* Invariant: After `head_moved`, nothing read for the old commit may be used. */
  | Readonly<{ outcome: "head_moved"; head: string }>
  | Readonly<{ outcome: "unknown"; message: string; retryAt?: number }>;

declare const decided: unique symbol;

/* Invariant: Paws' permission to merge one change, at exactly this head and this base. Only Paws' own decision makes it. */
export type ReadyToMerge<Way extends "merge" | "queue"> = Readonly<{
  way: Way;
  change: ChangeRef;
  head: string;
  base: string;
  [decided]: true;
}>;

export type MergeChange = Readonly<{
  ready: ReadyToMerge<"merge">;
  title: string;
  message: string;
}>;

export type MergeChangeResult =
  | Readonly<{ outcome: "merged"; commit: string }>
  | Readonly<{ outcome: "head_moved"; head: string }>
  | Readonly<{ outcome: "base_moved"; base: string }>
  | Readonly<{ outcome: "conflict" }>
  /* Why: `why` decides what Paws does next: use the queue, read the checks again or update the branch. */
  | Readonly<{
      outcome: "refused";
      why: "queue_required" | "checks" | "behind" | "not_allowed" | "other";
      /* Why: The host names a required check that hasn't finished, so Paws waits for it instead of asking a person. */
      checkPending?: true;
      message: string;
    }>
  /* Invariant: After `unknown` the request may have worked. Paws reads the change again before it tries once more.
   * `retryAt` says that the host didn't take the request, and when to send it again.
   */
  | Readonly<{ outcome: "unknown"; message: string; retryAt?: number }>;

/* Why: The steps tell a broken runner from broken code. */
export type HostJob = Readonly<{
  id: string;
  name: string;
  state: HostCheck["state"];
  steps: readonly Readonly<{ name: string; state: HostCheck["state"] }>[] | null;
}>;

export type HostRun = Readonly<{
  run: CheckRun;
  attempt: number;
  workflow: string;
  event: "push" | "change" | "other";
  branch: string | null;
  commit: string;
  state: HostCheck["state"];
  startedAt: number | null;
  completedAt: number | null;
  url: string;
}>;

export interface HostCheckRuns {
  /* Invariant: All runs for one commit, or unknown when one is missing. */
  runs(
    repository: RepositoryId,
    commit: string,
    call?: HostCall,
  ): Promise<Known<readonly HostRun[]>>;
  jobs(
    repository: RepositoryId,
    run: CheckRun,
    attempt: number,
    call?: HostCall,
  ): Promise<Known<readonly HostJob[]>>;
  rerunFailed(
    repository: RepositoryId,
    commit: string,
    call?: HostCall,
  ): Promise<HostAnswer<readonly CheckRun[]>>;
  cancel(
    repository: RepositoryId,
    runs: readonly CheckRun[],
    call?: HostCall,
  ): Promise<HostAnswer<null>>;
}

export type QueueEntry =
  | Readonly<{ state: "queued"; position: number | null }>
  | Readonly<{ state: "not_queued" }>
  | Readonly<{ state: "removed"; cause: "failed" | "conflict" | "person"; reason: string }>
  | Readonly<{ state: "merged"; commit: string }>
  | Readonly<{ state: "closed" }>;

/* Invariant: The host said no, so asking again doesn't help. With `review` the change only misses an approval, and a later try can work. `said` is the host's own reason. */
export type QueueRefused = Readonly<{
  state: "refused";
  why: "review" | "other";
  message: string;
  said: string;
}>;

export interface HostMergeQueue {
  read(change: ChangeRef, call?: HostCall): Promise<Known<QueueEntry>>;
  enter(ready: ReadyToMerge<"queue">, call?: HostCall): Promise<Known<QueueEntry | QueueRefused>>;
  leave(change: ChangeRef, call?: HostCall): Promise<Known<QueueEntry>>;
}

export type UpdateBranch = Readonly<{ change: ChangeRef; expectedHead: string; base: string }>;
export type UpdateBranchResult =
  | Readonly<{ outcome: "updated"; head: string }>
  | Readonly<{ outcome: "head_moved"; head: string | null }>
  | Readonly<{ outcome: "conflict" }>
  /* Why: `movedTo` is set when the host moved the branch and refused afterwards. The runner's rebase starts there. */
  | Readonly<{ outcome: "refused"; message: string; movedTo: string | null }>
  | Readonly<{ outcome: "unknown"; message: string }>;

export interface HostThreads {
  list(change: ChangeRef, call?: HostCall): Promise<Known<readonly HostThread[]>>;
  reply(
    change: ChangeRef,
    thread: string,
    body: string,
    call?: HostCall,
  ): Promise<HostAnswer<ChangeComment>>;
  resolve(change: ChangeRef, thread: string, call?: HostCall): Promise<HostAnswer<null>>;
}
export type HostThread = Readonly<{
  id: string;
  path: string;
  line: number | null;
  resolved: boolean;
  outdated: boolean;
  comments: readonly ChangeComment[];
}>;

export type HostAttachment = Readonly<{ name: string; contentType: string; bytes: Uint8Array }>;
/* Invariant: "unknown" means that the host may have the file. Refused and unavailable mean that it surely doesn't. */
export type AttachResult =
  | Readonly<{ outcome: "attached"; url: string; id?: string }>
  | Readonly<{ outcome: "unsupported" | "unknown"; message: string }>;

export type CheckReport = Readonly<{
  commit: string;
  /* Invariant: Paws chooses it. It names the row and nobody sees it. */
  key: string;
  title: string;
  /* Invariant: Markdown. The host refuses a text that is too long for it and never cuts it. */
  text: string;
  /* Invariant: The work on the Paws dashboard. */
  url: string | null;
  startedAt: number;
}> &
  (
    | Readonly<{ state: "running"; completedAt: null }>
    | Readonly<{ state: "passed" | "failed" | "not_needed"; completedAt: number }>
  );

export type HostReadRequest = Readonly<{
  method: string;
  path: string;
  headers: Headers;
  body: Uint8Array | null;
}>;

/* Security: A webhook only says what to read again. Its content never decides a merge. */
export type CodeHostEvent =
  | Readonly<{ kind: "change"; change: ChangeRef }>
  | Readonly<{ kind: "checks"; repository: RepositoryId; commit: string }>
  | Readonly<{ kind: "branch"; repository: RepositoryId; branch: string; commit: string | null }>
  | Readonly<{ kind: "repositories" }>
  /* Why: For the GitHub Issues tracker. Paws hands it the original request. */
  | Readonly<{ kind: "issues" }>;

export type HostFeedbackActor = Readonly<{
  id: number | null;
  login: string | null;
  bot: boolean;
}>;

export type HostFeedback = Readonly<{
  id: number;
  actor: HostFeedbackActor;
  viaApp: string | null;
  body: string;
  url: string | null;
  state: "changes_requested" | "commented" | "approved" | "other";
  commit: string | null;
  reviewId: number | null;
  replyTo: number | null;
  path: string | null;
  line: number | null;
}>;

export type HostDeliveryTarget = Readonly<{
  repositoryId: number | null;
  headRepositoryId: number | null;
  branch: string | null;
  head: string | null;
}>;

export type HostDeliveryDetail =
  | Readonly<{ kind: "notice" | "queue" }>
  | Readonly<{
      kind: "checks";
      source: "suite" | "run" | "status" | "workflow";
      completed: boolean;
      failed: boolean;
      commit: string | null;
      branches: readonly string[];
      suiteId: number | null;
      origin: "native" | "external" | "unknown";
    }>
  | Readonly<{
      kind: "branch";
      branch: string;
      defaultBranch: string | null;
      deleted: boolean;
      commit: string | null;
    }>
  | Readonly<
      HostDeliveryTarget & {
        kind: "change";
        /* Invariant: "retargeted" is a change of the base branch. "queued" is a move into or out of the host's merge
         * queue. "other" can't change whether it merges, such as an edited text, a label or a review request.
         */
        action:
          | "ready"
          | "draft"
          | "updated"
          | "merged"
          | "closed"
          | "reopened"
          | "retargeted"
          | "queued"
          | "other";
        actor: HostFeedbackActor;
        defaultBranch: string | null;
        base: string | null;
        headRepository: string | null;
        baseRepository: string | null;
        mergedAt: number | null;
        mergeCommit: string | null;
      }
    >
  | Readonly<
      HostDeliveryTarget & {
        kind: "feedback";
        source: "conversation" | "inline" | "review";
        action: "published" | "edited" | "deleted" | "other";
        feedback: HostFeedback | null;
      }
    >;

/* Invariant: event is the receipt label only. A missing identity is never authority to act. */
export type CodeHostDelivery = Readonly<{
  deliveryId: string;
  connection: string | null;
  event: string;
  repository: RepositoryId | null;
  pullNumber: number | null;
  detail: HostDeliveryDetail;
}>;

export type CodeHostWebhookResult =
  | Extract<IssueWebhookResult, { verified: false }>
  | Readonly<
      {
        verified: true;
        deliveryId: string | null;
        /* Invariant: The ID of a HostConnection. Null when nobody connected that account. */
        connection: string | null;
        events: readonly CodeHostEvent[];
      } & (
        | { ignored: true }
        | {
            ignored?: false;
            delivery: Omit<CodeHostDelivery, "deliveryId" | "connection">;
            /* Security: Only for the dedicated issue tracker. Never sent to the work inbox. */
            issueBody?: unknown;
          }
      )
    >;
