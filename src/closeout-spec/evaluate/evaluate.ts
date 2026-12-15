/**
 * Pure Closeout draft 0.1 evaluator. Spec section 8.
 *
 * Given a resolved policy, evidence records, the candidate, and a trust set,
 * this returns a decision document. It does not read the disk, spawn a
 * process, or load YAML. Callers supply changed paths and any read errors.
 */

import {
  SPEC_VERSION,
  STALE_POLICY_EVIDENCE,
  type CandidateIdentity,
  type CommandExec,
  type CiProvenance,
  type CommandRecord,
  type DecisionDocument,
  type DecisionItem,
  type DecisionName,
  type DecisionWarning,
  type EvidenceApproval,
  type EvidenceRecord,
  type Finding,
  type Gate,
  type ItemState,
  type PublishedEvidence,
  type ResolvedCommand,
  type ResolvedEvidence,
  type ResolvedPreview,
  type ResolvedItem,
  type ResolvedPolicy,
  type ResolvedReview,
  type ResolvedRule,
  type ResolvedSetup,
  type RetryPolicy,
  type ReviewRecord,
  type Severity,
} from "../index";
import { evidenceAttemptKey } from "../retry";
import { probeArgv, probeArtifactPath } from "../rule-result";
import { isSinceArgv } from "../since";
import { isPreExisting, type ChangedLines } from "../review/changed";
import { routeSkips, type CloseoutRoute } from "./route";
import { POLICY_SCHEMA_SUMMARY } from "../policy/schema-summary";
import { anyPathMatches } from "./paths";
import { producerTrusted, type EvaluateTrust } from "./trust";

/**
 * Exit 2 is an invalid invocation. It is not a decision document.
 * {@link decisionExit} maps a document to 0, 1, or 3.
 */
export const INVALID_INVOCATION_EXIT = 2;

const MESSAGE_LIMIT = 4000;

const BLOCKING: readonly ItemState[] = [
  "exhausted",
  "unsupported",
  "missing",
  "stale",
  "invalid",
  "untrusted",
  "independence",
];

/**
 * What to judge. `task` overrides `candidate.task` when both are set.
 *
 * `changedPaths` is the diff between `base` and `head`. Leave it unset when
 * the diff could not be read: requirements that have `paths` are `invalid`,
 * not `skipped`, and the decision message starts with
 * `changed paths are unavailable`.
 *
 * `evidenceError` blocks the decision before any requirement is judged. Use
 * it when the evidence directory cannot be read or a file fails the schema.
 *
 * `policyLoadError` blocks the decision with `policy.absent` false and null
 * path and digest. The policy argument is not consulted.
 *
 * `published` is the task's videos and screenshots at `head` or an ancestor
 * of it. An `evidence` requirement counts them. Without it, that requirement
 * fails.
 *
 * `changedLineRanges` maps `base..head` to the head lines added or changed in
 * that range. A review finding at a readable `path:line` outside the lines of
 * its record's range is pre-existing: it neither fails the item nor counts
 * toward the retry budget. A record whose range is absent keeps every finding.
 *
 * `approvals` are the reviews of this task's files. An `approval: human`
 * requirement with enough files and no approval covering all of them is
 * `missing`, which blocks the decision without starting a fix round.
 */
export type EvaluateRequest = {
  base: string;
  head: string;
  gate: Gate;
  task?: string;
  candidate: CandidateIdentity;
  changedPaths?: readonly string[] | null;
  changedLines?: number;
  changedLineRanges?: ReadonlyMap<string, ChangedLines>;
  retryBaseline?: readonly string[];
  evidenceError?: string;
  policyLoadError?: string;
  candidatePolicyError?: string;
  published?: readonly PublishedEvidence[];
  approvals?: readonly EvidenceApproval[];
  route?: CloseoutRoute;
  routeHighRiskGlobs?: readonly string[];
};

export const POLICY_VALID_ID = "policy-valid";

