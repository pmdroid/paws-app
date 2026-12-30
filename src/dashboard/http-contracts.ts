import {
  FINDINGS_API_PATH,
  FINDING_SEVERITIES,
  FINDING_STATUSES,
  DISMISS_REASON_LIMIT,
} from "./src/findings";
import { FINDING_GROUPS_API_PATH } from "./src/finding-groups";
import { z } from "zod";
import { errorBody, route, type RouteContract } from "../http-contract";
import * as view from "./src/contract";
import { ISSUE_STARTS_API_PATH } from "./src/issue-starts";

const text = z.string();
const number = z.number();
const flag = z.boolean();
const optional = text.optional();
const nullable = text.nullable();
const strings = z.array(text);
const time = z.object({ state: text, ms: number });
const project = z.object({ id: text, name: text }).nullable();
const resource = { source: z.enum(view.SOURCES), generatedAt: text };
const workspace = z.object({ name: text, team: text, repo: text, workspace: nullable });
const outage = z.object({
  repository: text,
  since: text,
  lastError: text,
  nextProbeAt: text,
  installationUrl: nullable,
});
const pull = z
  .object({
    number,
    url: text,
    title: optional,
    state: z.enum(["open", "merged", "closed"]).optional(),
    openedAt: optional,
    head: optional,
    mergeSha: optional,
    mergeUrl: optional,
    mergedAt: optional,
    ci: z
      .object({ state: z.enum(["pending", "passed", "failed"]), failed: strings, at: text })
      .optional(),
    size: z.object({ files: number, additions: number, deletions: number }).optional(),
  })
  .nullable();
const currentPhase = z
  .object({
    code: text,
    text,
    kind: z.enum(view.PHASE_KINDS),
    since: nullable,
    lastSignalAt: nullable,
  })
  .optional();
const mergePhase = z.enum(["ci", "queued", "merging"]).optional();
const check = z.object({
  name: text,
  state: z.enum(view.CI_CHECK_STATES),
  url: nullable,
  startedAt: nullable,
  completedAt: nullable,
  logTail: nullable,
  logPath: optional,
  logSource: z.enum(view.CI_LOG_SOURCES).nullable(),
  required: flag,
});
const ciWait = z
  .object({
    head: nullable,
    startedAt: nullable,
    checks: z.array(check),
    passed: number,
    total: number,
  })
  .optional();
