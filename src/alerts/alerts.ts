import {
  activeRunnerFilesystemsSteps,
  agentQuotaStopsSteps,
  issueVmSetupFactsSteps,
  listAgentAccountsSteps,
  alertFactsSteps,
  closeoutAlertFactsSteps,
  reviewerFailuresSteps,
  closeoutTestFailuresSteps,
  closeoutTestPassesSteps,
  failureOccurrencesSteps,
  failedWorkspaceKeysSteps,
  firstWorkspaceIdSteps,
  reachedCostBudgetLevelSteps,
  inboxBacklogSteps,
  activeIssueVmProviderHoldsSteps,
  ISSUE_VM_TAILNET_HOLD_STATUS,
  listIssueVmOversizeSteps,
  mergeStallFactsSteps,
  mergedPathsSinceSteps,
  metricMinutesSteps,
  orphanedBlockerFactsSteps,
  redelegationFailuresSteps,
  listStartupPausesSteps,
  stuckOverlapHoldersSteps,
  quotaExhaustionFactsSteps,
  questionAlertFactsSteps,
  policyOutageAlertFactsSteps,
  runningAlertFactsSteps,
  type AlertJobRow,
  type CloseoutTestFailureRow,
  type CloseoutTestPass,
  type Db,
  type MergeStallFacts,
  type FailureOccurrence,
  type MergedPaths,
  type MetricMinuteRow,
  type OrphanedBlockerRow,
  type StartupPause,
  type QuotaExhaustionFacts,
  type FailedWorkspaceKey,
  type Steps,
  runnerAgentName,
  workAccountPolicySteps,
} from "../db";
import { formatBytes, JOB_KIND, normalizeFailure } from "../core";
import { costMonth } from "../costs";
import { filesystemAlmostFull } from "../runner-protocol";
import { deployLagAlerts, type DeployLagCheck } from "./deploy-lag";
import { closeoutLatencyAlerts } from "./closeout-latency";

export const ALERTS_PATH = "/api/alerts";

const MINUTE_MS = 60_000;
const QUESTION_BURST_WINDOW_MS = 15 * MINUTE_MS;
const QUESTION_INFRA_REASONS = ["out_of_memory", "setup_fault", "closeout_stalled"];
export const RUNNER_4XX_THRESHOLD = 30;
export const RUNNER_4XX_WINDOW_MS = 10 * MINUTE_MS;
const GITHUB_INSTALLATION_MISSING_WINDOW_MS = 10 * MINUTE_MS;
export const REPEATED_FAILURE_ATTEMPTS = 5;
export const REPEATED_FAILURE_WINDOW_MS = 24 * 60 * MINUTE_MS;
export const TEST_TIMEOUT_THRESHOLD = 3;
export const TEST_TIMEOUT_WINDOW_MS = 2 * 60 * MINUTE_MS;
export const DEAD_OUTBOX_WINDOW_MS = 60 * MINUTE_MS;
export const IDLE_FREE_SLOTS = 2;
export const IDLE_WINDOW_MS = 30 * MINUTE_MS;
export const INTAKE_BACKLOG_WARNING_MS = 10 * MINUTE_MS;
export const INTAKE_BACKLOG_CRITICAL_MS = 30 * MINUTE_MS;
export const ORPHANED_BLOCKER_MS = 30 * MINUTE_MS;
export const SHARED_FAILURE_ITEMS = 2;
export const SHARED_FAILURE_WINDOW_MS = 24 * 60 * MINUTE_MS;
export const MERGE_STALL_WARNING_MS = 45 * MINUTE_MS;
export const MERGE_STALL_CRITICAL_MS = 2 * 60 * MINUTE_MS;
export const SHARED_CAUSE_WINDOW_MS = 10 * MINUTE_MS;
export const SHARED_CAUSE_QUIET_MS = 30 * MINUTE_MS;
const QUOTA_CRITICAL_MS = 24 * 60 * MINUTE_MS;
export const GITHUB_BUDGET_LOW_FRACTION = 0.1;

export type AlertSeverity = "critical" | "warning" | "info";

export type Alert = {
  id: string;
  severity: AlertSeverity;
  title: string;
  detail: string;
  since: number;
  count?: number;
};

function runnerHttp4xx(
  rows: readonly { minute: number; labels: Record<string, string>; count: number }[],
): Alert[] {
  const routes = new Map<string, { count: number; since: number }>();
  for (const row of rows) {
    const route = row.labels.route ?? "";
    if (!route.startsWith("/v1/") || row.labels.status_class !== "4xx") continue;
    const found = routes.get(route) ?? { count: 0, since: row.minute };
    routes.set(route, { count: found.count + row.count, since: Math.min(found.since, row.minute) });
  }
  return [...routes]
    .filter(([, { count }]) => count >= RUNNER_4XX_THRESHOLD)
    .map(([route, { count, since }]) => ({
      id: `runner_http_4xx:${route}`,
      severity: "critical",
      title: `Runner route ${route} answered ${count} client errors`,
      detail: `${route} answered ${count} 4xx responses in the last ${RUNNER_4XX_WINDOW_MS / MINUTE_MS} minutes.`,
      since,
      count,
    }));
}

function githubInstallationMissing(rows: readonly MetricMinuteRow[], now: number): Alert[] {
  const installations = new Map<string, { count: number; since: number }>();
  for (const { name, labels, minute, count } of rows) {
    const installation = labels.installation;
    if (
      name !== "github.installation_missing" ||
      !installation ||
      minute < now - GITHUB_INSTALLATION_MISSING_WINDOW_MS
    )
      continue;
    const found = installations.get(installation) ?? { count: 0, since: minute };
    installations.set(installation, {
      count: found.count + count,
      since: Math.min(found.since, minute),
    });
  }
  return [...installations].map(([installation, { count, since }]) => ({
    id: `github_installation_missing:${installation}`,
    severity: "critical",
    title: `The GitHub App installation ${installation} no longer exists`,
    detail:
      "Every GitHub call for this workspace fails with 404. Reinstall the GitHub App or reconnect it under Workspace › Integrations › GitHub.",
    since,
    count,
  }));
}

