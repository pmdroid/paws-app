import type { CloseoutCheckCode, CloseoutItemState, RecordedApproval } from "../core";

export type {
  Approval,
  ApprovalFile,
  ApprovalItem,
  ChangedContent,
  RecordedApproval,
} from "../core";

export const SPEC_VERSION = "0.1" as const;

export const SPEC_COMMIT = "4d0b6d8" as const;

export type SpecVersion = typeof SPEC_VERSION;

export type Gate = "beforePR";

export type Severity = "P0" | "P1" | "P2" | "P3";

export type RetryScope = "task" | "candidate";

/* Security: Present only on the entry policy. Parsed `attempts_per_check` is normalized to the
 * legacy internal name below. Attempts and fix rounds default to 3; scope defaults to task.
 * Counts attempts whose evaluated state is `failed`, including the first. Passed, missing, stale,
 * invalid, untrusted, and independence records do not count. Once the limit is reached the item
 * state is `exhausted`, acceptance is `blocked`, and further attempts for that requirement are
 * refused.
 */
export type RetryPolicy = {
  maxFailedAttemptsPerItem: number;
  fix_rounds_per_item?: number;
  narrow_after_lines?: number;
  maxFailedReviewAttempts?: number;
  scope: RetryScope;
};

export type Independence = {
  differentSession: boolean;
  differentModel: boolean;
};

export type PolicyImport = {
  path: string;
  as: string;
  paths?: PolicyPaths;
  except?: PolicyPaths;
  dir?: string;
};

export type PolicyPaths = string[];

export type PolicyCommand = {
  id: string;
  kind: "command";
  gate: Gate;
  exec: string[];
  timeoutSeconds: number;
  paths?: PolicyPaths;
  except?: PolicyPaths;
  after?: string[];
  optional?: boolean;
  ci?: string;
  run_in?: "ci";
  recheck?: boolean;
  since?: string[];
  select?: TestSelect;
  dir?: string;
  resources?: TestResources;
  parallel?: boolean;
  fast?: boolean;
};

export type TestResources = { cpus: number; memory_gb: number };

export type { FailedTest } from "./tests/types";
import type { FailedTest, StoredTestSelection } from "./tests/types";

import type { TestSelect } from "../plugins";
export type { TestSelect };

export type PolicyReview = {
  id: string;
  kind: "review";
  gate: Gate;
  skill: string;
  independence: Independence;
  failOn: Severity;
  scope?: ReviewScope;
  parallel?: boolean;
  minChangedLines?: number;
  paths?: PolicyPaths;
  except?: PolicyPaths;
  after?: string[];
  optional?: boolean;
  recheck?: boolean;
};

export type ReviewScope = "candidate" | "diff";

export type EvidenceMedia = "image" | "video";

export type PreviewApprovalMode = "human";

export type PolicyEvidence = {
  id: string;
  kind: "evidence";
  gate: Gate;
  media?: EvidenceMedia[];
  minimum?: number;
  hint?: string;
  paths?: PolicyPaths;
  except?: PolicyPaths;
  after?: string[];
  optional?: boolean;
  recheck?: boolean;
};

export type PolicyPreview = {
  id: string;
  kind: "preview";
  gate: Gate;
  approval: PreviewApprovalMode;
  hint?: string;
  paths?: PolicyPaths;
  except?: PolicyPaths;
  after?: string[];
  optional?: boolean;
  recheck?: boolean;
};

export type VerifyConfig =
  | null
  | boolean
  | string
  | number
  | readonly VerifyConfig[]
  | { readonly [key: string]: VerifyConfig };
export type PolicyVerify = {
  id: string;
  kind: "verify";
  gate: Gate;
  stageId: string;
  config: VerifyConfig;
  /* Why: A person decides even when the check passes. */
  approval?: "always";
  paths?: PolicyPaths;
  except?: PolicyPaths;
  after?: string[];
  optional?: boolean;
  recheck?: boolean;
};