const waitingFor = z.object({
  kind: z.enum(["slots", "quota", "runner"]),
  text,
  until: number.optional(),
});
const queue = z.object({
  position: number,
  busySlots: number,
  totalSlots: number,
  ownerCap: number.optional(),
  waitingFor: waitingFor.optional(),
});
const doing = z.object({
  kind: z.enum(view.DOING_KINDS),
  runners: strings,
  since: nullable,
  until: optional,
  agent: optional,
  question: optional,
  stalled: flag.optional(),
  phase: z.enum(view.DOING_PHASES).optional(),
});
const item = z.object({
  id: text,
  title: text,
  state: z.enum(view.ITEM_STATES),
  project,
  blockers: strings,
  queue: queue.optional(),
  held: z
    .object({ reason: z.enum(view.HELD_REASONS), blockers: strings, files: strings.optional() })
    .optional(),
  doing: doing.optional(),
  activeMs: number.optional(),
  stateTimes: z
    .object({ since: text, until: text, current: nullable, states: z.array(time) })
    .optional(),
  currentPhase,
  version: number.optional(),
  repository: optional,
  workState: z.enum(["paused", "failed"]).optional(),
});
const issue = item.extend({
  agent: optional,
  owner: nullable.optional(),
  ownerId: optional,
  archivedAt: optional,
  archivable: flag.optional(),
  origin: z.object({ via: z.enum(view.ORIGIN_VIAS), proposedBy: text, client: text }).optional(),
  source: z.object({ label: text, url: nullable }).optional(),
  finishedAt: optional,
  pullNumber: number.optional(),
});
const event = z.object({
  at: text,
  kind: z.enum(view.ITEM_EVENT_KINDS),
  from: text,
  to: text,
  event: text,
  reason: nullable,
  actor: nullable,
  runIds: z.array(number).optional(),
});
const review = z.object({ round: number, state: z.enum(view.VISUAL_REVIEW_STATES) });
const overviewItem = item.extend({
  message: z.object({ id: number, at: text, preview: text.max(480) }).optional(),
  workItemId: optional,
  pr: pull,
  mergePhase,
  mergeDetail: optional,
  ciWait,
  mergeQueue: z
    .object({
      repository: text,
      position: number,
      total: number,
      ahead: nullable,
      rechecking: flag.optional(),
    })
    .optional(),
  timeline: z.array(event).optional(),
  visualReviews: z.array(review).optional(),
  run: z
    .object({
      state: z.enum(view.RUN_STATES),
      usagePause: z.object({ agent: text, resumeAt: text }).optional(),
    })
    .nullable(),
  verdict: z
    .object({
      decision: z.enum(view.VERDICT_DECISIONS),
      attempt: number.optional(),
      maxAttempts: number.optional(),
      failingCheck: nullable.optional(),
    })
    .nullable(),
});
const ask = z.object({
  kind: z.enum(view.LINK_ASK_KINDS),
  title: text,
  detail: text,
  review: z.object({ failedRounds: number, openFindings: number }).optional(),
});
const overview = z.object({
  ...resource,
  issues: z.array(overviewItem),
  questions: z.array(
    z.object({
      id: text,
      itemId: text,
      title: text,
      askedAt: text.optional(),
      undeliveredTo: text.optional(),
      linkAsk: ask.nullable(),
    }),
  ),
  mergedTimes: z
    .object({ since: text, merged: number, medianMs: number, p90Ms: number, states: z.array(time) })
    .nullable(),
  trackerAlerts: z.array(
    z.object({ id: text, label: text, text, fix: nullable, lastOkAt: nullable }),
  ),
  pushOutages: z.array(outage),
  mergeQueueCount: number,
});
const settings = z.object({
  order: z.enum(view.MERGE_ORDERS),
  mainMoved: z.enum(view.MAIN_MOVED_CHOICES),
  rule: nullable,
});
const entry = z.object({
  ciWait,
  waiting: z.object({ kind: z.literal("pr_ci"), runUrl: nullable, since: text }).optional(),
  position: number.nullable(),
  itemId: text,
  repository: nullable,
  enqueuedAt: text,
  acceptedAt: text,
  waitingFor: z.enum(view.MERGE_WAIT_REASONS),
  detail: nullable,
  settings,
  steps: z.array(z.object({ name: text, state: z.enum(view.STEP_STATES), detail: nullable })),
  after: z.object({ itemId: text, files: strings }).optional(),
});
const outcome = z.object({
  itemId: text,
  repository: nullable,
  outcome: z.enum(["merged", "back_with_agent"]),
  reason: z.enum(["ci_failed", "conflict"]).nullable(),
  at: text,
  settings,
});
const queued = z.object({
  id: text,
  title: text,
  owner: nullable,
  ownerId: nullable.optional(),
  project,
  pr: pull,
  branch: nullable.optional(),
  mergePhase,
  currentPhase,
});
const mergeQueue = z.object({
  ...resource,
  project: workspace,
  entries: z.array(entry),
  history: z.array(outcome),
  issues: z.array(queued),
  pushOutages: z.array(outage),
});
const tracker = z.object({ source: text, label: text, hint: text, example: text });
const errors = { 404: errorBody, 500: errorBody };
const actionSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("run") }),
  z.strictObject({ action: z.literal("file"), id: z.string().uuid() }),
  z.strictObject({ action: z.literal("add"), id: z.string().uuid() }),
  z.strictObject({
    action: z.literal("dismiss"),
    id: z.string().uuid(),
    reason: z.string().trim().min(1).max(500),
  }),
]);