function repeatedFailures(jobs: readonly AlertJobRow[]): Alert[] {
  const byItem = new Map<string, AlertJobRow[]>();
  for (const job of jobs) byItem.set(job.itemId, [...(byItem.get(job.itemId) ?? []), job]);
  const alerts: Alert[] = [];
  for (const [itemId, rows] of byItem) {
    const error = rows[0]?.lastError ?? null;
    if (error === null) continue;
    let attempts = 0;
    let since = Number.POSITIVE_INFINITY;
    for (const row of rows) {
      if (row.status === "done" || row.status === "cancelled" || row.lastError !== error) break;
      attempts += row.status === "running" ? row.attempts - 1 : row.attempts;
      since = Math.min(since, row.at);
    }
    if (attempts < REPEATED_FAILURE_ATTEMPTS) continue;
    const name = rows[0]?.identifier ?? itemId;
    alerts.push({
      id: `repeated_failure:${itemId}`,
      severity: "critical",
      title: `${name} failed ${attempts} times with the same error`,
      detail: error,
      since,
      count: attempts,
    });
  }
  return alerts;
}

function testTimeouts(finishedAt: readonly number[]): Alert[] {
  if (finishedAt.length < TEST_TIMEOUT_THRESHOLD) return [];
  return [
    {
      id: "test_timeouts",
      severity: "warning",
      title: `Closeout's test check timed out ${finishedAt.length} times`,
      detail: `${finishedAt.length} Closeout test steps timed out in the last ${TEST_TIMEOUT_WINDOW_MS / (60 * MINUTE_MS)} hours.`,
      since: Math.min(...finishedAt),
      count: finishedAt.length,
    },
  ];
}

function deadOutbox(
  rows: readonly { id: number; op: string; error: string | null; at: number }[],
): Alert[] {
  const groups = new Map<string, { id: number; op: string; error: string; at: number[] }>();
  for (const row of rows) {
    const error = row.error ?? "No error recorded.";
    const key = JSON.stringify([row.op, error]);
    const found = groups.get(key) ?? { id: row.id, op: row.op, error, at: [] };
    groups.set(key, { ...found, at: [...found.at, row.at] });
  }
  return [...groups.values()].map((group) => ({
    id: `dead_outbox:${group.op}:${group.id}`,
    severity: "warning",
    title: `Outbox ${group.op} delivery went dead`,
    detail: group.error,
    since: Math.min(...group.at),
    count: group.at.length,
  }));
}

function idleCapacity(
  facts: { queuedNow: boolean; lastQueuedAt: number | null; freeSlots: number },
  now: number,
): Alert[] {
  if (facts.freeSlots < IDLE_FREE_SLOTS || facts.queuedNow) return [];
  if (facts.lastQueuedAt !== null && facts.lastQueuedAt > now - IDLE_WINDOW_MS) return [];
  return [
    {
      id: "idle_capacity",
      severity: "info",
      title: `${facts.freeSlots} runner slots are free and nothing is queued`,
      detail: `No item has been queued for ${IDLE_WINDOW_MS / MINUTE_MS} minutes.`,
      since: facts.lastQueuedAt ?? now - IDLE_WINDOW_MS,
      count: facts.freeSlots,
    },
  ];
}

function intakeBacklog(backlog: { depth: number; oldestAt: number }, now: number): Alert[] {
  const age = now - backlog.oldestAt;
  if (backlog.depth === 0 || age <= INTAKE_BACKLOG_WARNING_MS) return [];
  const minutes = Math.floor(age / MINUTE_MS);
  return [
    {
      id: "intake_backlog",
      severity: age >= INTAKE_BACKLOG_CRITICAL_MS ? "critical" : "warning",
      title: `Linear intake is ${minutes} minutes behind`,
      detail: `${backlog.depth} Linear events wait for intake; the oldest arrived ${minutes} minutes ago.`,
      since: backlog.oldestAt,
      count: backlog.depth,
    },
  ];
}

export function orphanedBlockers(rows: readonly OrphanedBlockerRow[], now: number): Alert[] {
  const groups = new Map<string, { row: OrphanedBlockerRow; blocked: string[]; since: number }>();
  for (const row of rows) {
    const since = Math.max(row.heldSince, row.endedAt);
    if (now - since < ORPHANED_BLOCKER_MS) continue;
    const found = groups.get(row.blocker) ?? { row, blocked: [], since };
    if (!found.blocked.includes(row.blocked)) found.blocked.push(row.blocked);
    groups.set(row.blocker, { ...found, since: Math.min(found.since, since) });
  }
  return [...groups.values()].map(({ row, blocked, since }) => {
    const listed = [...blocked].sort().slice(0, 5).join(", ");
    const more = blocked.length - 5;
    return {
      id: `orphaned_blocker:${row.blocker}`,
      severity: "warning",
      title: `${row.blocker} has no live Paws item (${row.state} ${new Date(row.endedAt).toISOString().slice(11, 16)}) and blocks ${listed}${more > 0 ? ` and ${more} more` : ""}`,
      detail: `${blocked.length === 1 ? "1 queued item waits" : `${blocked.length} queued items wait`} on ${row.blocker}, whose latest Paws item is ${row.state}. Delegate ${row.blocker} again or remove the blocking relation.`,
      since,
      count: blocked.length,
    };
  });
}