/**
 * A rule judged like a command at `beforePR`. Its record's argv is {@link probeArgv} at that
 * record's own base and head, and the record lists the probe it ran with the policy's hash.
 */
export type RuleRequirement = ResolvedRule & { kind: "rule" };

export function ruleRequirement(rule: ResolvedRule): RuleRequirement {
  return { ...rule, kind: "rule" };
}

type Judged = ResolvedItem | RuleRequirement;

export function decisionExit(decision: DecisionName): 0 | 1 | 3 {
  if (decision === "accepted") return 0;
  if (decision === "rejected") return 1;
  return 3;
}

export function evaluate(
  policy: ResolvedPolicy,
  records: readonly EvidenceRecord[],
  request: EvaluateRequest,
  trust?: EvaluateTrust,
): DecisionDocument {
  const candidate = candidateDocument(request);
  if (request.policyLoadError !== undefined) {
    return {
      specVersion: SPEC_VERSION,
      decision: "blocked",
      gate: request.gate,
      base: request.base,
      head: request.head,
      message: clip(request.policyLoadError),
      candidate,
      policy: { path: null, digest: null, absent: false },
      items: [],
      warnings: [],
    };
  }

  const warnings = warningsFor(policy);
  const blocked = (
    message: string,
    decisionPolicy: DecisionDocument["policy"] = policyIdentity(policy),
  ): DecisionDocument => ({
    specVersion: SPEC_VERSION,
    decision: "blocked",
    gate: request.gate,
    base: request.base,
    head: request.head,
    message: clip(message),
    candidate,
    policy: decisionPolicy,
    items: [],
    warnings,
  });

  if (policy.source === "none")
    return blocked("no Closeout policy on origin/main: add .agents/closeout.yaml");
  if (request.evidenceError !== undefined) return blocked(request.evidenceError);
  const taskError = retryTaskError(policy, taskOf(request));
  if (taskError !== undefined) return blocked(taskError);

  const skips = routeSkips(request.route, policy.items, request.gate, {
    paths: request.changedPaths,
    lines: request.changedLines,
    baseHighRiskGlobs: request.routeHighRiskGlobs,
  });
  const items: DecisionItem[] = [];
  let setupFailed = false;
  let pathsUnreadable = false;
  for (const step of policy.setup) {
    if (step.gate !== request.gate) continue;
    let result = judgeItem(step, policy, records, request, trust);
    if (result.message === "changed paths are unavailable") pathsUnreadable = true;
    if (setupFailed && result.state === "missing") {
      result = { id: result.id, kind: result.kind, state: "skipped", message: "setup failed" };
    }
    if (result.state === "failed" || result.state === "exhausted") setupFailed = true;
    items.push(result);
  }
  for (const item of policy.items) {
    if (item.gate !== request.gate) continue;
    let result = judgeItem(item, policy, records, request, trust, skips);
    if (result.message === "changed paths are unavailable") pathsUnreadable = true;
    // §5.4: a missing review stays missing. Only a later command is skipped.
    if (
      setupFailed &&
      item.kind === "command" &&
      !isUnsupported(item) &&
      result.state === "missing"
    ) {
      result = { id: result.id, kind: result.kind, state: "skipped", message: "setup failed" };
    }
    items.push(result);
  }
  if (request.gate === "beforePR") {
    for (const rule of policy.rules ?? []) {
      const result = judgeItem(ruleRequirement(rule), policy, records, request, trust);
      if (result.message === "changed paths are unavailable") pathsUnreadable = true;
      items.push(result);
    }
  }
  if (request.candidatePolicyError !== undefined) {
    items.push({
      id: POLICY_VALID_ID,
      kind: "rule",
      state: "failed",
      message: clip(
        `P1 finding: the changed Closeout policy does not load: ${request.candidatePolicyError.slice(0, MESSAGE_LIMIT - POLICY_SCHEMA_SUMMARY.length - 100)}\n\n${POLICY_SCHEMA_SUMMARY}`,
      ),
    });
  }

  const decision = decide(items);
  const document: DecisionDocument = {
    specVersion: SPEC_VERSION,
    decision,
    gate: request.gate,
    base: request.base,
    head: request.head,
    candidate,
    policy: policyIdentity(policy),
    items,
    warnings,
  };
  if (pathsUnreadable) document.message = "changed paths are unavailable";
  return document;
}

