import {
  contextFacts,
  contextMeter,
  contextSection,
  contextTotal,
  workspaceContext,
} from "./workspace-context";
import { OVERVIEW_API_PATH, parseOverviewResponse, type StatusLinearBudget } from "../contract";
import { esc, utcClock } from "./format";
import { linearBudgetAlerts } from "./intake";
import { routeHref } from "./route";
import { hasLinearPlugin } from "./settings-pages";
import {
  paintSettingsActions,
  settingsStatus,
  settingsTable,
  settingsUsage,
} from "./settings-markup";
import { renderMarkup } from "./theme";
import { settingsRow, settingsSection } from "./ui/design-markup";

type Point = { at: number; count: number; max: number; gauge: number | null; p95: number | null };
type Series = { name: string; labels: Record<string, string>; points: Point[] };
type StageKey = "queued" | "running" | "verifying" | "awaitingInput" | "mergeQueue";
type StageItem = {
  itemId: string;
  identifier: string | null;
  title: string | null;
  state?: string;
  stagesMs: Record<StageKey, number>;
};
type Check = {
  checkId: string;
  runs: number;
  failures?: number;
  timeouts: number;
  medianMs: number;
  p95Ms: number;
  waitedP95Ms?: number;
};
type Repository = {
  repository: string;
  issues: number;
  merged: number;
  medianTotalMs: number | null;
  medianStagesMs: Partial<Record<StageKey, number | null>>;
  medianWaitingForPersonMs: number | null;
  avgCloseoutRounds: number | null;
  checkRuns: number;
  checkFailures: number;
  slowestCheck: { checkId: string; medianMs: number } | null;
};
type CloseoutLatency = {
  count: number;
  p50Ms: number | null;
  p95Ms: number | null;
  open: { ageMs: number }[];
};

type Data = {
  from: number;
  to: number;
  series: Series[];
  items: StageItem[];
  checks: Check[];
  repositories?: Repository[];
  closeoutLatency?: CloseoutLatency;
};
type Level = "ok" | "warn" | "bad";

export const PERFORMANCE_RANGES = {
  "1h": { label: "1h", ms: 60 * 60_000, step: "minute" },
  "24h": { label: "24h", ms: 24 * 60 * 60_000, step: "hour" },
  "7d": { label: "7d", ms: 7 * 24 * 60 * 60_000, step: "hour" },
} as const;
export type PerformanceRange = keyof typeof PERFORMANCE_RANGES;

const NAMES = [
  "process.event_loop_lag",
  "process.cpu_percent",
  "process.rss_bytes",
  "process.heap_used_bytes",
  "host.operation",
  "http.request",
  "linear.call",
  "github.call",
  "linear.rate_remaining",
  "github.rate_remaining",
  "github.rate_limit",
  "job.wait",
  "job.depth",
  "job.oldest_age_ms",
  "outbox.wait",
  "outbox.depth",
  "outbox.oldest_age_ms",
];
const STAGES: { key: StageKey; label: string }[] = [
  { key: "queued", label: "Queued" },
  { key: "running", label: "Agent running" },
  { key: "verifying", label: "Closeout" },
  { key: "awaitingInput", label: "Waiting for a person" },
  { key: "mergeQueue", label: "Merge queue" },
];
const LEVELS: Record<Level, ["ok" | "attention" | "bad", string]> = {
  ok: ["ok", "Good"],
  warn: ["attention", "High"],
  bad: ["bad", "Too high"],
};
const LAG_WARNING_MS = 100;
const HOUR_MS = 60 * 60_000;

export const lagLevel = (ms: number): Level =>
  ms < LAG_WARNING_MS ? "ok" : ms <= 1_000 ? "warn" : "bad";
export const apiLevel = (ms: number): Level => (ms < 300 ? "ok" : ms <= 2_000 ? "warn" : "bad");
const cpuLevel = (percent: number): Level => (percent < 50 ? "ok" : percent <= 80 ? "warn" : "bad");
const mergeLevel = (ms: number): Level =>
  ms < 60 * 60_000 ? "ok" : ms <= 4 * 60 * 60_000 ? "warn" : "bad";
const waitLevel = (ms: number): Level => (ms < 1_000 ? "ok" : ms <= 30_000 ? "warn" : "bad");