function duration(ms: number): string {
  const minutes = Math.floor(ms / MINUTE_MS);
  const hours = Math.floor(minutes / 60);
  if (hours === 0) return `${minutes} min`;
  return minutes % 60 === 0 ? `${hours} h` : `${hours} h ${minutes % 60} min`;
}

export function mergeStalled(facts: MergeStallFacts, now: number): Alert[] {
  if (facts.waiting.length === 0) return [];
  const waiting = [...facts.waiting].sort((a, b) => a.since - b.since);
  const since = Math.max(waiting[0]!.since, facts.lastMergeAt ?? Number.NEGATIVE_INFINITY);
  const age = now - since;
  if (age < MERGE_STALL_WARNING_MS) return [];
  const holds = new Map<string, number>();
  for (const { hold } of waiting) if (hold !== null) holds.set(hold, (holds.get(hold) ?? 0) + 1);
  const top = [...holds].reduce<[string, number] | null>(
    (best, entry) => (best === null || entry[1] > best[1] ? entry : best),
    null,
  );
  const main =
    facts.mainFailedChecks === null
      ? "No failed CI on main recorded since the last merge."
      : `Main's latest CI failed${facts.mainFailedChecks.length > 0 ? `: ${facts.mainFailedChecks.join(", ")}` : ""}.`;
  const cause =
    top === null
      ? "No merge hold or error recorded."
      : `Most common hold: ${top[0]} (${top[1]} of ${waiting.length}).`;
  const count = waiting.length;
  return [
    {
      id: "merge_stalled",
      severity: age >= MERGE_STALL_CRITICAL_MS ? "critical" : "warning",
      title: `${count} ${count === 1 ? "item" : "items"} ready to merge, none merged for ${duration(age)}`,
      detail: `${main} ${cause}`,
      since,
      count,
    },
  ];
}

function startupPauses(rows: readonly StartupPause[]): Alert[] {
  return rows.map((row) => ({
    id: `startup_pause:${row.repository}`,
    severity: "critical",
    title: `Paws paused new starts in ${row.repository}`,
    detail: row.line ?? "",
    since: row.since ?? 0,
  }));
}

function utcWhen(at: number): string {
  const [day, date, month, , time] = new Date(at).toUTCString().split(" ");
  return `${day!.slice(0, 3)} ${Number(date)} ${month} ${time!.slice(0, 5)} UTC`;
}

export function githubBudgetLow(rows: readonly MetricMinuteRow[], now: number): Alert[] {
  const budgets = new Map<string, Record<string, number> & { labels: Record<string, string> }>();
  const callers = new Map<string, Map<string, number>>();
  for (const row of rows) {
    const key = JSON.stringify([row.labels.installation ?? "app", row.labels.resource ?? "core"]);
    if (row.name === "github.call") {
      const counts = callers.get(key) ?? new Map<string, number>();
      const caller = row.labels.caller ?? "other";
      callers.set(key, counts.set(caller, (counts.get(caller) ?? 0) + row.count));
    } else if (row.gauge !== null) {
      const budget = { ...budgets.get(key), [row.name]: row.gauge };
      budgets.set(key, Object.assign(budget, { minute: row.minute, labels: row.labels }));
    }
  }
  return [...budgets.values()].flatMap((budget) => {
    const remaining = budget["github.rate_remaining"];
    const limit = budget["github.rate_limit"];
    const reset = budget["github.rate_reset"];
    if (remaining === undefined || !limit || remaining >= limit * GITHUB_BUDGET_LOW_FRACTION)
      return [];
    if (reset !== undefined && reset <= now) return [];
    const installation = budget.labels.installation ?? "app";
    const resource = budget.labels.resource ?? "core";
    const top = [...(callers.get(JSON.stringify([installation, resource])) ?? [])]
      .sort(([a, left], [b, right]) => right - left || a.localeCompare(b))
      .slice(0, 3)
      .map(([caller, count]) => `${caller} (${count})`);
    return [
      {
        id: `github_budget_low:${installation}:${resource}`,
        severity: remaining === 0 ? "critical" : "warning",
        title: `GitHub ${resource} budget for installation ${installation} is at ${remaining} of ${limit}${reset === undefined ? "" : ` until ${utcWhen(reset)}`}`,
        detail: `Top GitHub callers in the last hour: ${top.length > 0 ? top.join(", ") : "none recorded"}.`,
        since: budget.minute ?? now,
        count: remaining,
      },
    ];
  });
}

type AgentRoles = {
  implementer?: { agent: string };
  reviewer: { agent: string };
  reviewerFallback?: unknown;
};