function decide(items: readonly DecisionItem[]): DecisionName {
  if (items.some((item) => BLOCKING.includes(item.state))) return "blocked";
  if (items.some((item) => item.state === "failed")) return "rejected";
  return "accepted";
}

function judgeItem(
  item: Judged,
  policy: ResolvedPolicy,
  records: readonly EvidenceRecord[],
  request: EvaluateRequest,
  trust: EvaluateTrust | undefined,
  skips?: ReadonlyMap<string, string>,
): DecisionItem {
  const paths = item.paths;
  if (paths !== undefined && paths.length > 0) {
    if (request.changedPaths == null) {
      return row(item, "invalid", "changed paths are unavailable");
    }
    if (!anyPathMatches(paths, request.changedPaths, item.except)) {
      return row(item, "skipped", "no changed path matches");
    }
  }
  if (
    isReview(item) &&
    item.minChangedLines !== undefined &&
    request.changedLines !== undefined &&
    request.changedLines < item.minChangedLines
  ) {
    return row(
      item,
      "skipped",
      `${request.changedLines} changed lines, under minChangedLines ${item.minChangedLines}`,
    );
  }
  const routed = isReview(item) ? skips?.get(item.id) : undefined;
  if (routed !== undefined) return row(item, "skipped", routed);
  if (isUnsupported(item)) {
    return row(item, "unsupported", `kind ${item.kind} is not supported`);
  }
  if (item.kind === "evidence") {
    return judgeEvidence(item, request.published ?? [], request.approvals ?? [], taskOf(request));
  }
  if (item.kind === "preview") {
    const accept = previewAcceptFor(item, request.approvals ?? [], taskOf(request), request.head);
    if (accept === undefined) return row(item, "missing", PREVIEW_WAITING);
    return row(
      item,
      "passed",
      `accepted by ${accept.approvedBy} at ${accept.approvedAt}${accept.url ? ` on ${accept.url}` : ""}`,
    );
  }
  const retry = policy.source === "none" ? undefined : policy.retry;
  const blocked = retryBlock(item, retry, policy.digest ?? "", records, request, trust);
  if (blocked) return blocked;

  const task = taskOf(request);
  const taskScope = retry?.scope === "task";
  const matching = records.filter(
    (record) =>
      record.itemId === item.id &&
      record.base === request.base &&
      record.head === request.head &&
      record.policyDigest === (policy.digest ?? "") &&
      (!taskScope || record.task === task),
  );
  if (matching.length === 0) {
    const previous = records.filter(
      (record) => record.itemId === item.id && (!taskScope || record.task === task),
    );
    if (previous.some((record) => record.base === request.base && record.head === request.head))
      return row(item, "stale", STALE_POLICY_EVIDENCE);
    return previous.length > 0
      ? row(item, "stale", "evidence is for a different candidate or policy")
      : row(item, "missing", "no evidence for this candidate and policy");
  }
  const attempts = new Set<number>();
  for (const record of matching) {
    if (attempts.has(record.attempt)) {
      return row(item, "invalid", "duplicate evidence attempt");
    }
    attempts.add(record.attempt);
  }
  let latest = matching[0];
  if (latest === undefined)
    return row(item, "missing", "no evidence for this candidate and policy");
  for (const record of matching) {
    if (record.attempt > latest.attempt) latest = record;
  }
  return judgeRecord(item, latest, request, trust);
}

type RetryTally = {
  retry: RetryPolicy;
  failed: number;
  /** Distinct heads with a failed review attempt, per finding location. */
  repeats: Map<string, number>;
  /** The finding locations of the latest failed review attempt. */
  latest: Set<string>;
};