export type ResolvedVerify = PolicyVerify & ProfileMarks;

export type RuleOnFail = "fix" | "approve";

export type PolicyRule = {
  id: string;
  // Security: Path from the policy root. A regular file, not a symlink.
  probe: string;
  exec?: string[];
  summary: string;
  paths?: PolicyPaths;
  except?: PolicyPaths;
  failOn: Severity;
  onFail?: RuleOnFail;
  recheck?: boolean;
};

export type PolicyItem =
  | PolicyCommand
  | PolicyReview
  | PolicyEvidence
  | PolicyPreview
  | PolicyVerify;

export type PolicyProfile = { skip?: string[]; add?: string[] };

export type PolicyProfiles = Record<string, PolicyProfile>;

/* Why: `skipped`, `skippedBy` and `added` are set for one change by `applyProfile` and are never part of a policy file.
   An item that still has `optional` runs nowhere. `added` keeps what the file gave the item. */
type ProfileMarks = {
  optional?: boolean;
  skipped?: string;
  skippedBy?: { profile: string; route: string };
  added?: { optional?: true; paths?: string[]; except?: string[]; minChangedLines?: number };
};

export type PolicyDocument = {
  specVersion: SpecVersion;
  description?: string;
  retry?: RetryPolicy;
  rerun?: RerunPolicy;
  review_first?: ReviewFirstPolicy;
  profiles?: PolicyProfiles;
  imports?: PolicyImport[];
  items?: PolicyItem[];
};

export type PolicyFile = {
  path: string;
  sha256: string;
};

export type RerunCiMode = "all" | "failed";

export type RerunPolicy = {
  conflict?: { run?: string[]; reviews: boolean };
  ci?: { run: RerunCiMode };
};

export type ReviewFirstPolicy = { since_reviews?: string[] };

export type ResolvedCommand = ProfileMarks & {
  id: string;
  kind: "command";
  gate: Gate;
  exec: string[];
  timeoutSeconds: number;
  paths?: string[];
  except?: string[];
  after?: string[];
  ci?: string;
  run_in?: "ci";
  recheck?: boolean;
  since?: string[];
  select?: TestSelect;
  dir?: string;
  resources?: TestResources;
  parallel?: boolean;
  fast?: boolean;
};

export type ResolvedReview = ProfileMarks & {
  id: string;
  kind: "review";
  gate: Gate;
  skill: string;
  independence: Independence;
  failOn: Severity;
  scope?: ReviewScope;
  parallel?: boolean;
  minChangedLines?: number;
  paths?: string[];
  except?: string[];
  after?: string[];
  recheck?: boolean;
};

export type ResolvedEvidence = ProfileMarks & {
  id: string;
  kind: "evidence";
  gate: Gate;
  media: EvidenceMedia[];
  minimum: number;
  hint?: string;
  paths?: string[];
  except?: string[];
  after?: string[];
  recheck?: boolean;
  /* Why: Another check shows these files to a person, so only files of the commit being checked count. */
  thisCommit?: true;
};

export type ResolvedPreview = ProfileMarks & {
  id: string;
  kind: "preview";
  gate: Gate;
  approval: PreviewApprovalMode;
  hint?: string;
  paths?: string[];
  except?: string[];
  after?: string[];
  recheck?: boolean;
};

export type PublishedEvidence = {
  id?: string;
  checkId: string;
  media: EvidenceMedia;
  commit: string;
};

export type PreviewApproval = {
  task: string;
  checkId: string;
  commit: string;
  url: string;
  approvedBy: string;
  approvedAt: string;
};

export type ResolvedSetup = {
  id: string;
  kind: "setup";
  gate: Gate;
  exec: string[];
  timeoutSeconds: number;
  paths?: string[];
  except?: string[];
};