export function agentQuotaExhausted(
  facts: QuotaExhaustionFacts,
  now: number,
  agents?: AgentRoles,
): Alert[] {
  return facts.accounts.map((account) => {
    const waiting = [
      ...new Set([
        ...facts.paused.filter((p) => p.agent === account.agent).map((p) => p.identifier),
        ...facts.queued
          .filter(({ waitingFor: w }) => w?.kind === "quota" && w.agent === account.agent)
          .map((item) => item.identifier),
      ]),
    ].sort();
    const name =
      account.agent === "opencode"
        ? "OpenCode"
        : account.agent.replace(/^./, (c) => c.toUpperCase());
    const until =
      account.resetsAt === null ? ", reset time unknown" : ` until ${utcWhen(account.resetsAt)}`;
    const more = waiting.length - 5;
    const listed =
      waiting.length === 0
        ? ""
        : `: ${waiting.slice(0, 5).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
    const hint =
      agents?.reviewer.agent === account.agent && agents.reviewerFallback === undefined
        ? " To keep reviews running meanwhile, set a reviewer fallback in Workspace › Agents."
        : "";
    return {
      id: `agent_quota_exhausted:${account.agent}:${account.accountId}`,
      severity:
        account.resetsAt !== null && account.resetsAt - now > QUOTA_CRITICAL_MS
          ? "critical"
          : "warning",
      title: `${name} usage limit reached${until}${waiting.length > 0 ? `, ${waiting.length} ${waiting.length === 1 ? "issue" : "issues"} waiting${listed}` : ""}`,
      detail: `${waiting.length === 0 ? "No issue waits for it yet. " : ""}Paws continues on its own as soon as the quota is free again.${hint}`,
      since: account.since,
      ...(waiting.length > 0 ? { count: waiting.length } : {}),
    };
  });
}

export function workspaceKeyAlerts(keys: readonly FailedWorkspaceKey[]): Alert[] {
  return keys.map(({ agent, reason, since }) => {
    const name = runnerAgentName(agent);
    return {
      id: `workspace_key_failed:${agent}`,
      severity: "critical",
      title: `The workspace's ${name} key ${reason === "used-up" ? "has no credit left" : "was refused"}`,
      detail: `${name} work that the workspace pays for waits. ${
        reason === "used-up"
          ? "Add credit with the provider and save the key again, or save another key."
          : "Save a new key. Paws also checks this key again every 10 minutes."
      }`,
      since,
    };
  });
}

const PROOF_FAIL = /^FAIL ([\w.-]+):/gm;

function failingTests(row: CloseoutTestFailureRow): { file: string; name: string }[] {
  const tests = row.failedTests.flatMap((t) =>
    t.file ? [{ file: t.file, name: t.name ?? "" }] : [],
  );
  if (tests.length > 0) return tests;
  return [...row.output.matchAll(PROOF_FAIL)].map((match) => ({
    file: `test/proofs/${match[1]}.ts`,
    name: "",
  }));
}

function sharedFailureNeedle(file: string): string {
  const proof = /^test\/proofs\/(.+)\.ts$/.exec(file);
  return proof ? `PASS ${proof[1]} (` : file;
}

type FailureGroup = { file: string; name: string; items: Map<string, number>; bases: Set<string> };

function failureGroups(rows: readonly CloseoutTestFailureRow[], now: number): FailureGroup[] {
  const groups = new Map<string, FailureGroup>();
  for (const row of rows) {
    if (now - row.at > SHARED_FAILURE_WINDOW_MS) continue;
    for (const test of failingTests(row)) {
      if (row.changedPaths?.includes(test.file)) continue;
      const key = JSON.stringify([test.file, test.name]);
      const group = groups.get(key) ?? { ...test, items: new Map(), bases: new Set() };
      group.items.set(row.identifier, Math.max(group.items.get(row.identifier) ?? 0, row.at));
      group.bases.add(row.base);
      groups.set(key, group);
    }
  }
  return [...groups.values()].filter((group) => group.items.size >= SHARED_FAILURE_ITEMS);
}

export function sharedCheckFailures(
  rows: readonly CloseoutTestFailureRow[],
  passes: readonly CloseoutTestPass[],
  now: number,
  merges: readonly MergedPaths[] = [],
): Alert[] {
  const alerts: Alert[] = [];
  for (const { file, name, items, bases } of failureGroups(rows, now)) {
    const last = Math.max(...items.values());
    if (passes.some((pass) => pass.file === file && pass.at > last && !bases.has(pass.base)))
      continue;
    if (merges.some((merge) => merge.at > last && merge.paths.includes(file))) continue;
    const ordered = [...items].sort((a, b) => b[1] - a[1]).map(([identifier]) => identifier);
    const listed = ordered.slice(0, 5);
    const more = ordered.length - listed.length;
    const named =
      more > 0
        ? `${listed.join(", ")} and ${more} more`
        : `${listed.slice(0, -1).join(", ")} and ${listed.at(-1)}`;
    const test = name === "" ? `\`${file}\`` : `\`${file}\` "${name}"`;
    alerts.push({
      id: `shared_check_failure:${file}:${name}`,
      severity: "warning",
      title: `${test} failed Closeout for ${named}, which didn't change it`,
      detail: `${test} failed Closeout for ${items.size} items in the last ${SHARED_FAILURE_WINDOW_MS / (60 * MINUTE_MS)} hours. Check it on main: if it fails there, main is broken; if it passes, it is slow or flaky under load. Either way, fix it in its own issue.`,
      since: Math.min(...items.values()),
      count: items.size,
    });
  }
  return alerts;
}

function liveEpisodes(rows: readonly FailureOccurrence[], now: number) {
  const groups = new Map<string, FailureOccurrence[]>();
  for (const row of [...rows].sort((a, b) => a.at - b.at)) {
    const key = normalizeFailure(row.text, row.identifier);
    const group = groups.get(key) ?? [];
    const quiet = group.length > 0 && row.at - group.at(-1)!.at > SHARED_CAUSE_QUIET_MS;
    groups.set(key, [...(quiet ? [] : group), row]);
  }
  return [...groups].filter(([, group]) => now - group.at(-1)!.at < SHARED_CAUSE_QUIET_MS);
}