/** Failed attempts for `item` under its retry policy, counted as {@link retryBlock} counts them. */
function retryTally(
  item: Judged,
  retry: RetryPolicy | undefined,
  digest: string,
  records: readonly EvidenceRecord[],
  request: EvaluateRequest,
  trust: EvaluateTrust | undefined,
): RetryTally | "duplicate" {
  retry ??= { maxFailedAttemptsPerItem: 3, scope: taskOf(request) ? "task" : "candidate" };
  if (item.kind === "setup") retry = { ...retry, maxFailedAttemptsPerItem: 2 };
  const task = taskOf(request);
  const seen = new Set<string>();
  const failedHeads = new Set<string>();
  const repeatHeads = new Map<string, Set<string>>();
  const tally: RetryTally = { retry, failed: 0, repeats: new Map(), latest: new Set() };
  let latestAttempt: number | undefined;
  for (const record of records) {
    if (record.itemId !== item.id || record.policyDigest !== digest) continue;
    if (retry.scope === "task") {
      if (task.trim().length === 0 || record.task !== task) continue;
    } else if (record.base !== request.base || record.head !== request.head) {
      continue;
    }
    const attemptKey = `${record.base}\0${record.head}\0${record.attempt}`;
    if (seen.has(attemptKey)) return "duplicate";
    seen.add(attemptKey);
    if (
      !request.retryBaseline?.includes(evidenceAttemptKey(record)) &&
      recordFailed(item, record, request, trust)
    ) {
      failedHeads.add(item.kind === "setup" ? attemptKey : record.head);
      if (isReview(item) && record.recordType === "review") {
        const keys = new Set(
          blockingFindings(record, request)
            .filter((finding) => severityRank(finding.severity) <= severityRank(item.failOn))
            .map((finding) => findingKey(finding.location)),
        );
        for (const key of keys) {
          const heads = repeatHeads.get(key) ?? new Set<string>();
          heads.add(record.head);
          repeatHeads.set(key, heads);
        }
        if (
          record.head === request.head &&
          (latestAttempt === undefined || record.attempt > latestAttempt)
        ) {
          tally.latest = keys;
          latestAttempt = record.attempt;
        }
      }
    }
  }
  tally.failed = failedHeads.size;
  for (const [key, heads] of repeatHeads) tally.repeats.set(key, heads.size);
  if (latestAttempt === undefined) tally.latest = new Set(repeatHeads.keys());
  return tally;
}

export function retryBlock(
  item: Judged,
  retry: RetryPolicy | undefined,
  digest: string,
  records: readonly EvidenceRecord[],
  request: EvaluateRequest,
  trust: EvaluateTrust | undefined,
): DecisionItem | undefined {
  const tally = retryTally(item, retry, digest, records, request, trust);
  if (tally === "duplicate") return row(item, "invalid", "duplicate evidence attempt");
  const { failed, repeats } = tally;
  retry = tally.retry;
  if (isReview(item) && retry.maxFailedReviewAttempts !== undefined) {
    let message: string;
    if (failed >= retry.maxFailedReviewAttempts) {
      message = `${failed} of ${retry.maxFailedReviewAttempts} allowed failed review attempts used.`;
    } else {
      const repeated = [...repeats.keys()]
        .sort()
        .find((key) => repeats.get(key)! >= retry.maxFailedAttemptsPerItem);
      if (repeated === undefined) return undefined;
      message = `${repeated} failed in ${repeats.get(repeated)} of ${retry.maxFailedAttemptsPerItem} allowed review attempts.`;
    }
    return row(item, "exhausted", `${message} Stop retrying and ask for help.`);
  }
  if (failed < retry.maxFailedAttemptsPerItem) return undefined;
  return row(
    item,
    "exhausted",
    `${failed} of ${retry.maxFailedAttemptsPerItem} allowed failed attempts used. Stop retrying and ask for help.`,
  );
}