const links = z.array(z.object({ label: text, href: text }));
const bypass = z.object({
  policyDigest: text,
  passed: strings,
  checks: z.array(
    z.object({ id: text, kind: text, state: text, attempt: number.nullable(), finding: text }),
  ),
});
const rounds = z.object({
  rounds: z.array(
    z.object({ head: text, findings: number, lines: number.optional(), files: number.optional() }),
  ),
  open: z.array(z.object({ severity: text, location: text, bugClass: text, sentence: optional })),
  bugClass: nullable,
  limit: number.nullable(),
  split: flag.optional(),
  recommendSplit: optional,
});
const riskAsk = z.object({
  paths: strings,
  since: optional,
  summary: text,
  findings: z.array(z.object({ id: text, finding: text })),
});
const spend = z.object({
  spentUsd: number,
  budgetUsd: number,
  stepUsd: number,
  runs: number,
  diff: z.object({ lines: number, files: number }).optional(),
  split: flag,
  turns: z.object({ count: number, limit: number, step: number }).optional(),
  underBudget: flag.optional(),
});
const linkAsk = z.object({
  kind: z.enum(view.LINK_ASK_KINDS),
  head: text,
  title: text,
  detail: text,
  link: text,
  bypass: bypass.optional(),
  rounds: rounds.optional(),
  risk: riskAsk.optional(),
  spend: spend.optional(),
  decisions: z.array(z.enum(view.LINK_ASK_DECISION_NAMES)).optional(),
});
const question = z.object({
  undeliveredTo: text.optional(),
  id: text,
  itemId: text,
  runId: nullable,
  title: text,
  body: text,
  context: text,
  kind: z.enum(view.QUESTION_KINDS),
  urgency: z.enum(view.URGENCIES),
  options: strings,
  recommendedOption: number.nullable(),
  askedAt: text,
  claimedBy: nullable,
  links,
  answerable: flag,
  linkAsk: linkAsk.optional(),
});
const card = question.extend({ issue: z.object({ id: text, title: text, agent: text }) });
const evidence = z.object({
  id: text,
  itemId: text,
  runId: text,
  checkId: text,
  attempt: number,
  kind: z.enum(view.EVIDENCE_KINDS),
  mediaType: text,
  displayName: text,
  sizeBytes: number,
  headCommit: text,
  publishedAt: text,
  publisher: text,
  verdict: z.enum(view.VERDICT_DECISIONS).optional(),
  upload: z
    .object({
      id: text,
      state: z.enum(view.EVIDENCE_UPLOAD_STATES),
      url: nullable,
      error: nullable,
    })
    .optional(),
});
const evidenceHead = { ...resource, project: workspace };
const checkLog = z.object({
  generatedAt: text,
  findings: optional,
  detail: optional,
  stdout: text,
  stderr: text,
  truncated: flag,
  fullPath: nullable,
});