function sharedFailureCauses(rows: readonly FailureOccurrence[], now: number): Alert[] {
  const alerts: Alert[] = [];
  for (const [error, group] of liveEpisodes(rows, now)) {
    const close = (a: FailureOccurrence) =>
      group.some((b) => a.itemId !== b.itemId && Math.abs(a.at - b.at) <= SHARED_CAUSE_WINDOW_MS);
    if (!group.some(close)) continue;
    const items = [...new Set(group.map((row) => row.identifier))];
    const more = items.length - 5;
    const listed = `${items.slice(0, 5).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
    const common = (["account", "profile", "runner"] as const).flatMap((trait) => {
      const value = group[0]![trait];
      if (!value || group.some((row) => row[trait] !== value)) return [];
      return [`${trait === "account" ? "agent account" : trait} ${value}`];
    });
    alerts.push({
      id: `shared_failure_cause:${Bun.hash(error).toString(16)}`,
      severity: "warning",
      title: `One error failed or stopped ${items.length} items: ${listed}`,
      detail: `${error.slice(0, 500).replace(/[^.!?]$/, "$&.")}${common.length > 0 ? ` They share ${common.join(", ")}.` : ""}`,
      since: group[0]!.at,
      count: items.length,
    });
  }
  return alerts;
}

async function failureOccurrences(db: Db, now: number): Promise<FailureOccurrence[]> {
  for (let since = now - SHARED_FAILURE_WINDOW_MS; ; since -= SHARED_FAILURE_WINDOW_MS) {
    const rows = await db.run((q) => failureOccurrencesSteps(q, since));
    const episodes = liveEpisodes(rows, now);
    if (!episodes.some(([, group]) => group[0]!.at - since <= SHARED_CAUSE_QUIET_MS)) return rows;
  }
}

type RunnerReports =
  ReturnType<typeof activeRunnerFilesystemsSteps> extends Steps<infer T> ? T : never;

function runnerDiskAlerts(rows: RunnerReports): Alert[] {
  return rows.flatMap(({ name, filesystems, reportedAt }) =>
    filesystems.flatMap((fs) => {
      const bytesPct = fs.totalBytes > 0 ? (100 * fs.freeBytes) / fs.totalBytes : 0;
      const inodesPct = fs.totalInodes > 0 ? (100 * fs.freeInodes) / fs.totalInodes : 100;
      const bytesBlockPlacement = filesystemAlmostFull({ ...fs, totalInodes: 0 }) !== null;
      const id = `runner_disk_low:${name}:${fs.mount}`;
      const alerts: Alert[] = [];
      if (bytesPct < 25 || bytesBlockPlacement)
        alerts.push({
          id,
          severity: bytesPct < 10 || bytesBlockPlacement ? "critical" : "warning",
          title: `${name} has ${formatBytes(fs.freeBytes)} free on ${fs.mount} (${Number(bytesPct.toFixed(2))}%)`,
          detail: "Below 5% or 2 GB free, Paws stops placing work on it.",
          since: reportedAt,
        });
      if (inodesPct < 25)
        alerts.push({
          id: `${id}:inodes`,
          severity: inodesPct < 10 ? "critical" : "warning",
          title: `${name} has ${fs.freeInodes} inodes free on ${fs.mount} (${Number(inodesPct.toFixed(2))}%)`,
          detail: "Below 5% free inodes, Paws stops placing work on it.",
          since: reportedAt,
        });
      return alerts;
    }),
  );
}

function closeoutAlerts({
  holds,
  rounds,
}: ReturnType<typeof closeoutAlertFactsSteps> extends Steps<infer Facts> ? Facts : never): Alert[] {
  const alerts = holds.map(({ repository, checkId, failures, line, probeAt }): Alert => {
    const opening = failures.at(-1);
    const count = failures.length || 3;
    const shown = line?.split("items: ")[1]?.split(". Paws re-checks")[0] ?? "Check failed";
    const failure = opening?.signature ?? normalizeFailure(shown);
    return {
      id: `closeout_check_hold:${repository}:${checkId}`,
      severity: "critical",
      title: `Closeout check ${checkId} fails on ${count} items in ${repository}`,
      detail: `${failure.replace(/[.\s]+$/, "")}. Fix rounds for it are held, so no tokens are spent on it. Paws re-checks every 10 minutes.`,
      since: opening?.at ?? probeAt - 10 * MINUTE_MS,
      count,
    };
  });
  const groups = new Map<string, { count: number; since: number; tokens: number }>();
  for (const { repository, checks, since, tokens } of rounds) {
    if (!repository) continue;
    for (const check of new Set(checks)) {
      const key = `${check} in ${repository.toLowerCase()}`;
      const group = groups.get(key) ?? { count: 0, tokens: 0, since };
      group.count++;
      group.tokens += Number(tokens);
      group.since = Math.min(group.since, since);
      groups.set(key, group);
    }
  }
  const spent = [...groups].filter(([, group]) => group.count >= 5);
  if (spent.length)
    alerts.push({
      id: "fix_rounds_spent",
      severity: "warning",
      title: "Repeated Closeout fix rounds in the last hour",
      detail: spent
        .map(([check, { count, tokens }]) => `${check}: ${count} fix rounds used ${tokens} tokens.`)
        .join(" "),
      since: Math.min(...spent.map(([, group]) => group.since)),
    });
  return alerts;
}

const LOAD_WINDOW_MS = 15 * MINUTE_MS;
const SLOT_WAIT_QUEUES = new Set<string>([JOB_KIND.resume, JOB_KIND.reverify, JOB_KIND.start]);

function metricLoadAlerts(rows: readonly MetricMinuteRow[]): Alert[] {
  const runs = new Map<string, number>();
  let ticks = 0;
  const lag = { count: 0, sum: 0 };
  let since = Infinity;
  let longestWait: MetricMinuteRow | undefined;
  for (const row of rows) {
    const queue = row.labels.queue;
    if (row.name === "job.run" && queue) {
      runs.set(queue, (runs.get(queue) ?? 0) + row.sum);
      if (queue === JOB_KIND.schedulerTick) {
        ticks += row.count;
        since = Math.min(since, row.minute);
      }
    } else if (row.name === "process.event_loop_lag") {
      lag.count += row.count;
      lag.sum += row.sum;
      since = Math.min(since, row.minute);
    } else if (
      row.name === "job.wait" &&
      queue &&
      SLOT_WAIT_QUEUES.has(queue) &&
      row.max > (longestWait?.max ?? 300_000)
    ) {
      longestWait = row;
    }
  }
  const alerts: Alert[] = [];
  const tickMs = ticks ? (runs.get(JOB_KIND.schedulerTick) ?? 0) / ticks : 0;
  const lagMs = lag.count ? lag.sum / lag.count : 0;
  if (tickMs > 15_000 || lagMs > 50) {
    const tick = ticks ? `${(tickMs / 1000).toFixed(1)} s` : "unavailable";
    const lagAverage = lag.count ? `${lagMs.toFixed(1)} ms` : "unavailable";
    const busiest = [...runs]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([queue, total]) => `${queue} at ${(total / 1000).toFixed(1)} s`)
      .join(", ");
    alerts.push({
      id: "paws_overloaded",
      severity: tickMs > 45_000 || lagMs > 200 ? "critical" : "warning",
      title: "Paws is overloaded",
      detail: `15-minute averages are ${tick} for scheduler ticks and ${lagAverage} for event-loop lag.${
        busiest ? ` Busiest queues by total run time are ${busiest}.` : ""
      }`,
      since,
    });
  }
  if (longestWait) {
    alerts.push({
      id: "resume_waiting",
      severity: "warning",
      title: "Work waited over five minutes for a runner slot",
      detail: `${longestWait.labels.queue} waited ${(longestWait.max / 1000).toFixed(1)} s in the last 15 minutes.`,
      since: longestWait.minute,
    });
  }
  return alerts;
}

function runningAlerts(
  rows: ReturnType<typeof runningAlertFactsSteps> extends Steps<infer T> ? T : never,
  capacity: number,
  now: number,
): Alert[] {
  const alerts: Alert[] = [];
  const stalled = rows.flatMap(({ identifier, lease, since, lastEventAt, runCreatedAt }) => {
    const lastProgressAt = lastEventAt ?? runCreatedAt;
    if (lease === null && since < now - 2 * MINUTE_MS) return [{ detail: identifier, since }];
    if (lease !== null && lastProgressAt !== null && lastProgressAt <= now - 20 * MINUTE_MS)
      return [{ detail: `${identifier} (no progress)`, since: lastProgressAt }];
    return [];
  });
  if (stalled.length) {
    alerts.push({
      id: "running_without_runner",
      severity: "warning",
      title: "Running items lack a runner lease or progress",
      detail: stalled.map(({ detail }) => detail).join(", "),
      since: stalled.reduce((oldest, row) => Math.min(oldest, row.since), now),
      count: stalled.length,
    });
  }
  const cutoff = now - 20 * MINUTE_MS;
  const silent = rows.filter(
    ({ lease, since, lastEventAt }) =>
      lease !== null && since < cutoff && (lastEventAt === null || lastEventAt < cutoff),
  );
  if (silent.length) {
    alerts.push({
      id: "running_no_progress",
      severity: "warning",
      title: "Running items received no runner events for 20 minutes",
      detail: silent
        .map(({ identifier, runnerName, lastEventAt }) => {
          const lastEvent = lastEventAt === null ? "no events received" : utcWhen(lastEventAt);
          return `${identifier} on ${runnerName} (${lastEvent})`;
        })
        .join(", "),
      since: silent.reduce(
        (oldest, row) => Math.min(oldest, Math.max(row.since, row.lastEventAt ?? row.since)),
        now,
      ),
      count: silent.length,
    });
  }
  if (rows.length > capacity) {
    alerts.push({
      id: "running_over_capacity",
      severity: "warning",
      title: "Running items exceed runner capacity",
      detail: `${rows.length} items are running across ${capacity} active runner slots.`,
      since: rows.map(({ since }) => since).sort((a, b) => a - b)[capacity]!,
      count: rows.length,
    });
  }
  return alerts;
}

function questionAlerts(
  rows: ReturnType<typeof questionAlertFactsSteps> extends Steps<infer T> ? T : never,
): Alert[] {
  const groups = Map.groupBy(rows, ({ reason, body }) =>
    reason === "agent_question" && /list_checks|get_closeout|Closeout status/i.test(body)
      ? "closeout_status"
      : reason,
  );
  const alerts: Alert[] = [];
  for (const [reason, questions] of groups) {
    if (reason === null) continue;
    const infra = QUESTION_INFRA_REASONS.includes(reason);
    const count = questions.length;
    if (!infra && count < 3) continue;
    const first = questions[0]!;
    const items = [...new Set(questions.map(({ identifier }) => identifier))];
    alerts.push({
      id: `${infra ? "question_infra" : "question_burst"}:${reason}`,
      severity: "warning",
      title: `${count} open ${count === 1 ? "question" : "questions"} (${reason.replaceAll("_", " ")})`,
      detail: `${items.join(", ")}. ${first.body.split(/\r?\n/, 1)[0]}`,
      since: first.createdAt,
      count,
    });
  }
  return alerts;
}

async function setupAndQuotaAlerts(
  db: Db,
  now: number,
  quota: QuotaExhaustionFacts["accounts"],
  implementer?: string,
  workspaceId?: string,
) {
  const hourAgo = now - 60 * MINUTE_MS;
  const stalled = now - 10 * MINUTE_MS;
  const facts = await db.run(function* (q) {
    const id = workspaceId ?? (yield* firstWorkspaceIdSteps(q));
    if (id === null) return null;
    const vms = yield* issueVmSetupFactsSteps(q, id, hourAgo, stalled);
    const stops = yield* agentQuotaStopsSteps(q, id, now - 15 * MINUTE_MS, now);
    const { paysAs } = yield* workAccountPolicySteps(q, { workspaceId: id, requesterId: null });
    const accounts = implementer
      ? (yield* listAgentAccountsSteps(q, id)).filter(
          (account) =>
            account.agent === implementer &&
            paysAs(account) &&
            account.enabled &&
            account.removedAt === null,
        )
      : [];
    return { vms, stops, accounts };
  });
  if (!facts) return [];
  const alerts: Alert[] = [];
  for (const [provider, vms] of Map.groupBy(facts.vms, (vm) => vm.provider)) {
    const failed = vms.filter(
      (vm) => vm.state === "failed" && vm.stateAt >= hourAgo && vm.setupAt === null,
    );
    const succeeded = vms.some(
      (vm) =>
        (vm.setupAt ??
          (vm.state === "awake" && vm.createdAt >= hourAgo ? vm.stateAt : -Infinity)) >= hourAgo,
    );
    const critical = failed.length >= 2 && !succeeded;
    const affected = critical
      ? failed
      : vms.filter((vm) => vm.state === "creating" && vm.createdAt < stalled);
    if (!affected.length) continue;
    const error = vms.find((vm) => vm.failure)?.failure;
    alerts.push({
      id: `issue_vm_setup_failing:${provider}`,
      severity: critical ? "critical" : "warning",
      title: `${provider} issue VM setup ${critical ? "failures" : "over 10 minutes"}`,
      detail: `${provider} VMs ${affected.map((vm) => vm.id).join(", ")}.${error ? ` Last setup error: ${error}` : ""}`,
      since: Math.min(...affected.map((vm) => (critical ? vm.stateAt : vm.createdAt))),
      count: affected.length,
    });
  }
  const paused = quota.filter(
    ({ accountId, resetsAt }) =>
      (resetsAt === null || resetsAt > now) && facts.accounts.some(({ id }) => id === accountId),
  );
  const blocked =
    paused.length > 0 && paused.length === facts.accounts.length ? paused[0]!.agent : null;
  const groups = Map.groupBy(facts.stops, (stop) => stop.agent);
  if (blocked && !groups.has(blocked)) groups.set(blocked, []);
  for (const [agent, stops] of groups) {
    if (!agent || (agent !== blocked && stops.length < 2)) continue;
    const critical = agent === blocked;
    const accounts = (critical ? paused : stops).map(
      ({ label, resetsAt }) =>
        `${label ?? "Unknown account"}${resetsAt === null ? "" : ` resets ${utcWhen(resetsAt)}`}`,
    );
    alerts.push({
      id: `agent_quota_stops:${agent}`,
      severity: critical ? "critical" : "warning",
      title: critical
        ? `All ${agent} implementer accounts are paused by quota`
        : `${agent} stopped repeatedly at its usage limit`,
      detail: [...new Set(accounts)].join(", "),
      since: critical
        ? Math.min(...paused.map((account) => account.since))
        : (stops.at(-1)!.at ?? now),
      count: stops.length,
    });
  }
  return alerts;
}

export async function readAlerts(
  db: Db,
  now = Date.now(),
  deployLag?: DeployLagCheck,
  agents?: AgentRoles,
  workspaceId?: string,
): Promise<Alert[]> {
  const from = Math.floor((now - RUNNER_4XX_WINDOW_MS) / MINUTE_MS) * MINUTE_MS;
  const metrics = await db.run((q) =>
    metricMinutesSteps(q, {
      names: ["http.request", "github.installation_missing"],
      from,
      to: now + MINUTE_MS,
    }),
  );
  const github = await db.run((q) =>
    metricMinutesSteps(q, {
      names: ["github.call", "github.rate_remaining", "github.rate_limit", "github.rate_reset"],
      from: Math.floor((now - 60 * MINUTE_MS) / MINUTE_MS) * MINUTE_MS,
      to: now + MINUTE_MS,
    }),
  );
  const facts = await db.run((q) =>
    alertFactsSteps(q, now, {
      jobs: now - REPEATED_FAILURE_WINDOW_MS,
      testTimeouts: now - TEST_TIMEOUT_WINDOW_MS,
      deadOutbox: now - DEAD_OUTBOX_WINDOW_MS,
    }),
  );
  const backlog = await db.run((q) => inboxBacklogSteps(q, now));
  const orphans = orphanedBlockers(await db.run((q) => orphanedBlockerFactsSteps(q)), now);
  const sessionAlerts = new Map(orphans.map((alert) => [alert.id, alert]));
  for (const { identifier, reason, since } of await db.run(redelegationFailuresSteps)) {
    const id = `orphaned_blocker:${identifier}`;
    const failure = `Paws could not start a new session after 3 attempts. ${reason}`;
    const prior = sessionAlerts.get(id);
    sessionAlerts.set(id, {
      id,
      severity: "warning",
      title: `${identifier} has no live Paws item`,
      ...prior,
      detail: prior ? `${prior.detail} ${failure}` : failure,
      since: Math.min(since, prior?.since ?? since),
    });
  }
  const quota = await db.run((q) => quotaExhaustionFactsSteps(q));
  const merges = await db.run((q) => mergeStallFactsSteps(q));
  const stuckBefore = now - 120 * MINUTE_MS;
  const stuck = await db.run((q) => stuckOverlapHoldersSteps(q, stuckBefore));
  const disks = await db.run((q) => activeRunnerFilesystemsSteps(q, workspaceId));
  const closeout = await db.run((q) => closeoutAlertFactsSteps(q, now - 60 * MINUTE_MS, now));
  const paused = await db.run((q) => listStartupPausesSteps(q));
  const { oversize, holds, keys, budget } = await db.run(function* (q) {
    const id = workspaceId ?? (yield* firstWorkspaceIdSteps(q));
    if (id === null) return { oversize: [], holds: [], keys: [], budget: null };
    return {
      oversize: yield* listIssueVmOversizeSteps(q, id),
      holds: yield* activeIssueVmProviderHoldsSteps(q, id, now),
      keys: yield* failedWorkspaceKeysSteps(q, id),
      budget: yield* reachedCostBudgetLevelSteps(q, id, costMonth(now)),
    };
  });
  const failures = await db.run((q) =>
    closeoutTestFailuresSteps(q, now - SHARED_FAILURE_WINDOW_MS),
  );
  const causes = await failureOccurrences(db, now);
  const reviews = await db.run((q) => reviewerFailuresSteps(q, now - 30 * MINUTE_MS, now));
  const files = new Set(failureGroups(failures, now).map((group) => group.file));
  const passes = await db.run((q) =>
    closeoutTestPassesSteps(
      q,
      now - SHARED_FAILURE_WINDOW_MS,
      [...files].map((file) => ({ file, needle: sharedFailureNeedle(file) })),
    ),
  );
  const fixes = files.size
    ? await db.run((q) => mergedPathsSinceSteps(q, now - SHARED_FAILURE_WINDOW_MS))
    : [];
  const load = await db.run((q) =>
    metricMinutesSteps(q, {
      names: ["job.run", "job.wait", "process.event_loop_lag"],
      from: now - LOAD_WINDOW_MS,
      to: now + 1,
    }),
  );
  const running = await db.run((q) => runningAlertFactsSteps(q, now));
  const setup = await setupAndQuotaAlerts(
    db,
    now,
    quota.accounts,
    agents?.implementer?.agent,
    workspaceId,
  );
  const questions = await db.run((q) =>
    questionAlertFactsSteps(q, now - QUESTION_BURST_WINDOW_MS, now, QUESTION_INFRA_REASONS),
  );
  const outages = await db.run(policyOutageAlertFactsSteps);
  return [
    ...workspaceKeyAlerts(keys),
    ...(budget
      ? [
          {
            id: `cost_budget:${budget.level}`,
            severity: budget.level >= 100 ? "critical" : "warning",
            title: `${budget.level}% of the monthly budget is used`,
            detail: budget.detail,
            since: budget.raisedAt,
          } satisfies Alert,
        ]
      : []),
    ...setup,
    ...outages.map(({ repository, since, error, path, waiting }): Alert => ({
      id: `closeout_policy_missing:${repository}`,
      severity: "critical",
      title: `${repository} has no usable ${path === ".agents/closeout.yaml" ? "Closeout policy" : path} on main`,
      detail:
        path === ".agents/closeout.yaml"
          ? `${error}. ${waiting} items wait and start once main has a valid ${path}.`
          : `${error}. Queued items start once main has a valid ${path}.`,
      since,
    })),
    ...questionAlerts(questions),
    ...metricLoadAlerts(load),
    ...runningAlerts(running, facts.capacity, now),
    ...runnerHttp4xx(metrics),
    ...githubInstallationMissing(metrics, now),
    ...githubBudgetLow(github, now),
    ...repeatedFailures(facts.jobs),
    ...testTimeouts(facts.testTimeouts),
    ...deadOutbox(facts.deadOutbox),
    ...idleCapacity(facts, now),
    ...intakeBacklog(backlog, now),
    ...sessionAlerts.values(),
    ...agentQuotaExhausted(quota, now, agents),
    ...mergeStalled(merges, now),
    ...stuck
      .filter(({ since }) => since < stuckBefore)
      .map(({ id, name, since }): Alert => ({
        id: `overlap_hold_stuck:${id}`,
        severity: "warning",
        title: `${name} is holding work that changes the same files`,
        detail: `The overlap hold has had no blocker progress for ${duration(now - since)}.`,
        since,
      })),
    ...runnerDiskAlerts(disks),
    ...startupPauses(paused),
    ...closeoutAlerts(closeout),
    ...oversize.map(({ repository, vcpus, memoryGb, diskGb, largest, since }): Alert => ({
      id: `issue_vm_oversize:${repository}`,
      severity: "critical",
      title: `${repository} asks for a larger issue VM than any available`,
      detail: `Requested ${vcpus} vCPU / ${memoryGb} GB / ${diskGb ?? 0} GB disk; the largest available is ${largest}. Its items wait until .agents/paws.yaml asks for less or a larger provider is added.`,
      since,
    })),
    ...holds.map(({ provider, status, message, since, until }): Alert => ({
      id: `issue_vm_provider_refused:${provider}`,
      severity: "critical",
      title:
        status === ISSUE_VM_TAILNET_HOLD_STATUS
          ? `Tailscale refused the auth key for ${provider} issue VMs`
          : `${provider} refused to create issue VMs with HTTP ${status}`,
      detail: `${provider} said: ${message.replace(/\.?$/, ".")} Paws creates no ${provider} VMs until ${utcWhen(until)}, and items wait or use another provider.`,
      since,
    })),
    ...sharedCheckFailures(failures, passes, now, fixes),
    ...sharedFailureCauses(causes, now),
    ...reviews.map(({ agent, model, message, since, count }): Alert => ({
      id: `reviewer_failure:${Bun.hash(JSON.stringify([agent, model, message])).toString(16)}`,
      severity: "warning",
      title: `Reviews are failing with ${agent} ${model}: ${message}`,
      detail: "Change the reviewer in Workspace › Agents, then retry.",
      since: since ?? now,
      count,
    })),
    ...(await closeoutLatencyAlerts(db, now)),
    ...(deployLag ? await deployLagAlerts(deployLag, now) : []),
  ].sort((a, b) => b.since - a.since);
}