/**
 * Failed attempts `item` may still record before it is exhausted, if it keeps failing the way it
 * last failed. A review keeps failing on the locations of its latest failed attempt. `null` when
 * the evidence cannot be counted.
 */
export function attemptsLeft(
  item: Judged,
  retry: RetryPolicy | undefined,
  digest: string,
  records: readonly EvidenceRecord[],
  request: EvaluateRequest,
  trust: EvaluateTrust | undefined,
): number | null {
  const tally = retryTally(item, retry, digest, records, request, trust);
  if (tally === "duplicate") return null;
  const { failed, repeats, latest } = tally;
  const max = tally.retry.maxFailedAttemptsPerItem;
  if (!isReview(item) || tally.retry.maxFailedReviewAttempts === undefined)
    return Math.max(0, max - failed);
  let left = tally.retry.maxFailedReviewAttempts - failed;
  for (const key of latest) left = Math.min(left, max - (repeats.get(key) ?? 0));
  return Math.max(0, left);
}

function findingKey(location: string): string {
  let key = location.trim();
  for (let index = 0; index < 2; index += 1) {
    const colon = key.lastIndexOf(":");
    if (colon <= 0 || !/^[0-9]+$/.test(key.slice(colon + 1))) break;
    key = key.slice(0, colon);
  }
  return key;
}

function recordFailed(
  item: Judged,
  record: EvidenceRecord,
  request: EvaluateRequest,
  trust: EvaluateTrust | undefined,
): boolean {
  return judgeRecord(item, record, request, trust).state === "failed";
}

function judgeRecord(
  item: Judged,
  record: EvidenceRecord,
  request: EvaluateRequest,
  trust: EvaluateTrust | undefined,
): DecisionItem {
  if (isRule(item)) {
    if (record.recordType !== "command") return kindMismatch(item, record.attempt);
    return judgeRule(item, record, trust);
  }
  if (isCommandLike(item)) {
    if (record.recordType !== "command") return kindMismatch(item, record.attempt);
    return judgeCommand(item, item.exec, record, item.kind === "setup", trust);
  }
  if (isReview(item)) {
    if (record.recordType !== "review") return kindMismatch(item, record.attempt);
    return judgeReview(item, record, request);
  }
  return row(item, "unsupported", `kind ${item.kind} is not supported`);
}

function judgeEvidence(
  item: ResolvedEvidence,
  published: readonly PublishedEvidence[],
  approvals: readonly EvidenceApproval[],
  task: string,
): DecisionItem {
  const found = countEvidence(item, published);
  if (found < item.minimum) {
    return row(
      item,
      "failed",
      `${found} of ${item.minimum} ${mediaNoun(item, item.minimum)} published. ${evidenceRequest(item)}`,
    );
  }
  const counted = `${found} ${mediaNoun(item, found)}`;
  if (item.approval !== "human") return row(item, "passed", `${counted} published`);
  const approval = approvalFor(item, published, approvals, task);
  if (approval === undefined) {
    return row(item, "missing", `${counted} published, waiting for a visual review in Paws`);
  }
  return row(
    item,
    "passed",
    `${counted} approved by ${approval.approvedBy} at ${approval.approvedAt}`,
  );
}

function countedEvidence(
  item: ResolvedEvidence,
  published: readonly PublishedEvidence[],
): PublishedEvidence[] {
  return published.filter((entry) => entry.checkId === item.id && item.media.includes(entry.media));
}

/** Files published for this requirement in an allowed media kind. */
export function countEvidence(
  item: ResolvedEvidence,
  published: readonly PublishedEvidence[],
): number {
  return countedEvidence(item, published).length;
}

/**
 * The latest approval of this task's check that names every counted file.
 * A file published after the review, or one without an id, has no approval.
 */