const visualReview = review.extend({
  questionId: text,
  checkId: text,
  evidenceIds: strings,
  commit: nullable,
  askedAt: text,
  answeredBy: nullable,
  answeredAt: nullable,
  feedback: nullable,
  marks: z.array(z.object({ id: text, evidenceId: text })).optional(),
  carried: z
    .array(
      z.object({
        evidenceId: text,
        fromEvidenceId: text,
        approvalId: text,
        approvedBy: text,
        approvedAt: text,
        match: z.enum(["identical", "similar"]),
      }),
    )
    .optional(),
  approval: z
    .object({
      question: text,
      draw: flag,
      items: z.array(
        z.discriminatedUnion("kind", [
          z.object({ kind: z.enum(["image", "video"]), title: text, evidenceId: text }),
          z.object({
            kind: z.literal("compare"),
            title: text,
            before: text,
            after: text,
            difference: optional,
          }),
          z.object({ kind: z.literal("text"), title: text, text }),
          z.object({ kind: z.literal("preview"), title: text, url: optional }),
        ]),
      ),
    })
    .optional(),
});
const approvalRow = z.object({
  questionId: text,
  checkId: text,
  question: text,
  items: number,
  round: number,
  askedAt: text,
  itemId: text,
  title: text,
  owner: nullable,
  mayAnswer: flag,
});
const relations = z.object({
  version: number,
  dependsOn: strings,
  parentKey: nullable,
  parentManaged: flag,
  readiness: z.enum(["ready", "blocked", "finished", "cancelled"]),
  blocking: strings,
  canEdit: flag,
  reason: nullable,
});
const detailItem = issue
  .omit({ repository: true, workState: true, pullNumber: true, finishedAt: true })
  .extend({
    mergePhase,
    agent: text,
    assignee: text,
    owner: nullable,
    attempts: number,
    branch: nullable,
    runId: nullable,
    pr: pull,
    links,
    workItemId: optional,
    noControls: flag.optional(),
    mergeQueue: overviewItem.shape.mergeQueue,
    githubQueue: z.object({ position: number.nullable(), state: text, line: text }).optional(),
    visualReviews: visualReview.array().optional(),
    riskCarryOver: z
      .object({ head: text, approvedHead: text, changed: strings, reason: text })
      .optional(),
    session: z.object({ id: text, url: nullable, shared: strings }).optional(),
    endedAt: optional,
    timeline: overviewItem.shape.timeline,
    stageTimes: z
      .record(z.enum(view.TIME_STAGES), z.object({ ms: number, limitMs: number }))
      .optional(),
    hostDiskFull: optional,
    usageWait: z.object({ agent: text, until: nullable, checkedAt: nullable }).optional(),
    start: z
      .discriminatedUnion("state", [
        z.object({ state: z.literal("requested"), requestedAt: text }),
        z.object({ state: z.literal("started"), owner: text, startedAt: text }),
      ])
      .optional(),
    relations: relations.optional(),
  });
