import { WORK_ITEM_STATES } from "../../core";
import { STARTUP_PHASES } from "../../metrics";
import { z } from "zod";
import { parseTimeLimitSettings, parseItemLimitSettings } from "../../config";
import { errorBody, route, type RouteContract } from "../../http-contract";
import { RequiredAccountsChange } from "../../db";

import { networkSchema } from "../../network";

const text = z.string(),
  n = z.number(),
  count = n.nullable(),
  flag = z.boolean(),
  names = text.array(),
  nullable = text.nullable();
const read = { 403: errorBody, 405: errorBody },
  load = { ...read, 503: errorBody },
  write = { ...load, 400: errorBody };
const settingSource = z.union([
  z.object({ source: z.literal("environment"), variable: text }),
  z.object({ source: z.enum(["settings", "unset"]) }),
]);
const storage = z.object({
  kind: z.enum(["local", "s3"]),
  source: z.enum(["settings", "environment", "default"]),
  bucket: nullable,
  endpoint: nullable,
  region: nullable,
  accessKeyId: nullable,
  hasSecretAccessKey: flag,
  hasSessionToken: flag,
  sources: z.record(text, settingSource),
  closeoutLogRetentionDays: n.optional(),
  restartRequired: flag.optional(),
});
const storageInput = z.looseObject({
  kind: z.unknown().optional(),
  bucket: z.unknown().optional(),
  endpoint: z.unknown().optional(),
  region: z.unknown().optional(),
  accessKeyId: z.unknown().optional(),
  secretAccessKey: z.unknown().optional(),
  sessionToken: z.unknown().optional(),
  closeoutLogRetentionDays: z.unknown().optional(),
});
const files = z
  .object({
    mount: text,
    type: text,
    totalBytes: n,
    freeBytes: n,
    inodesTotal: n.optional(),
    inodesFree: n.optional(),
    memory: z.literal(true).optional(),
  })
  .nullable();
const filesystems = z.object({ home: files, tmp: files });
const snapshot = z.object({
  id: text,
  machine: text,
  takenAt: n,
  partial: flag,
  filesystems,
  categories: z.record(text, z.object({ bytes: n, files: n })),
});
const runner = z.object({
  machine: text,
  name: text,
  state: z.enum(["fresh", "stale", "missing"]),
  online: flag,
  reporting: flag,
  ageMs: count,
  snapshot: snapshot.nullable(),
});
const usage = z.object({
  scanning: flag,
  live: filesystems.extend({ checkedAt: n }),
  snapshots: snapshot.array(),
  runners: runner.array(),
});
const minutes = z.object({ implementationMinutes: n });
const time = z.object({ configured: flag, default: minutes, unset: minutes });
const limits = z.object({ turns: n, spendUsd: n });
const items = z.object({ saved: limits.partial(), effective: limits });
const states = z.record(text, z.enum(["missing", "wrong_type", "expired", "ready"]));
const accounts = RequiredAccountsChange.extend({
  suggested: names,
  members: z.array(z.object({ id: text, name: nullable, states })),
});
const fact = z.object({ name: text, text, level: z.enum(["ok", "warn", "error"]) });
const providerCheck = z
  .object({
    state: z.enum(["working", "limited", "rejected", "unreachable"]),
    message: text,
    facts: fact.array(),
    checkedAt: n,
    lastWorkingAt: count,
  })
  .nullable();
const network = z.object({
  active: text,
  choices: names,
  next: z.object({ network: text, reason: text }),
  automatic: text,
  settings: networkSchema,
  check: z.object({ ok: flag, detail: text }),
  setup: providerCheck,
  reach: z.object({ vm: text, at: n, ok: flag }).nullable(),
  preview: z.object({ url: text, at: n }).nullable(),
});
const plugin = z.object({
  id: text,
  label: text,
  installed: flag.optional(),
  canPlace: flag,
  note: text.optional(),
  managed: z.literal(true).optional(),
  status: z.object({ set: flag, off: flag, check: providerCheck }),
});
const providers = z.object({ plugins: plugin.array(), network: network.optional() });