export type ResolvedRule = {
  id: string;
  probe: string;
  probeSha256: string;
  exec: string[];
  summary: string;
  paths?: string[];
  except?: string[];
  failOn: Severity;
  onFail: RuleOnFail;
  recheck?: boolean;
};

export type ResolvedUnsupported = ProfileMarks & {
  id: string;
  kind: string;
  gate: Gate;
  supported: false;
  paths?: string[];
  except?: string[];
  after?: string[];
};

export type ResolvedItem =
  | ResolvedCommand
  | ResolvedReview
  | ResolvedEvidence
  | ResolvedPreview
  | ResolvedVerify
  | ResolvedSetup
  | ResolvedUnsupported;

export type ResolvedRequirement = Exclude<ResolvedItem, ResolvedSetup>;

export type ResolvedPolicyPresent = {
  skillFiles?: ReadonlyMap<string, Uint8Array>;
  probeFiles?: ReadonlyMap<string, Uint8Array>;
  source: "repo";
  digest: string;
  entryPath: string;
  setup: ResolvedSetup[];
  items: ResolvedRequirement[];
  rules?: ResolvedRule[];
  retry?: RetryPolicy;
  rerun?: RerunPolicy;
  review_first?: ReviewFirstPolicy;
  profiles?: PolicyProfiles;
  // Why: The file behind each import prefix, so a check's ID leads to the file that defines it.
  importFiles?: Record<string, string>;
  files: PolicyFile[];
};

export type ResolvedPolicyAbsent = {
  source: "none";
  digest: null;
  entryPath: null;
  setup: ResolvedSetup[];
  items: ResolvedRequirement[];
  files: PolicyFile[];
};

export type ResolvedPolicy = ResolvedPolicyPresent | ResolvedPolicyAbsent;

export type PolicyLoadResult =
  | { ok: true; policy: ResolvedPolicy }
  | {
      ok: false;
      source: "repo";
      message: string;
      main?: string;
      kind: "not_found" | "invalid" | "unavailable";
      retryAfterMs?: number;
      // Why: The fault is in `.agents/paws.yaml`, which the policy reads too.
      config?: true;
      unreadable?: true;
      // Why: Nobody read the commit that the rules come from, so nothing is known about the rules.
      unread?: true;
      unsupportedField?: string;
    };

export type Finding = {
  severity: Severity;
  location: string;
  explanation: string;
  evidence: string;
};

export type Artifact = {
  path: string;
  sha256: string;
};

export type ProducerIdentity = {
  name: string;
  version: string;
};

export type ReviewProducer = {
  session: string;
  model: string;
  provider: string;
  // Why: The name of the service that was asked for the model. Unset when the agent asked its maker.
  requestedThrough?: string;
};

export type CommandExec = {
  argv: string[];
  exitCode: number | null;
  timedOut: boolean;
  dirty: boolean;
  headMoved: boolean;
  durationMs: number;
  truncated: boolean;
};

export type CommandRecord = {
  specVersion: SpecVersion;
  recordType: "command";
  task?: string;
  itemId: string;
  base: string;
  head: string;
  policyDigest: string;
  attempt: number;
  evaluator: ProducerIdentity;
  producer: ProducerIdentity;
  exec: CommandExec;
  artifacts: Artifact[];
  ci?: CiProvenance;
  turn?: { at: number };
  carried?: { head: string };
};

export type CiProvenance = {
  log?: string;
  run: string | null;
  checks: CiCheckConclusion[];
};

export type CiCheckConclusion = { name: string; conclusion: string; url: string | null };

export type CiResult = CiProvenance & { id: string };

export class DraftCiTimeout extends Error {}
export class DraftConflict extends Error {}
export type CiSource = CiResult | { id: string; later: () => Promise<CiResult | null> };

export type CarriedPass = { id: string; head: string };

export type TurnPass = {
  rejected?: "dirty" | "other";
  id: string;
  command: string;
  head: string;
  base: string;
  policyDigest: string;
  at: number;
  durationMs: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
};