const runRoute = z.union([
  z.object({ none: text }),
  z.object({
    name: text,
    preset: text,
    reasons: strings,
    checks: optional,
    restarted: z.object({ on: text, reason: text }).optional(),
  }),
]);
const run = overviewItem.shape.run.unwrap().extend({
  runner: nullable.optional(),
  id: text,
  attempts: strings.optional(),
  itemId: text,
  agent: text,
  reviewer: text,
  startedAt: text,
  attempt: number,
  summary: text,
  activity: z.array(z.object({ at: text, kind: z.enum(view.ACTIVITY_KINDS), text })),
  links,
  route: runRoute.optional(),
});
const checkWait = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("slot") }),
  z.object({ kind: z.literal("usage_limit"), agent: text, resetsAt: nullable }),
  z.object({ kind: z.literal("sign_in"), agent: text }),
  z.object({
    kind: z.literal("ci"),
    check: z.literal("test"),
    head: text,
    runUrl: nullable,
    since: text,
  }),
]);
const failedTest = z.object({
  file: optional,
  name: optional,
  message: text,
  kind: z.enum(["failed", "error", "skipped-crash"]),
});
const testSelection = z.object({
  mode: z.enum(["full", "selected"]),
  reasons: strings,
  selected: number,
  total: number.optional(),
  base: text,
  head: optional,
  selectedBy: z.enum(["graph", "direct"]).optional(),
});
const approval = z.object({
  state: z.enum(view.RULE_APPROVAL_STATES),
  questionId: nullable,
  head: text,
  by: nullable,
  reason: nullable,
  at: nullable,
});
const checkState = z.enum(view.CHECK_STATES);
const closeoutCheck = z.object({
  runner: text.nullish(),
  lastActivityAt: text.nullish(),
  waiting: checkWait.nullish(),
  lastAction: text.nullish(),
  id: text,
  kind: z.enum(view.CHECK_KINDS),
  state: checkState,
  command: text,
  detail: nullable,
  attempt: number.nullish(),
  timeoutSeconds: number.nullish(),
  elapsedMs: number.nullish(),
  exitCode: number.nullish(),
  timedOut: flag.optional(),
  timeoutReason: text.nullish(),
  stdout: text.nullish(),
  stderr: text.nullish(),
  truncated: flag.optional(),
  findings: text.nullish(),
  logPath: text.nullish(),
  evidencePath: text.nullish(),
  active: flag.optional(),
  tokens: number.nullish(),
  probeSha256: text.nullish(),
  approval: approval.optional(),
  failedTests: z.object({ total: number, shown: failedTest.array() }).nullish(),
  testSelection: testSelection.nullish(),
  selectedFileCount: number.nullish(),
  liveTail: text.nullish(),
  liveAt: number.nullish(),
});
const priority = z.enum(view.REVIEW_SEVERITIES);
const reviewFinding = z.object({
  severity: priority,
  location: text,
  explanation: text,
  evidence: text,
  preExisting: flag,
  blocking: flag,
  since: z.enum(view.REVIEW_FINDING_SINCE).nullable(),
  filed: z.object({ identifier: text, url: nullable }).optional(),
});
const round = z.object({
  attempt: number,
  baseSha: text,
  headSha: text,
  failOn: priority.nullable(),
  findings: reviewFinding.array(),
  fixed: reviewFinding.array(),
});
const closeout = {
  decision: z.enum(view.VERDICT_DECISIONS),
  baseSha: nullable,
  headSha: nullable,
  checks: closeoutCheck.array(),
  skippedRules: strings.optional(),
};
const attempt = z.object({
  ...closeout,
  number,
  round: number.optional(),
  startedAt: text,
  policyDigest: nullable,
});
const point = z.object({
  id: text,
  text,
  verdict: z.enum(["met", "missing", "settled", "unclear", "not_checked"]),
  reason: text,
  proof: optional,
  choice: z
    .object({ decision: z.enum(["counts_as_met", "not_needed"]), by: text, at: text })
    .optional(),
});
const issueMatch = z.object({
  itemId: text,
  review: text,
  points: point.array(),
  notAskedFor: z.array(z.object({ location: text, what: text })),
});
const verdict = z.object({
  issueMatch: issueMatch.optional(),
  ...closeout,
  itemId: text,
  runId: optional,
  attempt: number,
  maxAttempts: number,
  summary: text,
  failingCheck: nullable,
  sealed: flag,
  links,
  policyDigest: text.nullish(),
  policyPath: text.nullish(),
  attempts: attempt.array().optional(),
  reviews: z.array(z.object({ id: text, rounds: round.array() })).optional(),
});
const risk = z.object({
  automaticApproval: optional,
  tier: z.enum(view.RISK_TIERS).nullable(),
  head: nullable,
  base: nullable,
  classifiedAt: nullable,
  paths: z.array(z.object({ path: text, lists: z.array(z.enum(view.RISK_LISTS)) })),
  securityReview: z.object({ state: checkState, detail: nullable, head: nullable }).nullable(),
});
const ciRound = z.object({
  itemId: text,
  runId: nullable,
  round: number,
  head: text,
  next: z.enum(view.CI_ROUND_NEXT),
  fix: number.nullable(),
  fixLimit: number,
  recordedAt: text,
  checks: check.omit({ required: true }).array(),
});
const failedJob = z.object({
  name: text,
  tests: z.array(z.object({ name: text, location: nullable })),
});
const ciRun = z.object({
  head: text,
  kind: z.enum(["candidate", "pull_request"]),
  runId: number,
  attempt: number,
  status: text,
  conclusion: nullable,
  updatedAt: text,
  completedAt: nullable,
  url: text,
  failedJobs: failedJob.array(),
});
const issueVm = z.object({
  provider: text,
  providerLabel: optional,
  state: z.enum(view.ISSUE_VM_STATES),
  phase: z.enum(view.ISSUE_VM_PHASES).optional(),
  since: optional,
  detail: text.nullish(),
});
const vmAttempt = z.object({
  attempt: number,
  provider: text,
  providerLabel: optional,
  state: z.enum(view.ISSUE_VM_ATTEMPT_STATES),
  runner: nullable,
  host: nullable,
  name: text.nullish(),
  requestedAt: text,
  createdAt: nullable,
  packagesAt: nullable,
  runnerInstallAt: nullable,
  runnerOnlineAt: nullable,
  endedAt: nullable,
  failure: nullable,
});
const agentCheck = z.object({
  id: text,
  state: z.enum(["running", "passed", "failed"]),
  startedAt: text,
  finishedAt: nullable,
  attempt: number,
  detail: nullable,
});
const filedFrom = z.object({ identifier: text, title: optional, path: optional });
const followUp = filedFrom.extend({
  url: text.nullish(),
  started: flag.optional(),
  proposed: z.object({ itemId: text, version: number }).optional(),
  dismissed: flag.optional(),
  state: item.shape.state.optional(),
  pull: pull
    .unwrap()
    .pick({ number: true, url: true, state: true, ci: true, size: true })
    .required({ state: true })
    .optional(),
});
const delivery = z.object({
  itemId: text,
  kind: z.enum(view.DEAD_DELIVERY_KINDS),
  target: text,
  name: text,
  attempts: number,
  lastError: nullable,
  at: text,
  retryable: flag.optional(),
});
const feedback = z.object({
  kind: z.enum(view.UNTRUSTED_FEEDBACK_KINDS),
  authorLogin: nullable,
  linked: flag,
  permission: nullable,
  url: nullable,
  body: text,
  createdAt: text,
});
const activity = z.object({
  kind: z.enum(view.SESSION_ACTIVITY_KINDS),
  body: text,
  at: text,
  personMessage: flag.optional(),
});
const prompt = z.object({
  undeliveredTo: text.optional(),
  id: text,
  body: text,
  status: z.enum(view.SESSION_QUESTION_STATUSES),
  answer: nullable,
  answeredByName: nullable,
  askedAt: text,
  answeredAt: nullable,
});
const session = z.object({
  pawsOnly: flag,
  tracker: optional,
  mirrorQuestions: flag,
  messageItemId: text.nullish(),
  startFresh: flag.optional(),
  activities: activity.array(),
  questions: prompt.array(),
});
const draft = z.object({
  title: text,
  problem: optional,
  evidence: optional,
  change: strings.optional(),
  hardCases: optional,
  leaveAlone: optional,
  sizeBudget: number.optional(),
  other: optional,
  acceptance: strings,
  waitsFor: number.array(),
});
const child = z.object({
  position: number,
  identifier: text,
  url: nullable,
  merged: flag,
  mergedAt: optional,
  path: optional,
  state: item.shape.state.optional(),
  questions: question.array().optional(),
});
const split = z.object({
  id: text,
  status: z.enum(view.SPLIT_STATUSES),
  questionId: nullable,
  stale: flag,
  revision: number,
  proposedAt: text,
  filedAt: nullable,
  closedAt: nullable,
  drafts: draft.array(),
  children: child.array(),
});
const amounts = z.array(z.object({ currency: text, micros: number, estimatedMicros: number }));
const rates = z.array(z.object({ currency: text, hourlyMicros: number }));
const charge = { amounts, status: z.enum(view.AMOUNT_STATUSES) };
const totals = z.object({
  elapsed: z.object({ since: text, until: text, ms: number, open: flag }).nullable(),
  agent: z.object({ ...charge, turns: number, records: number, unreported: number }),
  vm: z.object({
    ...charge,
    runtimeMs: number,
    vms: number,
    unpricedMs: number,
    rates: rates.optional(),
  }),
  runner: z.object({ ...charge, ms: number }),
  combined: z.object({ amounts, complete: flag }),
});
const interval = z.object({
  state: text,
  startedAt: text,
  endedAt: nullable,
  ms: number,
  entry: number,
  event: nullable,
  kind: z.enum(["transition", "restart", "ask"]).nullable(),
  reason: nullable,
  vmMs: number,
});
const stateCost = z.object({
  state: text,
  ms: number,
  entries: number,
  vmMs: number,
  turns: number,
  agent: amounts,
  agentUnreported: number,
  vm: amounts,
});
const cost = z.object({
  workItemId: text,
  role: z.enum(view.TIME_COST_ROLES),
  key: text,
  title: text,
  state: text,
  totals,
  intervals: interval.array(),
  intervalsOmitted: number,
  states: stateCost.array(),
});
const timeCost = z.object({
  asOf: text,
  ledgerThrough: nullable,
  issue: totals,
  group: totals.optional(),
  items: cost.array(),
});
const detail = z.object({
  sessionSearch: z.object({ itemId: text, hidden: flag }).optional(),
  ...resource,
  project: workspace,
  issue: detailItem,
  costItemId: optional,
  preview: z.object({ itemId: text, runId: text, url: text, head: optional }).optional(),
  issueVm: issueVm.optional(),
  issueVmAttempts: vmAttempt.array().optional(),
  earlierSessions: detailItem.array(),
  blocks: strings,
  risk: risk.nullable(),
  runs: run.array(),
  questions: question.array(),
  verdicts: verdict.array(),
  agentChecks: agentCheck.array().optional(),
  evidence: evidence.array(),
  ciRounds: ciRound.array(),
  ciRuns: ciRun.array().optional(),
  mergeQueue: entry.array(),
  mergeHistory: outcome.array(),
  dead: delivery.array(),
  followUps: followUp.array(),
  filedFrom: filedFrom.optional(),
  untrustedFeedback: feedback.array().optional(),
  timeCost: timeCost.optional(),
  workspaceLimits: z.object({ turns: number, spendUsd: number }).optional(),
  session: session.optional(),
  split: split.optional(),
  splitParent: z
    .object({ identifier: text, path: optional, position: number, split: split.optional() })
    .optional(),
  request: z.object({ description: nullable, acceptanceCriteria: nullable }).optional(),
});

