import type { RunnerSetupNeed } from "../core";
import type { RunnerAccountLimit } from "../core";
import type { PlacementRefusalCode, Q, Steps } from "../db";
import type { RunnerProfile, RunnerResult, RunnerHelperResult } from "../runner-protocol";

export { accountLimitClearedSteps, capacityWaitReadySteps } from "./fit";
export { quotaSignal, type QuotaSignal } from "../core";
export {
  BINDING_REASON_TEXT,
  bindingReadinessSteps,
  classifyAgentFailure,
  SKILLS_UNREADABLE,
  quotaOnlyRefusal,
  type AgentFailure,
  type AgentFailureKind,
  type BindingReadiness,
  type BindingUnavailableReason,
} from "./account-health";

export type PlacementPurpose = "prepare" | "work" | "helper";

/** Why a runner may or may not run a person's work. `own` and `issue-vm` are eligible. */
export type EligibleRunnerReason =
  | "own"
  | "issue-vm"
  | "not-yours"
  | "vm-host"
  | "outdated"
  | "upgrading"
  | "disk-full"
  | "offline"
  | "paused"
  | "revoked"
  | "agent-not-signed-in"
  | "sign-ins-on-disk"
  | "auth-expired"
  | "owner-not-in-team"
  | "owner-inactive";
export type EligibleRunnersInput = {
  workspaceId: string;
  /** The Linear team of the issue. */
  teamId: string;
  /** The `workspace_user` who owns the work. */
  ownerUserId: string | null;
  agent?: string;
  purpose: PlacementPurpose;
  now?: number;
  /** Include revoked runners in rejection diagnostics. They remain ineligible. */
  includeRevoked?: boolean;
  checkPaused?: boolean;
};
export type EligibleRunner = {
  id: string;
  workspaceId: string;
  ownerId: string;
  isolation: string;
  quotaState: string;
  cooldownUntil: number;
  virtualFinish: number;
  lastUsedAt: number;
  priority: number;
  resolvedModel: string | null;
  eligible: boolean;
  reason: EligibleRunnerReason;
  upgradingTo?: string;
  diskFull?: string;
  readyWhenResumed?: true;
};
export type RepositoryRefusal = {
  runnerId: string;
  runnerName: string;
  code: "repository_admin" | "repository_host";
  allowed: string[];
};
export {
  eligibleRunnersSteps,
  isInRunnerScope,
  itemRepositoryAllowedOnSteps,
  itemRepositoryRefusalsSteps,
  itemOwnerEligibleRunnerSteps,
  itemOwnerHasEligibleRunnerSteps,
  itemOwnerRunnerSetupNeedSteps,
  itemOwnerScopeSteps,
  itemRepositoryRunnerSteps,
  itemRunnerOnReleaseSteps,
  RUNNER_ONLINE_MS,
} from "./eligible";
export type PlacementProfile = Pick<RunnerProfile, "agent"> & { model?: string | null };
export type PlacementAccount = { accountId: string; bindingId: string; named: boolean };
export type PlacementRefusal = {
  runnerId: string;
  code: PlacementRefusalCode;
  detail: string;
  eligibilityReason?: EligibleRunnerReason;
  models?: string[];
  until?: number;
  accountLimit?: RunnerAccountLimit;
};
export type PlacementCandidate = { id: string; workspaceId: string; account?: PlacementAccount };
export type PlacementRequest = {
  /** Workspace maintenance helpers run only on active admins own runners. */
  findingGroups?: boolean;
  helperPurpose?: string;
  itemId?: string;
  repository?: { owner: string; repo: string };
  sessionId?: string;
  profile?: PlacementProfile;
  role: "implementer" | "reviewer";
  purpose: PlacementPurpose;
  /** Failed hosts go last on retries. Excluded account bindings are never retried. */
  excludeRunnerIds?: readonly string[];
  /** The runner of the previous turn, when this turn may resume its session. */
  previousRunnerId?: string;
  /** Authority recheck of an already chosen runner. */
  skipSessionWait?: boolean;
  onSessionWait?: (runnerId: string) => void;
  /** For work that continues no session, try this runner first. */
  preferRunnerId?: string;
  /** The runner a handed-over run left: never return to it. */
  handedOverFrom?: string;
  /** The runner holding the item's last agent session, for implementer work. */
  session?: { runnerId: string; bindingId?: string; accountId?: string };
  /**
   * For implementer work leaving its previous runner: whether `runnerId` may restore the run's
   * sealed session snapshot, and whether it runs the agent version that wrote it. Null when it
   * may not, or there is no snapshot.
   */
  restore?: (
    q: Q,
    runnerId: string,
    account?: PlacementAccount,
  ) => Steps<{ sameVersion: boolean } | null>;
  /** Slots the caller holds per runner for runs it placed but has not assigned yet. */
  reserved?: ReadonlyMap<string, number>;
  skipAdmission?: boolean;
  /** Reports policy and ranking rejections for this selection, without credentials. */
  onRejected?: (refusal: PlacementRefusal) => void;
  signal?: AbortSignal;
};
type PlacementStart = {
  commandId: string;
  runnerId: string;
  itemId?: string;
  sessionId?: string;
  runId?: string;
  profile?: PlacementProfile;
  account?: PlacementAccount;
  role: "implementer" | "reviewer";
  purpose: PlacementPurpose;
  startedAt: number;
};
type PlacementFinish = {
  commandId: string;
  runnerId: string;
  profile?: PlacementProfile;
  result?: RunnerResult | RunnerHelperResult;
  failure?: "heartbeat_lost" | "cancelled" | "timeout" | "error";
  finishedAt: number;
};
export type PlacementDisposition = {
  retryable: boolean;
  modelMissing?: string;
  usageLimit?: { resetsAt: number | null; recheckAt?: number };
};
export type RunnerPlacement = {
  candidates(input: PlacementRequest): Promise<readonly PlacementCandidate[]>;
  previewSteps?(q: Q, input: PlacementRequest): Steps<readonly PlacementCandidate[]>;
  /**
   * Why the person who owns the work has no runner Paws may use, or null when one is eligible
   * (busy or not) or one of theirs is only offline, paused or outdated.
   */
  setupNeed?(input: PlacementRequest): Promise<RunnerSetupNeed | null>;
  repositoryRefusals?(
    input: PlacementRequest,
  ): Promise<{ repository: string; refusals: RepositoryRefusal[] } | null>;
  startedSteps(q: Q, input: PlacementStart): Steps<void>;
  finishedSteps(q: Q, input: PlacementFinish): Steps<PlacementDisposition>;
};

/** Why placement ranked a runner ahead of the others, recorded with its usage. */
export type PlacementReason = "session_restore" | "extra_usage";

export {
  createRunnerPlacement,
  sessionPreferenceSteps,
  LOAD_HALF_LIFE_MS,
  LOAD_HISTORY_MS,
  PlacementRaceError,
  PlacementUnavailableError,
  SESSION_GRACE_MS,
} from "./placement";

export { createRunnerPlacementBrowser } from "./browser";
export {
  itemRunnerVerdictsOutcomeSteps,
  itemRunnerVerdictsSteps,
  MODEL_PROBE_FAILURE_STREAK,
  modelProbeFailuresSteps,
  modelProbeSaves,
  openRouterModel,
  ownRunnerFreeSteps,
  runnerModelCatalogSteps,
  resolveRunnerAccountSteps,
  type AccountRefusal,
} from "./fit";
export { createRunnerHostRefusals } from "./host-refusals";

export { handedOverFromSteps, sessionHolderSteps, runRunnerSteps } from "./session";
