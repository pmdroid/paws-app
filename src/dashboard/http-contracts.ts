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
  questions: z.array(z.object({ id: text, itemId: text, title: text, linkAsk: ask.nullable() })),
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
export const dashboardContracts = {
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