const point = z.object({
  at: n,
  count: n,
  sum: n,
  max: n,
  gauge: count,
  p50: count,
  p95: count,
  p99: count,
  atMostMs: z.record(text, n).nullable(),
});
const interval = z.object({ from: n, to: n });
const metrics = interval.extend({
  step: z.enum(["minute", "hour"]),
  series: z.array(z.object({ name: text, labels: z.record(text, text), points: point.array() })),
  slowestDatabaseCalls: z.array(z.object({ site: text, calls: n, totalMs: n, p95Ms: count })),
});
const stages = z.enum(["queued", "running", "verifying", "awaitingInput", "mergeQueue"]);
const waits = z.enum(["review", "githubQueue", "unclassified"]);
const total = z.object({
  stagesMs: z.record(stages, n),
  waitingForPersonMs: n,
  mergeWaitMs: z.record(waits, n),
  turns: n,
  closeoutRounds: n,
});
const item = total.extend({
  itemId: text,
  identifier: nullable,
  title: nullable,
  state: z.enum(WORK_ITEM_STATES),
  repository: nullable,
  waitingForPerson: z.array(z.object({ questionId: text, reason: nullable, ms: n })),
});
const checkTime = z.object({ checkId: text, medianMs: n });
const checks = checkTime.extend({ runs: n, failures: n, timeouts: n, p95Ms: n, waitedP95Ms: n });
const repository = z.object({
  repository: text,
  issues: n,
  merged: n,
  medianTotalMs: count,
  medianStagesMs: z.record(stages, count),
  medianMergeWaitMs: z.record(waits, count),
  medianWaitingForPersonMs: count,
  avgCloseoutRounds: count,
  avgTurns: count,
  checkRuns: n,
  checkFailures: n,
  checkTimeouts: n,
  slowestCheck: checkTime.nullable(),
});
const quantiles = z.object({ count: n, p50Ms: count, p95Ms: count });
const latency = quantiles.extend({
  overheadP50Ms: count,
  checkP50Ms: count,
  open: z.array(z.object({ itemId: text, eventId: n, turnEndedAt: n, ageMs: n, executing: flag })),
});
const timing = quantiles.extend({ missing: n });
const startupRoute = z.object({
  route: text,
  starts: n,
  started: n,
  totalMs: timing,
  acknowledgementMs: timing,
  phasesMs: z.record(z.enum(STARTUP_PHASES), timing),
  cancelled: n,
  timedOut: n,
  failed: n,
  waiting: n,
  failedInstalls: n,
  vmRetries: n,
  dispatchRetries: n,
});
const report = interval.extend({
  items: item.array(),
  total,
  checks: checks.array(),
  repositories: repository.array(),
  closeoutLatency: latency.optional(),
  startup: z.object({ routes: startupRoute.array() }).optional(),
});
export const metricContracts = {
  metrics: route({
    method: "GET",
    path: "/api/metrics",
    summary: "Read metric series and slow database calls",
    responses: { 200: metrics, ...load, 400: errorBody },
  }),
  stages: route({
    method: "GET",
    path: "/api/metrics/stages",
    summary: "Read work item timings, checks and startup performance",
    responses: { 200: report, ...load, 400: errorBody },
  }),
};
const readyChoice = z.object({
  mode: z.enum(["green_and_quiet", "checks_passed", "never"]),
  minutes: z.number().int().min(1).max(120),
});
const readyView = z.object({ defaults: readyChoice, personal: readyChoice.nullable() });
export const resourceContracts = {
  pullReady: route({
    method: "GET",
    path: "/api/settings/pull-request-ready",
    summary: "Read draft preferences",
    responses: { 200: readyView, ...read },
  }),
  savePullReady: route({
    method: "PUT",
    path: "/api/settings/pull-request-ready",
    summary: "Save draft preferences",
    request: z.object({ workspace: z.boolean(), choice: readyChoice.nullable() }).strict(),
    responses: { 200: readyView, 400: errorBody, ...read },
  }),
  storage: route({
    method: "GET",
    path: "/api/settings/storage",
    summary: "Read redacted storage settings",
    responses: { 200: storage, ...load },
  }),
  saveStorage: route({
    method: "PUT",
    path: "/api/settings/storage",
    summary: "Update storage or retention",
    request: storageInput,
    responses: { 200: storage, ...write, 404: errorBody, 409: errorBody },
  }),
  check: route({
    method: "POST",
    path: "/api/settings/storage/check",
    summary: "Check storage access",
    request: storageInput,
    responses: {
      200: z.union([z.object({ ok: z.literal(true) }), errorBody.extend({ ok: z.literal(false) })]),
      ...write,
    },
  }),
  usage: route({
    method: "GET",
    path: "/api/settings/storage-usage",
    summary: "Read storage snapshots",
    responses: { 200: usage, ...load },
  }),
  refresh: route({
    method: "POST",
    path: "/api/settings/storage-usage/refresh",
    summary: "Refresh storage usage",
    request: z.preprocess(
      (value) =>
        value !== null && (typeof value !== "object" || Array.isArray(value)) ? {} : value,
      z.object({ machine: z.unknown().optional() }),
    ),
    responses: {
      202: z.object({ started: z.literal(true) }),
      ...read,
      400: errorBody,
      404: errorBody,
      409: errorBody,
    },
  }),
  time: route({
    method: "GET",
    path: "/api/settings/time-limits",
    summary: "Read time limits",
    responses: { 200: time, ...load },
  }),
  saveTime: route({
    method: "PUT",
    path: "/api/settings/time-limits",
    summary: "Set time limits",
    request: z.preprocess(
      (value) => ({ default: parseTimeLimitSettings(value) }),
      time.pick({ default: true }),
    ),
    responses: { 200: time, ...write },
  }),
  items: route({
    method: "GET",
    path: "/api/settings/item-limits",
    summary: "Read item limits",
    responses: { 200: items, ...load },
  }),
  saveItems: route({
    method: "PUT",
    path: "/api/settings/item-limits",
    summary: "Set item limits",
    request: z.preprocess(parseItemLimitSettings, limits.partial()),
    responses: { 200: items, ...write },
  }),
  accounts: route({
    method: "GET",
    path: "/api/settings/required-accounts",
    summary: "Read account requirements",
    responses: { 200: accounts, ...read },
  }),
  saveAccounts: route({
    method: "PUT",
    path: "/api/settings/required-accounts",
    summary: "Set account requirements",
    request: RequiredAccountsChange,
    responses: { 200: accounts, ...read, 400: errorBody },
  }),
  providers: route({
    method: "GET",
    path: "/api/settings/vm-providers",
    summary: "Read VM provider status",
    responses: { 200: providers, ...load },
  }),
  saveProviders: route({
    method: "PUT",
    path: "/api/settings/vm-providers",
    summary: "Change network or provider",
    request: z.looseObject({
      network: z.unknown().optional(),
      provider: z.unknown().optional(),
      off: z.unknown().optional(),
    }),
    responses: { 200: providers, ...write },
  }),
};
export const HTTP_CONTRACTS: readonly RouteContract[] = [
  ...Object.values(resourceContracts),
  ...Object.values(metricContracts),
];