export type ReviewRecord = {
  specVersion: SpecVersion;
  recordType: "review";
  task?: string;
  itemId: string;
  base: string;
  head: string;
  policyDigest: string;
  attempt: number;
  evaluator: ProducerIdentity;
  producer: ReviewProducer;
  findings: Finding[];
  artifacts: Artifact[];
  carried?: { head: string };
};

export type EvidenceRecord = CommandRecord | ReviewRecord;

export type CandidateIdentity = {
  task?: string;
  session: string;
  model: string;
  provider: string;
};

export type ItemState = CloseoutItemState;

export type DecisionName = "accepted" | "rejected" | "blocked";

export type DecisionItem = {
  stage?: {
    displayName: string;
    stageId: string;
    visualReview?: true;
    approval?: RecordedApproval;
    findings: Finding[];
    evidence: { id: string; sha256: string }[];
  };
  id: string;
  kind: string;
  state: ItemState;
  message: string;
  code?: CloseoutCheckCode;
  attempt?: number;
  skippedBy?: { profile: string; route: string };
  ci?: CiProvenance;
  // Why: `message` also says where a reused result came from. This is the result alone.
  withoutReuse?: string;
  // Why: A check that was put off behind others and is still needed.
  unrun?: true;
  output?: string;
  // Why: Set when a review used up its tries, for the question that offers more.
  reviewLimit?: number;
};

export type DecisionWarning = {
  code: string;
  message: string;
};

export type DecisionPolicy = {
  path: string | null;
  digest: string | null;
  absent: boolean;
};

/* Why: What the message of a blocked decision says and code needs: the code host didn't answer, or main's policy has a field that this Paws doesn't know. */
export type BlockReason = { hostUnreachable?: true; unsupportedField?: string };

export function blockReason({ hostUnreachable, unsupportedField }: BlockReason): BlockReason {
  return {
    ...(hostUnreachable ? { hostUnreachable } : {}),
    ...(unsupportedField === undefined ? {} : { unsupportedField }),
  };
}

export type DecisionDocument = BlockReason & {
  specVersion: SpecVersion;
  decision: DecisionName;
  gate: Gate;
  base: string;
  head: string;
  message?: string;
  candidate: CandidateIdentity;
  policy: DecisionPolicy;
  items: DecisionItem[];
  warnings: DecisionWarning[];
};

export type EvidenceInvalid = {
  path?: string;
  message: string;
};

export type EvidenceSnapshot = {
  records: EvidenceRecord[];
  invalid?: EvidenceInvalid;
};

export interface EvidenceStore {
  load(): Promise<EvidenceSnapshot>;
  add(record: EvidenceRecord): Promise<void>;
}

export type CommandRunRequest = {
  cwd: string;
  argv: string[];
  timeoutSeconds: number;
};

export type CommandRunResult = CommandExec & {
  artifacts: Artifact[];
  failedTests?: FailedTest[];
  testNote?: string;
  testSelection?: StoredTestSelection;
};

export interface CommandRunner {
  run(request: CommandRunRequest): Promise<CommandRunResult>;
}

export type ReviewRequest = {
  skillFiles?: ReadonlyMap<string, Uint8Array>;
  checkoutExclusions?: readonly string[];
  item: ResolvedReview;
  candidate: CandidateIdentity;
  base: string;
  head: string;
  policyDigest: string;
  /* Invariant: The number that this review gets when it is recorded, so the same round asks only once. */
  round: number;
  worktree: string;
  earlier?: readonly EarlierFinding[];
};

export type EarlierFinding = {
  severity: Severity;
  location: string;
  explanation: string;
  head: string;
  status: "fixed" | "open";
};

export type ReviewResult = {
  producer: ReviewProducer;
  findings: Finding[];
  artifacts: Artifact[];
};

export interface Reviewer {
  review(request: ReviewRequest): Promise<ReviewResult>;
}