const severity = z.enum(FINDING_SEVERITIES);
const finding = z.object({
  id: number,
  repository: text,
  path: text,
  lines: text,
  severity,
  review: text,
  text,
  bugClass: text,
  why: z.enum(["pre-existing", "below failOn", "meets failOn"]),
  firstSeenAt: text,
  lastSeenAt: text,
  itemCount: number,
  items: z.array(z.object({ id: text, title: text })),
  status: z.enum(FINDING_STATUSES),
  statusBy: nullable,
  statusAt: nullable,
  statusReason: nullable,
  filedIssue: nullable,
});
const findings = z.array(finding);
const group = z.object({
  id: text,
  workspaceId: text,
  repository: text,
  teamId: text,
  title: text,
  summary: text,
  scope: text,
  suggestedIssue: nullable,
  memberIds: z.array(number),
  createdAt: number,
  runId: text,
  status: z.enum(["open", "filed", "added", "dismissed"]),
  statusReason: nullable,
  filedIssue: nullable,
  action: z.enum(["file", "add", "dismiss"]).nullable(),
  findings,
});
const lastRun = z.object({
  id: text,
  startedAt: number,
  finishedAt: number.nullable(),
  status: z.enum(["running", "completed", "failed"]),
  tokens: number.nullable(),
  groupCount: number,
  error: nullable,
  skipReason: nullable.optional(),
});
const missingId = "Send the finding's id.";
const id = z.int({ error: missingId });
const empty = "Say why the finding is dismissed.";
const reason = z
  .string({ error: empty })
  .trim()
  .min(1, empty)
  .max(DISMISS_REASON_LIMIT, `Keep the reason under ${DISMISS_REASON_LIMIT} characters.`);