export function approvalFor(
  item: ResolvedEvidence,
  published: readonly PublishedEvidence[],
  approvals: readonly EvidenceApproval[],
  task: string,
): EvidenceApproval | undefined {
  const ids = countedEvidence(item, published).map((entry) => entry.id);
  if (ids.length === 0) return undefined;
  let latest: EvidenceApproval | undefined;
  for (const approval of approvals) {
    if (approval.task !== task || approval.checkId !== item.id) continue;
    if (!ids.every((id) => id !== undefined && approval.evidenceIds.includes(id))) continue;
    if (latest === undefined || approval.approvedAt > latest.approvedAt) latest = approval;
  }
  return latest;
}

export const PREVIEW_WAITING =
  "waiting for a person to accept the live preview of this head in Paws";

export function previewRequest(item: ResolvedPreview): string {
  const ask = "Call show_preview so a person can try the change, then a person accepts it in Paws.";
  return item.hint === undefined ? ask : `${item.hint} ${ask}`;
}

export function previewAcceptFor(
  item: ResolvedPreview,
  approvals: readonly EvidenceApproval[],
  task: string,
  head: string,
): EvidenceApproval | undefined {
  let latest: EvidenceApproval | undefined;
  for (const approval of approvals) {
    if (approval.task !== task || approval.checkId !== item.id || approval.commit !== head)
      continue;
    if (latest === undefined || approval.approvedAt > latest.approvedAt) latest = approval;
  }
  return latest;
}

/** Shown with an `approval: human` requirement. */
export const VISUAL_REVIEW_HINT = "Publish the screenshots, then a person reviews them in Paws.";

/** What the agent does to satisfy an evidence requirement. */
export function evidenceRequest(item: ResolvedEvidence): string {
  const parts = [
    item.hint,
    `Call publish_artifact with checkId "${item.id}" for each file.`,
    item.approval === "human" ? VISUAL_REVIEW_HINT : undefined,
  ];
  return parts.filter((part) => part !== undefined).join(" ");
}

function mediaNoun(item: ResolvedEvidence, count: number): string {
  const one =
    item.media.length === 1
      ? item.media[0] === "video"
        ? "video"
        : "screenshot"
      : "screenshot or video";
  if (count === 1) return one;
  return item.media.length === 1 ? `${one}s` : "screenshots or videos";
}

function judgeCommand(
  item: ResolvedItem,
  exec: readonly string[],
  record: CommandRecord,
  allowDirty: boolean,
  trust: EvaluateTrust | undefined,
): DecisionItem {
  const attempt = record.attempt;
  if (!producerTrusted(record.producer.name, record.producer.version, trust)) {
    return row(item, "untrusted", "command evidence producer is not trusted", attempt);
  }
  if (
    !argvEquals(record.exec.argv, exec) &&
    !(item.kind === "command" && "since" in item && isSinceArgv(record.exec.argv, item.since))
  ) {
    return row(item, "invalid", "command evidence does not match the policy argv", attempt);
  }
  const judged = applyExec(item, record.exec, allowDirty, attempt);
  if (judged.state !== "passed" && record.ci)
    return row(item, judged.state, ciMessage(record.ci), attempt);
  if (judged.state !== "passed") return judged;
  if (record.ci) return row(item, "passed", ciMessage(record.ci), attempt);
  if (record.turn) return row(item, "passed", turnMessage(record.turn.at), attempt);
  if (record.carried) return row(item, "passed", carriedMessage(record.carried.head), attempt);
  return judged;
}

export const CARRIED_PREFIX = "carried from ";

export function carriedMessage(head: string): string {
  return `${CARRIED_PREFIX}${head.slice(0, 12)}: passed there, not run again after the conflict fix`;
}

export function turnMessage(at: number): string {
  return `passed in the agent's turn at ${new Date(at).toISOString()}`;
}

/** How a result taken from CI reads: "from CI run <url>: `test (0/4)` success, …". */
export function ciMessage(ci: CiProvenance): string {
  const checks = ci.checks.map((check) => `\`${check.name}\` ${check.conclusion}`).join(", ");
  return `from CI run ${ci.run ?? "(no link)"}: ${checks}`;
}