export function formatMs(ms: number): string {
  if (ms < 1_000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)} s`;
  if (ms < 60 * 60_000) return `${Math.round(ms / 60_000)} min`;
  if (ms < 48 * 60 * 60_000) return `${(ms / 3_600_000).toFixed(1)} h`;
  return `${(ms / 86_400_000).toFixed(1)} d`;
}

const megabytes = (bytes: number) => `${Math.round(bytes / 1024 ** 2)} MB`;
const percent = (value: number) => `${Math.round(value)}%`;
const amount = (value: number) => Math.round(value).toLocaleString("en-US");
const named = (data: Data, name: string) => data.series.filter((entry) => entry.name === name);
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function combine(series: Series[]) {
  const points = series.flatMap((entry) => entry.points);
  const count = sum(points.map((point) => point.count));
  const weighted = points.filter((point) => point.p95 !== null && point.count > 0);
  const total = sum(weighted.map((point) => point.count));
  return {
    count,
    max: points.length ? Math.max(...points.map((point) => point.max)) : null,
    p95: total > 0 ? sum(weighted.map((point) => point.p95! * point.count)) / total : null,
  };
}

function groups(series: Series[], label: string): Map<string, Series[]> {
  return Map.groupBy(series, (entry) => entry.labels[label] ?? "other");
}

function timeline(series: Series[], value: (point: Point) => number | null, pick = Math.max) {
  const byTime = new Map<number, number>();
  for (const point of series.flatMap((entry) => entry.points)) {
    const next = value(point);
    if (next !== null) byTime.set(point.at, pick(byTime.get(point.at) ?? next, next));
  }
  return [...byTime].sort(([a], [b]) => a - b).map(([at, v]) => ({ at, v }));
}

function latestGauge(series: Series[], data: Data, stepMs: number): number {
  return sum(
    series.map((entry) => {
      const last = entry.points.at(-1);
      return last && last.gauge !== null && last.at >= data.to - 2 * stepMs ? last.gauge : 0;
    }),
  );
}

function clockLabel(at: number, rangeMs: number): string {
  const iso = new Date(at).toISOString();
  return rangeMs > 24 * 60 * 60_000
    ? `${iso.slice(5, 10)} ${iso.slice(11, 16)}`
    : iso.slice(11, 16);
}

const identifier = (text: string) => `<span class="settings-perf-id">${esc(text)}</span>`;
const levelStatus = (level: Level) => settingsStatus(...LEVELS[level]);
const quiet = (text: string) => `<p class="settings-empty">${esc(text)}</p>`;

function reading(label: string, value: string): string {
  return `<div><span><div class="ds-markup-slot">${label}</div></span><strong>${esc(value)}</strong></div>`;
}

function sparkline(chart: {
  id: string;
  name: string;
  label: string;
  value: string;
  points: { at: number; v: number }[];
  data: Data;
  shown: (v: number) => string;
  warnAt?: number;
  top?: number;
}): string {
  const { points, data, shown, warnAt } = chart;
  const range = data.to - data.from;
  const highest = Math.max(...points.map((point) => point.v), warnAt ? warnAt * 1.2 : 0);
  const top = chart.top || highest || 1;
  // Invariant: The first bucket starts before the range does.
  const x = (at: number) => (Math.max(0, (at - data.from) / range) * 600).toFixed(1);
  const y = (v: number) => (38 - (v / top) * 36).toFixed(1);
  const dots = points.map((point) => `${x(point.at)},${y(point.v)}`);
  const line = (dots.length === 1 ? [...dots, ...dots] : dots).join(" ");
  const marks = points
    .map(
      (point) =>
        `<circle cx="${x(point.at)}" cy="${y(point.v)}" r="6"><title>${clockLabel(point.at, range)} UTC: ${esc(shown(point.v))}</title></circle>`,
    )
    .join("");
  const warning =
    warnAt === undefined
      ? ""
      : `<line class="settings-spark-warning" x1="0" x2="600" y1="${y(warnAt)}" y2="${y(warnAt)}"/>`;
  const values = settingsTable({
    label: `${chart.name}, values`,
    columns: [{ label: "Time (UTC)" }, { label: "Value", end: true }],
    rows: points.map((point) => ({ cells: [clockLabel(point.at, range), esc(shown(point.v))] })),
    empty: "",
  });
  return `<div data-design-primitive><div class="settings-usage settings-spark" data-perf-chart>${reading(chart.label, chart.value)}<svg viewBox="0 0 600 40" preserveAspectRatio="none" role="img" aria-label="${esc(`${chart.name}: ${chart.value}`)}"><line x1="0" x2="600" y1="39" y2="39"/>${warning}<polyline points="${line}"/>${marks}</svg><div><span>${range > 2 * 24 * HOUR_MS ? `${Math.round(range / (24 * HOUR_MS))}d` : `${Math.round(range / HOUR_MS)}h`} ago</span><span>Now</span></div><details id="${esc(chart.id)}-values"><summary>Show values</summary><div class="ds-markup-slot">${values}</div></details></div></div>`;
}

function callerCounts(series: Series[], data: Data, stepMs: number, top = 5) {
  const start = Math.floor(data.from / stepMs) * stepMs;
  const empty = Array.from({ length: Math.max(0, Math.floor((data.to - start) / stepMs) + 1) });
  const counts = [...groups(series, "caller")].map(([caller, entries]) => {
    const byTime = new Map(empty.map((_, index) => [start + index * stepMs, 0]));
    for (const point of entries.flatMap((entry) => entry.points))
      byTime.set(point.at, (byTime.get(point.at) ?? 0) + point.count);
    return { caller, byTime, total: sum([...byTime.values()]) };
  });
  counts.sort((a, b) => b.total - a.total || a.caller.localeCompare(b.caller));
  const shown = counts.length > top + 1 ? counts.slice(0, top) : counts;
  const rest = counts.slice(shown.length);
  if (rest.length) {
    const byTime = new Map<number, number>();
    for (const entry of rest)
      for (const [at, count] of entry.byTime) byTime.set(at, (byTime.get(at) ?? 0) + count);
    shown.push({
      caller: `Other callers (${rest.length})`,
      byTime,
      total: sum([...byTime.values()]),
    });
  }
  return shown.map(({ caller, byTime }) => ({
    caller,
    points: [...byTime].sort(([a], [b]) => a - b).map(([at, v]) => ({ at, v })),
  }));
}

function group(id: string, title: string, rows: string): string {
  return `<section aria-label="${esc(title)}" data-perf-section="${id}">${settingsSection(title)}${rows}</section>`;
}

const maybeMs = (ms: number | null | undefined) => (ms == null ? "—" : formatMs(ms));

function hasCloseoutEpisodes(latency: CloseoutLatency | undefined): latency is CloseoutLatency {
  return latency !== undefined && (latency.count > 0 || latency.open.length > 0);
}

function closeoutLatencyRow(latency: CloseoutLatency): string {
  const oldest = latency.open.reduce((age, episode) => Math.max(age, episode.ageMs), 0);
  return settingsRow(
    {
      label: "Turn end to Closeout acceptance",
      hint: "How long finished agent work waits until Closeout accepts it.",
    },
    settingsTable({
      label: "Turn end to Closeout acceptance",
      columns: [
        { label: "Accepted" },
        { label: "p50" },
        { label: "p95" },
        { label: "Open" },
        { label: "Oldest open", end: true },
      ],
      rows: [
        {
          cells: [
            String(latency.count),
            maybeMs(latency.p50Ms),
            maybeMs(latency.p95Ms),
            String(latency.open.length),
            latency.open.length === 0 ? "—" : formatMs(oldest),
          ],
        },
      ],
      empty: "",
    }),
  );
}

function repositoryRow(repositories: Repository[]): string {
  return settingsRow(
    {
      label: "By repository",
      hint: "Total, Closeout and Waiting are medians per issue. Waiting is time spent on a person. Pick a repository to see only its times.",
    },
    wideTable({
      label: "By repository",
      columns: [
        { label: "Repository" },
        { label: "Merged" },
        { label: "Total" },
        { label: "Closeout" },
        { label: "Rounds" },
        { label: "Waiting" },
        { label: "Failed checks" },
        { label: "Slowest check" },
      ],
      rows: repositories.map((row) => ({
        attributes: `data-perf-repository="${esc(row.repository)}"`,
        cells: [
          `<div data-design-primitive><button class="settings-perf-id settings-perf-pick" type="button" data-perf-pick="${esc(row.repository)}">${esc(row.repository)}</button></div>`,
          `${row.merged} of ${row.issues}`,
          maybeMs(row.medianTotalMs),
          maybeMs(row.medianStagesMs.verifying),
          row.avgCloseoutRounds === null ? "—" : row.avgCloseoutRounds.toFixed(1),
          maybeMs(row.medianWaitingForPersonMs),
          `${row.checkFailures} of ${row.checkRuns}`,
          row.slowestCheck
            ? `${identifier(row.slowestCheck.checkId)} ${formatMs(row.slowestCheck.medianMs)}`
            : "—",
        ],
      })),
      empty: "",
    }),
  );
}

function callTable(label: string, column: string, series: Series[], key: string): string {
  const rows = [...groups(series, key)].map(([name, entries]) => {
    const all = combine(entries);
    const failed = combine(
      entries.filter((entry) => !/^[23]xx$/.test(entry.labels.status_class ?? "")),
    );
    return { name, ...all, errors: all.count > 0 ? (failed.count / all.count) * 100 : 0 };
  });
  rows.sort((a, b) => (b.p95 ?? 0) - (a.p95 ?? 0) || a.name.localeCompare(b.name));
  return settingsTable({
    label,
    columns: [
      { label: column },
      { label: "Calls", end: true },
      { label: "Errors", end: true },
      { label: "p95" },
    ],
    rows: rows.slice(0, 15).map((row) => ({
      cells: [
        identifier(row.name),
        amount(row.count),
        `${row.errors.toFixed(1)}%`,
        row.p95 === null ? "—" : settingsStatus(LEVELS[apiLevel(row.p95)][0], formatMs(row.p95)),
      ],
    })),
    empty: "",
  });
}

type RateBudget = { left: number; limit: number | null; at: number };

const lastGauge = (series: Series | undefined) =>
  series?.points.findLast((point) => point.gauge !== null);

function tightestBudget(
  data: Data,
  service: string,
  stepMs: number,
): (RateBudget & { current: boolean; reported: number }) | null {
  const limits = named(data, `${service}.rate_limit`);
  const budgets = named(data, `${service}.rate_remaining`).flatMap((entry): RateBudget[] => {
    const last = lastGauge(entry);
    if (!last) return [];
    const limit = limits.find(
      ({ labels }) =>
        labels.installation === entry.labels.installation &&
        labels.resource === entry.labels.resource,
    );
    return [{ left: last.gauge!, limit: lastGauge(limit)?.gauge ?? null, at: last.at }];
  });
  const recent = budgets.filter((budget) => budget.at + stepMs > data.to - HOUR_MS);
  const share = (budget: RateBudget) => (budget.limit ? budget.left / budget.limit : 1);
  const [found] = recent.length
    ? recent.sort((a, b) => share(a) - share(b))
    : budgets.sort((a, b) => b.at - a.at);
  return found ? { ...found, current: recent.length > 0, reported: recent.length } : null;
}

function budgetBar(label: string, left: number, limit: number | null): string {
  if (!limit) return `<p>${esc(label)}: ${amount(left)} left</p>`;
  const used = Math.max(0, limit - left);
  return settingsUsage({
    label,
    value: `${amount(left)} of ${amount(limit)} left`,
    // Why: One request of 5,000 would be thinner than a pixel.
    used: used > 0 ? Math.max(used, limit * 0.02) : 0,
    limit,
  });
}

function seenLabel(budget: { at: number; current: boolean }, data: Data): string {
  return budget.current
    ? "This hour"
    : `Last seen ${clockLabel(budget.at, data.to - data.from)} UTC`;
}

type View = {
  range: PerformanceRange;
  data: Data | null;
  loading: boolean;
  error: string | null;
  repository?: string | null;
  repositories?: string[];
  /* Invariant: Null when Paws has no Linear budget, undefined until it was read. */
  linearBudget?: StatusLinearBudget | null;
  budgetFailed?: boolean;
};

function linearBudgetRow(view: View, stepMs: number): string {
  const { data, linearBudget: budget } = view;
  const known =
    budget?.requestsRemaining == null
      ? ""
      : budgetBar("This hour", budget.requestsRemaining, budget.requestsLimit);
  const alerts = linearBudgetAlerts(budget, Date.now());
  const state = alerts.holdUntil
    ? settingsStatus("attention", `On hold until ${utcClock(alerts.holdUntil)} UTC`)
    : `${alerts.low ? settingsStatus("attention", "Running low") : ""}<p class="ds-hint">No hold active</p>`;
  const measured = !known && data ? tightestBudget(data, "linear", stepMs) : null;
  const body =
    known || alerts.holdUntil
      ? known + state
      : measured
        ? budgetBar(seenLabel(measured, data!), measured.left, measured.limit)
        : quiet(
            view.budgetFailed
              ? "The Linear budget could not be read. Reload to try again."
              : budget === undefined
                ? "Loading…"
                : "Shown once Paws has called Linear.",
          );
  return `<div data-perf-budget="linear">${settingsRow(
    {
      label: "Linear request budget",
      hint: "Requests left this hour. Overview alerts only when it is low or on hold.",
    },
    body,
  )}</div>`;
}

function githubBudgetRow(data: Data, stepMs: number): string {
  const budget = tightestBudget(data, "github", stepMs);
  return `<div data-perf-budget="github">${settingsRow(
    { label: "GitHub rate limit" },
    budget
      ? `${budgetBar(seenLabel(budget, data), budget.left, budget.limit)}${budget.reported > 1 ? `<p class="ds-hint">The lowest of ${budget.reported} budgets GitHub reports.</p>` : ""}`
      : quiet("Shown once Paws has called GitHub in this range."),
  )}</div>`;
}

function repositoryPicker(view: View): string {
  const picked = view.repository ?? null;
  const names = [...new Set([...(view.repositories ?? []), ...(picked ? [picked] : [])])].sort();
  if (names.length < 2 && !picked) return "";
  return settingsRow(
    {
      label: "Repository",
      controlId: "perf-repository",
      hint: "Applies to the times below. The other sections cover the whole workspace.",
    },
    `<select id="perf-repository" data-perf-repository aria-describedby="perf-repository-hint"><option value=""${picked ? "" : " selected"}>All repositories</option>${names.map((name) => `<option value="${esc(name)}"${name === picked ? " selected" : ""}>${esc(name)}</option>`).join("")}</select>`,
  );
}

function slowestIssues(items: StageItem[]): string {
  return settingsRow(
    { label: "Slowest issues", hint: "Total time from start to merge in this range." },
    `<div class="settings-perf-issues">${settingsTable({
      label: "Slowest issues",
      columns: [{ label: "Issue" }, { label: "Title" }, { label: "Total", end: true }],
      rows: items
        .map((item) => ({ item, ms: sum(Object.values(item.stagesMs)) }))
        .sort((a, b) => b.ms - a.ms)
        .slice(0, 10)
        .map(({ item, ms }) => ({
          cells: [
            `<div data-design-primitive><a class="settings-perf-id" href="${esc(routeHref({ view: "issues", id: item.itemId }))}">${esc(item.identifier ?? item.itemId)}</a></div>`,
            `<span class="settings-perf-title" title="${esc(item.title ?? "")}">${esc(item.title ?? "")}</span>`,
            formatMs(ms),
          ],
        })),
      empty: "No issues in this range.",
    })}</div>`,
  );
}

function mergeTime(merged: StageItem[], ms: number): string {
  const medians = STAGES.map((stage) => ({
    ...stage,
    ms: median(merged.map((item) => item.stagesMs[stage.key])) ?? 0,
  }));
  const total = sum(medians.map((stage) => stage.ms));
  return settingsRow(
    {
      label: "Delegation to merge",
      hint: `Median of ${merged.length} merged ${merged.length === 1 ? "issue" : "issues"}, and the median time in each stage.`,
    },
    `<div data-design-primitive><div class="settings-usage" data-perf-reading>${reading(levelStatus(mergeLevel(ms)), formatMs(ms))}</div></div>${medians
      .map((stage) =>
        settingsUsage({
          label: stage.label,
          value: formatMs(stage.ms),
          used: stage.ms,
          limit: total,
        }),
      )
      .join("")}`,
  );
}

const wideTable = (table: Parameters<typeof settingsTable>[0]) =>
  `<div class="settings-perf-wide">${settingsTable(table)}</div>`;

function slowestChecks(checks: Check[]): string {
  return settingsRow(
    {
      label: "Slowest Closeout checks",
      hint: "Waited is time spent waiting for a runner slot or an agent's usage limit.",
    },
    wideTable({
      label: "Slowest Closeout checks",
      columns: [
        { label: "Check" },
        { label: "Median" },
        { label: "p95" },
        { label: "Waited p95" },
        { label: "Failures" },
        { label: "Timeouts", end: true },
      ],
      rows: checks.slice(0, 10).map((check) => ({
        cells: [
          identifier(check.checkId),
          formatMs(check.medianMs),
          formatMs(check.p95Ms),
          maybeMs(check.waitedP95Ms),
          `${check.failures ?? 0} of ${check.runs}`,
          String(check.timeouts),
        ],
      })),
      empty: "",
    }),
  );
}

function queueTable(data: Data, stepMs: number): string {
  const rows = (["job", "outbox"] as const).flatMap((kind) => {
    const label = kind === "job" ? "queue" : "kind";
    const depth = groups(named(data, `${kind}.depth`), label);
    const oldest = groups(named(data, `${kind}.oldest_age_ms`), label);
    const waits = groups(named(data, `${kind}.wait`), label);
    return [...new Set([...depth.keys(), ...waits.keys()])].sort().map((name) => {
      const waiting = latestGauge(depth.get(name) ?? [], data, stepMs);
      const age = waiting > 0 ? latestGauge(oldest.get(name) ?? [], data, stepMs) : null;
      const p95 = combine(waits.get(name) ?? []).p95;
      return [
        `${kind === "job" ? "Job" : "Outbox"}: ${identifier(name)}`,
        String(waiting),
        maybeMs(age),
        maybeMs(p95),
        p95 === null ? "—" : levelStatus(waitLevel(p95)),
      ];
    });
  });
  if (rows.length === 0) return "";
  return wideTable({
    label: "Queues",
    columns: [
      { label: "Queue" },
      { label: "Waiting now" },
      { label: "Oldest" },
      { label: "Wait p95" },
      { label: "State" },
    ],
    rows: rows.map((cells) => ({ cells })),
    empty: "",
  });
}

function blockingTable(data: Data): string {
  const rows = [...groups(named(data, "host.operation"), "operation")]
    .map(([name, entries]) => ({ name, ...combine(entries) }))
    .sort((a, b) => (b.max ?? 0) - (a.max ?? 0))
    .slice(0, 10);
  if (rows.length === 0) return "";
  return settingsTable({
    label: "What blocked the loop longest",
    columns: [{ label: "Operation" }, { label: "Times" }, { label: "Longest", end: true }],
    rows: rows.map((row) => ({
      cells: [identifier(row.name), amount(row.count), maybeMs(row.max)],
    })),
    empty: "",
  });
}

function hostRows(data: Data, stepMs: number, missing: string[]): string {
  const lag = combine(named(data, "process.event_loop_lag"));
  const lagPoints = timeline(named(data, "process.event_loop_lag"), (point) => point.p95);
  const cpu = timeline(named(data, "process.cpu_percent"), (point) => point.gauge);
  const memory = timeline(named(data, "process.rss_bytes"), (point) => point.gauge);
  const cpuMean = sum(cpu.map((point) => point.v)) / cpu.length;
  const queues = queueTable(data, stepMs);
  const blocking = blockingTable(data);
  if (lag.p95 === null) missing.push("event-loop lag");
  if (!cpu.length) missing.push("process CPU");
  if (!memory.length) missing.push("memory");
  if (!blocking) missing.push("blocking operations");
  if (!queues) missing.push("queues");
  return [
    lag.p95 === null
      ? ""
      : settingsRow(
          {
            label: "Event-loop lag",
            hint: `How long other work waits for the loop. The dashed line is the ${LAG_WARNING_MS} ms warning.`,
          },
          sparkline({
            ...{ id: "perf-lag", name: "Event-loop lag", data, shown: formatMs },
            label: levelStatus(lagLevel(lag.p95)),
            value: `${formatMs(lag.p95)} p95, ${formatMs(lag.max!)} max`,
            points: lagPoints,
            warnAt: LAG_WARNING_MS,
          }),
        ),
    cpu.length
      ? settingsRow(
          { label: "Process CPU" },
          sparkline({
            ...{ id: "perf-cpu", name: "Process CPU", data, shown: percent, points: cpu },
            label: levelStatus(cpuLevel(cpuMean)),
            value: `${percent(cpuMean)} average`,
          }),
        )
      : "",
    memory.length
      ? settingsRow(
          { label: "Memory", hint: "Memory the Paws process holds." },
          sparkline({
            ...{ id: "perf-memory", name: "Memory", data, shown: megabytes, points: memory },
            label: "Latest",
            value: megabytes(memory.at(-1)!.v),
          }),
        )
      : "",
    blocking
      ? settingsRow(
          {
            label: "What blocked the loop longest",
            hint: "Work that kept everything else in Paws waiting.",
          },
          blocking,
        )
      : "",
    queues
      ? settingsRow({ label: "Queues", hint: "Background jobs and messages to be sent." }, queues)
      : "",
  ].join("");
}

function callRows(data: Data, stepMs: number, missing: string[]): string {
  const http = named(data, "http.request");
  const api = combine(http.filter((entry) => entry.labels.route?.startsWith("/api/")));
  const linear = named(data, "linear.call");
  const github = named(data, "github.call");
  const budget = timeline(named(data, "github.rate_remaining"), (point) => point.gauge, Math.min);
  const callers = callerCounts(github, data, stepMs);
  const peak = Math.max(0, ...callers.flatMap((entry) => entry.points.map((point) => point.v)));
  const per = stepMs === 60_000 ? "minute" : "hour";
  if (api.p95 === null) missing.push("dashboard API");
  if (!linear.length && hasLinearPlugin()) missing.push("Linear calls");
  if (!github.length) missing.push("GitHub calls");
  if (!http.length) missing.push("dashboard routes");
  return [
    api.p95 === null
      ? ""
      : settingsRow(
          { label: "Dashboard API", hint: "95% of the dashboard's requests were faster." },
          `<div data-design-primitive><div class="settings-usage" data-perf-reading>${reading(levelStatus(apiLevel(api.p95)), `${formatMs(api.p95)} p95`)}</div></div>`,
        ),
    http.length
      ? settingsRow(
          { label: "Dashboard routes" },
          callTable("Dashboard routes", "Route", http, "route"),
        )
      : "",
    linear.length
      ? settingsRow(
          { label: "Linear calls" },
          callTable("Linear calls", "Caller", linear, "caller"),
        )
      : "",
    github.length
      ? settingsRow(
          { label: "GitHub calls" },
          callTable("GitHub calls", "Caller", github, "caller"),
        )
      : "",
    callers.length
      ? settingsRow(
          {
            label: "GitHub requests by caller",
            hint: `Requests per ${per}. Every line uses the same scale, up to ${amount(peak)}.`,
          },
          `<div class="settings-sparks" data-perf-callers>${callers
            .map((entry, index) =>
              sparkline({
                id: `perf-caller-${index}`,
                name: `Requests by ${entry.caller}`,
                label: identifier(entry.caller),
                value: amount(sum(entry.points.map((point) => point.v))),
                ...{ points: entry.points, data, shown: amount, top: peak },
              }),
            )
            .join("")}</div>`,
        )
      : "",
    github.length && budget.length
      ? settingsRow(
          {
            label: "GitHub requests left",
            hint: "The lowest budget GitHub reported at each moment.",
          },
          sparkline({
            ...{ id: "perf-github-budget", name: "GitHub requests left", data, shown: amount },
            label: "Latest",
            value: amount(budget.at(-1)!.v),
            points: budget,
          }),
        )
      : "",
  ].join("");
}

function listed(names: string[]): string {
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

const page = (html: string) => `<div class="settings-perf">${html}</div>`;

export function renderPerformance(view: View): string {
  const { data } = view;
  const stepMs = PERFORMANCE_RANGES[view.range].step === "minute" ? 60_000 : HOUR_MS;
  const services = (rows: string) =>
    hasLinearPlugin()
      ? group("services", "Linear, GitHub and the dashboard", linearBudgetRow(view, stepMs) + rows)
      : rows && group("services", "GitHub and the dashboard", rows);
  if (view.error)
    return page(
      `<p class="settings-message err" role="alert">${esc(view.error)}</p>${services("")}`,
    );
  if (!data) return view.loading ? '<p class="settings-empty" role="status">Loading…</p>' : "";

  const missing: string[] = [];
  const host = hostRows(data, stepMs, missing);
  const calls = callRows(data, stepMs, missing);
  const merged = data.items.filter((item) => item.state === "merged");
  const mergeMs = median(merged.map((item) => sum(Object.values(item.stagesMs))));
  const repositories = view.repository ? [] : (data.repositories ?? []);
  if (mergeMs === null) missing.push("merged issues");
  if (!data.checks.length) missing.push("Closeout checks");
  const work = [
    repositoryPicker(view),
    slowestIssues(data.items),
    mergeMs === null ? "" : mergeTime(merged, mergeMs),
    data.checks.length ? slowestChecks(data.checks) : "",
    hasCloseoutEpisodes(data.closeoutLatency) ? closeoutLatencyRow(data.closeoutLatency) : "",
    repositories.length ? repositoryRow(repositories) : "",
  ].join("");
  const none = `No data in this range for ${listed(missing)}.`;
  const unavailable = (row: string) => `<div data-perf-unavailable>${row}</div>`;
  return page(
    [
      services(githubBudgetRow(data, stepMs)),
      group(
        "work",
        "Where an issue's time goes",
        host || calls
          ? work
          : work +
              unavailable(
                settingsRow(
                  { label: "Event loop, queues, CPU", hint: none },
                  quiet("Shown as sparklines once data exists."),
                ),
              ),
      ),
      host ? group("responsiveness", "Event loop, queues, CPU", host) : "",
      calls ? group("calls", "Calls and routes", calls) : "",
      (host || calls) && missing.length
        ? unavailable(settingsRow({ label: "Not shown" }, quiet(none)))
        : "",
    ].join(""),
  );
}

function rangeTabs(view: { range: PerformanceRange; loading: boolean }): string {
  const tabs = Object.entries(PERFORMANCE_RANGES)
    .map(
      ([id, range]) =>
        `<button class="ds-tab" type="button" id="perf-range-${id}" data-perf-range="${id}" aria-pressed="${view.range === id}">${range.label}</button>`,
    )
    .join("");
  return `${view.loading ? '<span class="settings-unit" role="status">Loading…</span>' : ""}<div data-design-primitive><nav class="ds-tabs" aria-label="Time range">${tabs}</nav></div>`;
}

export function createPerformance() {
  let root: HTMLElement | null = null;
  let actions: Element | null = null;
  let engine: string | null = null;
  let range: PerformanceRange = "24h";
  let data: Data | null = null;
  let loading = false;
  let error: string | null = null;
  let generation = 0;
  let budgetGeneration = 0;
  let linearBudget: StatusLinearBudget | null | undefined;
  let budgetFailed = false;
  let repository: string | null = null;
  const known = new Set<string>();

  const paint = () => {
    if (!root?.isConnected) return;
    if (data && !error) {
      const step = PERFORMANCE_RANGES[range].step === "minute" ? 60_000 : HOUR_MS;
      const cpu = timeline(named(data, "process.cpu_percent"), (p) => p.gauge).at(-1)?.v;
      const lag = timeline(named(data, "process.event_loop_lag"), (p) => p.p95).at(-1)?.v;
      const queue = latestGauge(named(data, "job.depth"), data, step);
      const budget = tightestBudget(data, "github", step);
      const system = contextFacts([
        ["Process CPU", cpu == null ? "—" : percent(cpu)],
        ["Event loop p95", lag == null ? "—" : formatMs(lag)],
        ["Jobs queued", queue],
      ]);
      workspaceContext(
        root,
        contextSection("System now", system) +
          (budget && budget.limit !== null
            ? contextSection(
                "GitHub API",
                contextTotal(budget.left, "of " + budget.limit + " remaining") +
                  contextMeter("GitHub API remaining", budget.left, budget.limit),
              )
            : ""),
      );
    } else workspaceContext(root, "");
    paintSettingsActions(rangeTabs({ range, loading: loading && data !== null }));
    renderMarkup(
      root,
      renderPerformance({
        ...{ range, data, loading, error, repository },
        repositories: [...known],
        ...{ linearBudget, budgetFailed },
      }),
    );
  };
  const get = async <T>(path: string): Promise<T> => {
    const response = await fetch(new URL(path, engine!), {
      cache: "no-store",
      headers: { Accept: "application/json" },
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error ?? `Request failed (${response.status}).`);
    return body as T;
  };
  const loadBudget = async (started: number) => {
    const body = await get<unknown>(OVERVIEW_API_PATH).catch(() => null);
    if (started !== budgetGeneration) return;
    const parsed = body === null ? null : parseOverviewResponse(body);
    if (parsed?.ok) linearBudget = parsed.response.linearBudget;
    else budgetFailed = true;
    paint();
  };
  const load = async () => {
    if (!engine) return;
    const started = ++generation;
    const to = Date.now();
    const { ms, step } = PERFORMANCE_RANGES[range];
    const window = `from=${to - ms}&to=${to}`;
    loading = true;
    error = null;
    paint();
    try {
      const [metrics, stages] = await Promise.all([
        get<{ from: number; to: number; series: Series[] }>(
          `/api/metrics?names=${NAMES.join(",")}&step=${step}&${window}`,
        ),
        get<Pick<Data, "items" | "checks" | "repositories" | "closeoutLatency">>(
          `/api/metrics/stages?${window}&closeoutLatency=1${repository ? `&repository=${encodeURIComponent(repository)}` : ""}`,
        ),
      ]);
      if (started !== generation) return;
      data = {
        from: metrics.from,
        to: metrics.to,
        series: metrics.series,
        items: stages.items,
        checks: stages.checks,
        closeoutLatency: stages.closeoutLatency,
        repositories: stages.repositories ?? [],
      };
      for (const row of data.repositories ?? []) known.add(row.repository);
    } catch (cause) {
      if (started !== generation) return;
      error = cause instanceof Error ? cause.message : "Metrics could not be read.";
    }
    loading = false;
    paint();
  };
  const pick = (next: string | null) => {
    if (next === repository) return;
    repository = next;
    const url = new URL(window.location.href);
    if (next) url.searchParams.set("repository", next);
    else url.searchParams.delete("repository");
    window.history.replaceState(window.history.state, "", url);
    void load();
  };
  const change = (event: Event) => {
    const target = event.target as HTMLSelectElement;
    if (target.matches?.("select[data-perf-repository]")) pick(target.value || null);
  };
  const pickRow = (event: Event) => {
    const row = (event.target as Element).closest<HTMLElement>("[data-perf-pick]")?.dataset
      .perfPick;
    if (row) pick(row);
  };
  const pickRange = (event: Event) => {
    const choice = (event.target as Element).closest<HTMLElement>("[data-perf-range]")?.dataset
      .perfRange;
    if (!choice || !(choice in PERFORMANCE_RANGES) || choice === range) return;
    range = choice as PerformanceRange;
    void load();
  };
  return {
    mount(next: HTMLElement, nextEngine: string | null) {
      if (root === next && engine === nextEngine) return;
      root?.removeEventListener("click", pickRow);
      actions?.removeEventListener("click", pickRange);
      root?.removeEventListener("change", change);
      root = next;
      actions = document.querySelector("#settings-head-actions");
      engine = nextEngine;
      data = null;
      linearBudget = undefined;
      budgetFailed = false;
      generation++;
      const started = ++budgetGeneration;
      repository = new URL(window.location.href).searchParams.get("repository") || null;
      root.addEventListener("click", pickRow);
      actions?.addEventListener("click", pickRange);
      root.addEventListener("change", change);
      if (engine) {
        void load();
        void loadBudget(started);
      } else paint();
    },
  };
}