const change = z.discriminatedUnion(
  "action",
  [
    z.object({ id, action: z.literal("reopen") }),
    z.object({ id, action: z.literal("dismiss"), reason }),
  ],
  {
    error: ({ input }) => {
      if (typeof input !== "object" || input === null) return "Send a finding and an action.";
      if (!("id" in input) || !Number.isSafeInteger(input.id)) return missingId;
      return "The action is dismiss or reopen.";
    },
  },
);
const refusal = { 400: errorBody, 401: errorBody, 403: errorBody, 404: errorBody, 409: errorBody };
export const dashboardContracts = {
  findings: route({
    method: "GET",
    path: FINDINGS_API_PATH,
    summary: "List visible findings",
    responses: {
      200: z.object({
        findings,
        total: number,
        counts: z.record(severity, number),
        repositories: strings,
        reviews: strings,
      }),
    },
  }),
  changeFinding: route({
    method: "POST",
    path: FINDINGS_API_PATH,
    summary: "Dismiss or reopen a finding",
    request: change,
    responses: { 200: z.object({ finding }), ...refusal },
  }),
  groups: route({
    method: "GET",
    path: FINDING_GROUPS_API_PATH,
    summary: "List visible finding groups",
    responses: {
      200: z.object({
        groups: z.array(group),
        lastRun: lastRun.nullable(),
        canRun: flag,
        canChange: flag,
        enabled: flag,
      }),
    },
  }),
  changeGroup: route({
    method: "POST",
    path: FINDING_GROUPS_API_PATH,
    summary: "Run grouping or act on findings",
    request: actionSchema,
    responses: {
      200: z.object({ ok: z.literal(true), identifier: nullable }),
      202: z.object({ queued: z.literal(true) }),
      ...refusal,
      500: errorBody,
      503: errorBody,
    },
  }),

  questions: route({
    method: "GET",
    path: view.QUESTIONS_API_PATH,
    summary: "List visible questions",
    responses: { 200: z.object({ ...resource, questions: card.array() }), ...errors },
  }),
  question: route({
    method: "GET",
    path: "/api/questions/:id",
    summary: "Read a question",
    responses: { 200: z.object({ ...resource, question: card }), ...errors },
  }),
  approvals: route({
    method: "GET",
    path: view.APPROVALS_API_PATH,
    summary: "List the visible requests that wait for a person's approval",
    responses: { 200: z.object({ ...evidenceHead, approvals: approvalRow.array() }), ...errors },
  }),
  approval: route({
    method: "GET",
    path: "/api/approvals/:id",
    summary: "Read an approval request with its files and earlier rounds",
    responses: {
      200: z.object({
        ...evidenceHead,
        approval: approvalRow.extend({
          open: flag,
          reviews: visualReview.array(),
          evidence: evidence.array(),
        }),
      }),
      ...errors,
    },
  }),
  evidence: route({
    method: "GET",
    path: view.EVIDENCE_RESOURCE_PATH,
    summary: "List visible evidence",
    responses: { 200: z.object({ ...evidenceHead, evidence: evidence.array() }), ...errors },
  }),
  evidenceMetadata: route({
    method: "GET",
    path: "/api/evidence/:id/metadata",
    summary: "Read evidence metadata and related files",
    responses: {
      200: z.object({ ...evidenceHead, evidence, related: evidence.array() }),
      ...errors,
    },
  }),
  checkLog: route({
    method: "GET",
    path: "/api/issues/:id/attempts/:attempt/checks/:check/log",
    summary: "Read the output of a check",
    responses: { 200: checkLog, ...errors },
  }),
  overview: route({
    method: "GET",
    path: view.OVERVIEW_API_PATH,
    summary: "Read the dashboard overview",
    responses: { 200: overview, ...errors },
  }),
  issues: route({
    method: "GET",
    path: view.ISSUES_API_PATH,
    summary: "List issues",
    responses: {
      200: z.object({ ...resource, project: workspace, issues: z.array(issue) }),
      ...errors,
    },
  }),
  issue: route({
    method: "GET",
    path: "/api/issues/:id",
    summary: "Read an issue and its execution history",
    responses: { 200: detail, ...errors },
  }),
  mergeQueue: route({
    method: "GET",
    path: view.MERGE_QUEUE_API_PATH,
    summary: "Read the merge queue",
    responses: { 200: mergeQueue, ...errors },
  }),
  trackers: route({
    method: "GET",
    path: ISSUE_STARTS_API_PATH,
    summary: "List trackers for starting work",
    responses: { 200: z.object({ trackers: z.array(tracker) }), 403: errorBody },
  }),
  start: route({
    method: "POST",
    path: ISSUE_STARTS_API_PATH,
    summary: "Start work from a tracker issue",
    request: z.strictObject({ source: text, target: text.regex(/\S/) }),
    responses: {
      200: z.object({ existing: text }),
      201: z.object({ id: text, url: nullable, label: text }),
      400: errorBody,
      403: errorBody,
      409: errorBody,
      502: errorBody,
      503: errorBody,
    },
  }),
};
export const HTTP_CONTRACTS: readonly RouteContract[] = Object.values(dashboardContracts);