/**
 * A rule result passes when the policy's probe exited 0 against a clean checkout at its head. A
 * non-zero exit is a finding at the rule's `failOn`.
 */
function judgeRule(
  item: RuleRequirement,
  record: CommandRecord,
  trust: EvaluateTrust | undefined,
): DecisionItem {
  const attempt = record.attempt;
  if (!producerTrusted(record.producer.name, record.producer.version, trust)) {
    return row(item, "untrusted", "rule result producer is not trusted", attempt);
  }
  if (!argvEquals(record.exec.argv, probeArgv(item, record.base, record.head))) {
    return row(item, "invalid", "rule result does not match the probe argv", attempt);
  }
  const probe = probeArtifactPath(item.probeSha256, item.probe);
  if (
    !record.artifacts.some(
      (artifact) => artifact.path === probe && artifact.sha256 === item.probeSha256,
    )
  ) {
    return row(item, "invalid", "rule result does not match the policy probe hash", attempt);
  }
  const judged = applyExec(item, record.exec, false, attempt);
  if (judged.state === "passed" && record.turn)
    return row(item, "passed", turnMessage(record.turn.at), attempt);
  if (judged.state !== "failed") return judged;
  const message = judged.message.replace(/^command /, "probe ");
  // A probe that never finished judged nothing, so its failure is not a finding.
  if (record.exec.timedOut || record.exec.exitCode === null)
    return row(item, "failed", `${message}; the rule was not judged: ${item.summary}`, attempt);
  return row(item, "failed", `${message}; ${item.failOn} finding: ${item.summary}`, attempt);
}

function applyExec(
  item: Judged,
  exec: CommandExec,
  allowDirty: boolean,
  attempt: number,
): DecisionItem {
  if (exec.timedOut) return row(item, "failed", "command timed out", attempt);
  if (exec.exitCode === null) return row(item, "failed", "command could not start", attempt);
  if (exec.exitCode !== 0) return row(item, "failed", `command exited ${exec.exitCode}`, attempt);
  if (exec.headMoved) return row(item, "failed", "command moved HEAD", attempt);
  if (exec.dirty && !allowDirty) {
    return row(item, "failed", "command left the worktree dirty", attempt);
  }
  return row(item, "passed", "exited 0", attempt);
}

function judgeReview(
  item: ResolvedReview,
  record: ReviewRecord,
  request: EvaluateRequest,
): DecisionItem {
  const attempt = record.attempt;
  const blocking = blockingFindings(record, request);
  const preExisting = preExistingNote(record.findings.length - blocking.length);
  const finding = record.carried ? undefined : failingFinding(blocking, item.failOn);
  if (finding) {
    return row(
      item,
      "failed",
      `finding at ${finding.severity} meets failOn ${item.failOn}${preExisting}`,
      attempt,
    );
  }
  const independence = independenceFailure(item, record, request.candidate);
  if (independence !== undefined) return row(item, "independence", independence, attempt);
  if (record.carried) return row(item, "passed", carriedMessage(record.carried.head), attempt);
  return row(item, "passed", `review findings satisfy the policy${preExisting}`, attempt);
}

/** Findings that can fail the item, judged against the record's own `base..head`. */
function blockingFindings(record: ReviewRecord, request: EvaluateRequest): readonly Finding[] {
  const changed = request.changedLineRanges?.get(`${record.base}..${record.head}`);
  if (changed === undefined) return record.findings;
  return record.findings.filter((finding) => !isPreExisting(finding, changed));
}

function preExistingNote(count: number): string {
  if (count === 0) return "";
  return count === 1
    ? "; 1 finding is in pre-existing code and does not block"
    : `; ${count} findings are in pre-existing code and do not block`;
}

