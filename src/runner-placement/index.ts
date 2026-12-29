import type { RunnerSetupNeed } from "../core";
import type { RunnerAccountLimit } from "../core";
import type { PlacementRefusalCode, ProviderRoute, Q, Steps } from "../db";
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

export type EligibleRunnerReason =
  | "personal"
  | "issue-vm"
  | "not-yours"
  | "vm-host"
  | "disk-full"
  | "offline"
  | "paused"
  | "revoked"
  | "agent-removed"
  | "program-unavailable"
  | "agent-not-signed-in"
  | "sign-ins-on-disk"
  | "auth-expired"
  | "owner-not-in-team"
  | "owner-inactive";
export type EligibleRunnersInput = {
  workspaceId: string;
  teamId: string;
  ownerUserId: string | null;
  agent?: string;
  provider?: string;
  purpose: PlacementPurpose;
  now?: number;
  includeRevoked?: boolean;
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
  resolvedModel: string | null;
  eligible: boolean;
  reason: EligibleRunnerReason;
  diskFull?: string;
  missingAgent?: string;
  /* Invariant: The agent program that this runner is still without, and why its last install failed. */
  program?: { name: string; error: string | null };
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
  itemSignInNeedSteps,
  itemRepositoryRunnerSteps,
  itemRunnerOnReleaseSteps,
  RUNNER_ONLINE_MS,
} from "./eligible";
export type PlacementProfile = Pick<RunnerProfile, "agent"> & {
  provider?: string;
  model?: string | null;
};
export type PlacementAccount = {
  accountId: string;
  bindingId: string;
  named: boolean;
  route?: ProviderRoute & { revision: number };
};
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
  itemId?: string;
  repository?: { owner: string; repo: string };
  sessionId?: string;
  profile?: PlacementProfile;
  role: "implementer" | "reviewer";
  purpose: "prepare" | "work";

  excludeRunnerIds?: readonly string[];
  previousRunnerId?: string;
  skipSessionWait?: boolean;
  onSessionWait?: (runnerId: string) => void;
  preferRunnerId?: string;
  /* Invariant: The runner a handed-over run left: never return to it. */
  handedOverFrom?: string;
  session?: { runnerId: string; bindingId?: string; accountId?: string };
  restore?: (
    q: Q,
    runnerId: string,
    account?: PlacementAccount,
  ) => Steps<{ sameVersion: boolean } | null>;
  reserved?: ReadonlyMap<string, number>;
  skipAdmission?: boolean;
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
  purpose: PlacementRequest["purpose"];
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
  // Why: The workspace's own key failed, so no other VM can run the work either.
  workspaceKeyFailed?: true;
};
export type RunnerPlacement = {
  candidates(input: PlacementRequest): Promise<readonly PlacementCandidate[]>;
  previewSteps?(q: Q, input: PlacementRequest): Steps<readonly PlacementCandidate[]>;
  setupNeed?(input: PlacementRequest): Promise<RunnerSetupNeed | null>;
  canCreateIssueVm?(input: PlacementRequest): Promise<boolean>;
  repositoryRefusals?(
    input: PlacementRequest,
  ): Promise<{ repository: string; refusals: RepositoryRefusal[] } | null>;
  startedSteps(q: Q, input: PlacementStart): Steps<void>;
  finishedSteps(q: Q, input: PlacementFinish): Steps<PlacementDisposition>;
};

export type PlacementReason = "session_restore" | "extra_usage";

export {
  createRunnerPlacement,
  sessionPreferenceSteps,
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
  runnerModelCatalogSteps,
  resolveRunnerAccountSteps,
  type AccountRefusal,
} from "./fit";
export { createRunnerHostRefusals } from "./host-refusals";

export { handedOverFromSteps, sessionHolderSteps, runRunnerSteps } from "./session";
export { HTTP_CONTRACTS, runnerUsageContract } from "./http-contracts";