function failingFinding(findings: readonly Finding[], failOn: Severity): Finding | undefined {
  let worst: Finding | undefined;
  const limit = severityRank(failOn);
  for (const finding of findings) {
    const rank = severityRank(finding.severity);
    if (rank > limit) continue;
    if (worst === undefined || rank < severityRank(worst.severity)) worst = finding;
  }
  return worst;
}

function independenceFailure(
  item: ResolvedReview,
  record: ReviewRecord,
  candidate: CandidateIdentity,
): string | undefined {
  if (item.independence.differentSession && !distinct(candidate.session, record.producer.session)) {
    return "reviewer does not satisfy differentSession";
  }
  if (
    item.independence.differentModel &&
    record.producer.fallback !== true &&
    !distinct(candidate.model, record.producer.model)
  ) {
    return "reviewer does not satisfy differentModel";
  }
  return undefined;
}

/** Both values must be non-empty after trimming, and they must differ. */
function distinct(left: string, right: string): boolean {
  return left.trim().length > 0 && right.trim().length > 0 && left !== right;
}

function severityRank(severity: Severity): number {
  switch (severity) {
    case "P0":
      return 0;
    case "P1":
      return 1;
    case "P2":
      return 2;
    case "P3":
      return 3;
  }
}

function kindMismatch(item: Judged, attempt: number): DecisionItem {
  return row(item, "invalid", "evidence kind does not match the requirement", attempt);
}

function retryTaskError(policy: ResolvedPolicy, task: string): string | undefined {
  const retry = policy.source === "none" ? undefined : policy.retry;
  if (retry?.scope === "task" && task.trim().length === 0) {
    return "task retry scope requires --task with a stable task ID";
  }
  if (task.length > 0 && (task.trim().length === 0 || byteLength(task) > 256)) {
    return "task ID must contain 1 to 256 bytes and cannot be blank";
  }
  return undefined;
}

function taskOf(request: EvaluateRequest): string {
  if (request.task !== undefined) return request.task;
  return request.candidate.task ?? "";
}

function candidateDocument(request: EvaluateRequest): CandidateIdentity {
  const task = taskOf(request);
  const candidate: CandidateIdentity = {
    session: request.candidate.session,
    model: request.candidate.model,
    provider: request.candidate.provider,
  };
  if (task.length > 0 && codePoints(task) <= 256) candidate.task = task;
  return candidate;
}

function policyIdentity(policy: ResolvedPolicy): DecisionDocument["policy"] {
  return {
    path: policy.entryPath,
    digest: policy.digest,
    absent: policy.source === "none",
  };
}

function warningsFor(policy: ResolvedPolicy): DecisionWarning[] {
  if (policy.source !== "none") return [];
  return [
    {
      code: "no-policy",
      message: "origin/main has no .agents/closeout.yaml, so Closeout ran no checks.",
    },
  ];
}

function row(item: Judged, state: ItemState, message: string, attempt?: number): DecisionItem {
  const result: DecisionItem = { id: item.id, kind: item.kind, state, message };
  if (attempt !== undefined) result.attempt = attempt;
  return result;
}

function isUnsupported(item: Judged): item is ResolvedItem & { supported: false } {
  return "supported" in item;
}

function isCommandLike(item: Judged): item is ResolvedCommand | ResolvedSetup {
  return !isUnsupported(item) && (item.kind === "command" || item.kind === "setup");
}

function isRule(item: Judged): item is RuleRequirement {
  return item.kind === "rule" && "probeSha256" in item;
}

function isReview(item: Judged): item is ResolvedReview {
  return !isUnsupported(item) && item.kind === "review";
}

function argvEquals(actual: readonly string[], expected: readonly string[]): boolean {
  if (actual.length !== expected.length) return false;
  for (let index = 0; index < actual.length; index += 1) {
    if (actual[index] !== expected[index]) return false;
  }
  return true;
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

function codePoints(value: string): number {
  return [...value].length;
}

function clip(message: string): string {
  return message.length <= MESSAGE_LIMIT ? message : message.slice(0, MESSAGE_LIMIT);
}
