import { OVERVIEW_API_PATH, parseOverviewResponse, type StatusLinearBudget } from "../contract";
import { linearBudgetText } from "./intake";
import { esc } from "./format";
import { routeHref } from "./route";
import { renderMarkup } from "./theme";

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
  "1h": { label: "1 h", ms: 60 * 60_000, step: "minute" },
  "24h": { label: "24 h", ms: 24 * 60 * 60_000, step: "hour" },
  "7d": { label: "7 d", ms: 7 * 24 * 60 * 60_000, step: "hour" },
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
  "job.wait",
  "job.depth",
  "job.oldest_age_ms",
  "outbox.wait",
  "outbox.depth",
  "outbox.oldest_age_ms",
];
const STAGES: { key: StageKey; label: string; color: string }[] = [
  { key: "queued", label: "Queued", color: "fill-state-awaiting bg-state-awaiting" },
  { key: "running", label: "Agent running", color: "fill-state-running bg-state-running" },
  { key: "verifying", label: "Closeout", color: "fill-state-recovering bg-state-recovering" },
  {
    key: "awaitingInput",
    label: "Waiting for a person",
    color: "fill-state-verifying bg-state-verifying",
  },
  { key: "mergeQueue", label: "Merge queue", color: "fill-state-ok bg-state-ok" },
];
const LEVEL_WORD: Record<Level, string> = { ok: "Good", warn: "Warning", bad: "Bad" };
const LEVEL_TEXT: Record<Level, string> = {
  ok: "text-state-ok",
  warn: "text-state-warn",
  bad: "text-state-failed",
};
const LEVEL_FILL: Record<Level, string> = {
  ok: "fill-state-ok",
  warn: "fill-state-warn",
  bad: "fill-state-failed",
};
const ICONS: Record<Level, string> = {
  ok: '<path d="M20 6 9 17l-5-5"></path>',
  warn: '<path d="m21.7 18-8-14a2 2 0 0 0-3.4 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.7-3Z"></path><path d="M12 9v4"></path><path d="M12 17h.01"></path>',
  bad: '<circle cx="12" cy="12" r="10"></circle><path d="m15 9-6 6"></path><path d="m9 9 6 6"></path>',
};

export const lagLevel = (ms: number): Level => (ms < 100 ? "ok" : ms <= 1_000 ? "warn" : "bad");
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

function icon(level: Level): string {
  return `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICONS[level]}</svg>`;
}

function status(level: Level | null): string {
  if (level === null) return '<span class="sub">—</span>';
  return `<span class="inline-flex items-center gap-1 ${LEVEL_TEXT[level]}">${icon(level)}${LEVEL_WORD[level]}</span>`;
}

function tile(
  name: string,
  value: number | null,
  shown: (v: number) => string,
  level: (v: number) => Level,
) {
  return `<div class="flex min-w-0 flex-col gap-1 rounded-base border border-border bg-secondary-background p-4" data-perf-tile><span class="sub">${name}</span><span class="font-mono text-2xl">${value === null ? "—" : shown(value)}</span>${status(value === null ? null : level(value))}</div>`;
}

function clockLabel(at: number, rangeMs: number): string {
  const iso = new Date(at).toISOString();
  return rangeMs > 24 * 60 * 60_000
    ? `${iso.slice(5, 10)} ${iso.slice(11, 16)}`
    : iso.slice(11, 16);
}

function lineChart(
  title: string,
  points: { at: number; v: number }[],
  data: Data,
  shown: (v: number) => string,
  {
    warnAt,
    top: shared,
    heading = "h3",
    height = 160,
  }: { warnAt?: number; top?: number; heading?: string; height?: number } = {},
): string {
  const top = shared || Math.max(...points.map((point) => point.v), warnAt ? warnAt * 1.2 : 0) || 1;
  const x = (at: number) => ((at - data.from) / (data.to - data.from)) * 600;
  const y = (v: number) => 150 - (v / top) * 140;
  const path = points
    .map((point) => `${x(point.at).toFixed(1)},${y(point.v).toFixed(1)}`)
    .join(" ");
  const marks = points
    .map(
      (point) =>
        `<circle cx="${x(point.at).toFixed(1)}" cy="${y(point.v).toFixed(1)}" r="6" class="fill-transparent"><title>${clockLabel(point.at, data.to - data.from)} UTC: ${shown(point.v)}</title></circle>`,
    )
    .join("");
  const warn =
    warnAt === undefined
      ? ""
      : `<line x1="0" x2="600" y1="${y(warnAt)}" y2="${y(warnAt)}" class="stroke-state-warn" stroke-width="1" stroke-dasharray="4 4" vector-effect="non-scaling-stroke"></line>`;
  const rows = points
    .map(
      (point) =>
        `<tr><td class="mono">${clockLabel(point.at, data.to - data.from)}</td><td class="mono">${shown(point.v)}</td></tr>`,
    )
    .join("");
  return `<figure class="col m-0" data-perf-chart><${heading}>${title}</${heading}><div class="between"><span class="sub mono">${shown(top)}</span>${warnAt === undefined ? "" : `<span class="sub">Dashed: warning at ${shown(warnAt)}</span>`}</div><svg viewBox="0 0 600 160" width="100%" height="${height}" preserveAspectRatio="none" class="overflow-visible"><line x1="0" x2="600" y1="150" y2="150" class="stroke-border" stroke-width="1" vector-effect="non-scaling-stroke"></line>${warn}<polyline points="${path}" fill="none" class="stroke-foreground" stroke-width="2" stroke-linejoin="round" vector-effect="non-scaling-stroke"></polyline>${marks}</svg><div class="between"><span class="sub mono">${clockLabel(data.from, data.to - data.from)}</span><span class="sub mono">${clockLabel(data.to, data.to - data.from)} UTC</span></div><details><summary>Table view</summary><div class="overflow-x-auto [&_td]:[overflow-wrap:normal]"><table class="run-table"><thead><tr><th>Time (UTC)</th><th>${title}</th></tr></thead><tbody>${rows}</tbody></table></div></details></figure>`;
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

function bar(value: number, top: number, level: Level | null): string {
  const width = top > 0 ? Math.max(1, (value / top) * 100) : 0;
  return `<svg viewBox="0 0 100 8" width="100%" height="8" preserveAspectRatio="none" class="min-w-16"><rect x="0" y="0" width="${width.toFixed(1)}" height="8" rx="2" class="${level ? LEVEL_FILL[level] : "fill-muted-foreground"}"></rect></svg>`;
}

function table(head: string[], rows: string[][], rowAttrs: string[] = []): string {
  return `<div class="overflow-x-auto [&_td]:[overflow-wrap:normal] [&_th]:whitespace-nowrap"><table class="run-table"><thead><tr>${head.map((cell) => `<th>${cell}</th>`).join("")}</tr></thead><tbody>${rows.map((row, index) => `<tr${rowAttrs[index] ?? ""}>${row.map((cell) => `<td>${cell}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
}

function section(id: string, title: string, body: string, note = false): string {
  return `<section class="overview-section" aria-labelledby="perf-${id}" data-perf-section="${id}"><h2 id="perf-${id}">${title}</h2>${note ? '<p class="sub" data-perf-workspace-note>For the whole workspace</p>' : ""}${body}</section>`;
}

const maybeMs = (ms: number | null | undefined) =>
  `<span class="mono">${ms == null ? "—" : formatMs(ms)}</span>`;

function hasCloseoutEpisodes(latency: CloseoutLatency | undefined): latency is CloseoutLatency {
  return latency !== undefined && (latency.count > 0 || latency.open.length > 0);
}

function closeoutLatencyTable(latency: CloseoutLatency): string {
  const oldest = latency.open.reduce((age, episode) => Math.max(age, episode.ageMs), 0);
  return `<h3>Turn end to Closeout acceptance</h3>${table(
    ["Accepted", "p50", "p95", "Open", "Oldest open"],
    [
      [
        String(latency.count),
        latency.p50Ms === null ? "—" : formatMs(latency.p50Ms),
        latency.p95Ms === null ? "—" : formatMs(latency.p95Ms),
        String(latency.open.length),
        latency.open.length === 0 ? "—" : formatMs(oldest),
      ],
    ],
  )}`;
}

function repositoryTable(repositories: Repository[]): string {
  const rows = repositories.map((row) => [
    `<button class="btn sm min-h-11 mono" type="button" data-perf-pick="${esc(row.repository)}">${esc(row.repository)}</button>`,
    `<span class="mono">${row.issues}</span>`,
    `<span class="mono">${row.merged}</span>`,
    maybeMs(row.medianTotalMs),
    maybeMs(row.medianStagesMs.verifying),
    `<span class="mono">${row.avgCloseoutRounds === null ? "—" : row.avgCloseoutRounds.toFixed(1)}</span>`,
    `<span class="mono whitespace-nowrap">${row.checkFailures} of ${row.checkRuns} runs</span>`,
    maybeMs(row.medianWaitingForPersonMs),
    row.slowestCheck
      ? `<span class="mono">${esc(row.slowestCheck.checkId)} ${formatMs(row.slowestCheck.medianMs)}</span>`
      : "—",
  ]);
  return section(
    "repositories",
    "By repository",
    table(
      [
        "Repository",
        "Issues",
        "Merged",
        "Median total",
        "Median Closeout",
        "Closeout rounds",
        "Check failures",
        "Waiting for a person",
        "Slowest check",
      ],
      rows,
      repositories.map((row) => ` data-perf-repository="${esc(row.repository)}"`),
    ),
  );
}

function callRows(series: Series[], label: string, top = 15): string[][] {
  const rows = [...groups(series, label)].map(([name, entries]) => {
    const all = combine(entries);
    const failed = combine(
      entries.filter((entry) => !/^[23]xx$/.test(entry.labels.status_class ?? "")),
    );
    return { name, ...all, errors: all.count > 0 ? (failed.count / all.count) * 100 : 0 };
  });
  rows.sort((a, b) => (b.p95 ?? 0) - (a.p95 ?? 0) || a.name.localeCompare(b.name));
  const highest = Math.max(0, ...rows.map((row) => row.p95 ?? 0));
  return rows
    .slice(0, top)
    .map((row) => [
      `<span class="mono">${esc(row.name)}</span>`,
      `<span class="mono">${row.count}</span>`,
      `<span class="mono">${row.p95 === null ? "—" : formatMs(row.p95)}</span>`,
      row.p95 === null ? "" : bar(row.p95, highest, apiLevel(row.p95)),
      `<span class="mono">${row.errors.toFixed(1)}%</span>`,
    ]);
}

function stageBar(medians: { key: StageKey; label: string; color: string; ms: number }[]): string {
  const total = sum(medians.map((stage) => stage.ms));
  if (total <= 0) return "";
  let left = 0;
  const rects = medians
    .filter((stage) => stage.ms > 0)
    .map((stage) => {
      const width = (stage.ms / total) * 1000;
      const rect = `<rect x="${left.toFixed(1)}" y="0" width="${Math.max(0, width - 2).toFixed(1)}" height="24" rx="4" class="${stage.color}"><title>${stage.label}: ${formatMs(stage.ms)}</title></rect>`;
      left += width;
      return rect;
    })
    .join("");
  const legend = medians
    .map(
      (stage) =>
        `<li class="inline-flex items-center gap-2"><span class="inline-block size-3 rounded-sm ${stage.color}"></span>${stage.label} <span class="mono">${formatMs(stage.ms)}</span></li>`,
    )
    .join("");
  return `<svg viewBox="0 0 1000 24" width="100%" height="24" preserveAspectRatio="none">${rects}</svg><ul class="flex list-none flex-wrap gap-x-4 gap-y-1 p-0" aria-label="Median time per stage">${legend}</ul>`;
}

export function renderPerformance(view: {
  range: PerformanceRange;
  data: Data | null;
  loading: boolean;
  error: string | null;
  repository?: string | null;
  repositories?: string[];
  linearBudget?: StatusLinearBudget | null;
}): string {
  const picked = view.repository ?? null;
  const names = [...new Set([...(view.repositories ?? []), ...(picked ? [picked] : [])])].sort();
  const repositoryPicker = `<label class="sr-only" for="perf-repository">Repository</label><select id="perf-repository" class="min-h-11" data-perf-repository${view.loading ? " disabled" : ""}><option value=""${picked ? "" : " selected"}>All repositories</option>${names.map((name) => `<option value="${esc(name)}"${name === picked ? " selected" : ""}>${esc(name)}</option>`).join("")}</select>`;
  const picker = `<nav class="segmented" aria-label="Time range">${Object.entries(
    PERFORMANCE_RANGES,
  )
    .map(
      ([id, range]) =>
        `<button class="btn${view.range === id ? " on" : ""}" type="button" data-perf-range="${id}" aria-pressed="${view.range === id}"${view.loading ? " disabled" : ""}>${range.label}</button>`,
    )
    .join("")}</nav>`;
  const head = `<div class="between"><div class="row">${picker}${repositoryPicker}</div>${view.loading ? '<span class="sub" role="status">Loading…</span>' : ""}</div>`;
  const budgetText = linearBudgetText(view.linearBudget);
  const budgetLine = budgetText ? `<p class="sub">Linear budget: ${esc(budgetText)}</p>` : "";
  const servicesSection = (body: string) =>
    section("services", "Linear, GitHub and the dashboard", body, picked !== null);
  const budgetOnly = budgetLine ? servicesSection(`<h3>Linear</h3>${budgetLine}`) : "";
  if (view.error)
    return `${head}<p class="settings-message err" role="alert">${esc(view.error)}</p>${budgetOnly}`;
  const data = view.data;
  if (!data) return head + budgetOnly;
  if (
    data.series.every((entry) => entry.points.length === 0) &&
    data.items.length === 0 &&
    data.checks.length === 0 &&
    !hasCloseoutEpisodes(data.closeoutLatency)
  )
    return `${head}<p class="sub" role="status" data-perf-empty>No data in this range</p>${budgetOnly}`;
  const stepMs = PERFORMANCE_RANGES[view.range].step === "minute" ? 60_000 : 3_600_000;
  const missing = new Set<string>();
  const when = (present: boolean, name: string, markup: () => string) => {
    if (!present) missing.add(name);
    return present ? markup() : "";
  };
  const lag = combine(named(data, "process.event_loop_lag"));
  const cpu = timeline(named(data, "process.cpu_percent"), (point) => point.gauge);
  const api = combine(
    named(data, "http.request").filter((entry) => entry.labels.route?.startsWith("/api/")),
  );
  const merged = data.items.filter((item) => item.state === "merged");
  const mergeMs = median(merged.map((item) => sum(Object.values(item.stagesMs))));
  const tileList = [
    when(lag.p95 !== null, "event-loop lag", () =>
      tile("Event-loop lag p95", lag.p95, formatMs, lagLevel),
    ),
    when(cpu.length > 0, "process CPU", () =>
      tile("Process CPU", sum(cpu.map((point) => point.v)) / cpu.length, percent, cpuLevel),
    ),
    when(api.p95 !== null, "dashboard API", () =>
      tile("Dashboard API p95", api.p95, formatMs, apiLevel),
    ),
    when(mergeMs !== null, "merged issues", () =>
      tile("Delegation to merge, median", mergeMs, formatMs, mergeLevel),
    ),
  ].join("");
  const tiles = tileList
    ? `<div class="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">${tileList}</div>`
    : "";

  const medians = STAGES.map((stage) => ({
    ...stage,
    ms: median(merged.map((item) => item.stagesMs[stage.key])) ?? 0,
  }));
  const slowChecks = data.checks
    .slice(0, 10)
    .map((check) => [
      `<span class="mono">${esc(check.checkId)}</span>`,
      `<span class="mono">${check.runs}</span>`,
      `<span class="mono whitespace-nowrap">${check.failures ?? 0} of ${check.runs}</span>`,
      `<span class="mono">${formatMs(check.medianMs)}</span>`,
      bar(check.medianMs, data.checks[0]!.medianMs, null),
      `<span class="mono">${formatMs(check.p95Ms)}</span>`,
      `<span class="mono">${check.waitedP95Ms === undefined ? "" : formatMs(check.waitedP95Ms)}</span>`,
      `<span class="mono">${check.timeouts}</span>`,
    ]);
  const slowItems = data.items
    .map((item) => ({ item, ms: sum(Object.values(item.stagesMs)) }))
    .sort((a, b) => b.ms - a.ms)
    .slice(0, 10)
    .map(({ item, ms }) => [
      `<a href="${esc(routeHref({ view: "issues", id: item.itemId }))}">${esc(item.identifier ?? item.itemId)}</a> ${esc(item.title ?? "")}`,
      `<span class="mono">${formatMs(ms)}</span>`,
    ]);
  const workBody = [
    hasCloseoutEpisodes(data.closeoutLatency) ? closeoutLatencyTable(data.closeoutLatency) : "",
    when(
      merged.length > 0,
      "merged issues",
      () =>
        `<h3>Median per stage, merged issues</h3>${stageBar(medians)}${table(
          ["Stage", "Median"],
          medians.map((stage) => [stage.label, `<span class="mono">${formatMs(stage.ms)}</span>`]),
        )}`,
    ),
    when(
      slowItems.length > 0,
      "issue timings",
      () => `<h3>Slowest issues</h3>${table(["Issue", "Total"], slowItems)}`,
    ),
    when(
      slowChecks.length > 0,
      "Closeout checks",
      () =>
        `<h3>Slowest Closeout checks</h3>${table(["Check", "Runs", "Failures", "Median", "", "p95", "Waited p95", "Timeouts"], slowChecks)}`,
    ),
  ].join("");
  const work = workBody
    ? section(
        "work",
        picked ? `Where an issue's time goes in ${esc(picked)}` : "Where an issue's time goes",
        workBody,
      )
    : "";

  const operations = [...groups(named(data, "host.operation"), "operation")]
    .map(([name, entries]) => ({ name, ...combine(entries) }))
    .sort((a, b) => (b.max ?? 0) - (a.max ?? 0))
    .slice(0, 10)
    .map((row) => [
      `<span class="mono">${esc(row.name)}</span>`,
      `<span class="mono">${row.max === null ? "—" : formatMs(row.max)}</span>`,
      `<span class="mono">${row.count}</span>`,
    ]);
  const memory = timeline(named(data, "process.rss_bytes"), (point) => point.gauge);
  const lagPoints = timeline(named(data, "process.event_loop_lag"), (point) => point.p95);
  const lagSummary = [
    lag.p95 === null ? "" : `Lag p95 ${formatMs(lag.p95)}`,
    lag.max === null ? "" : `max ${formatMs(lag.max)}`,
  ]
    .filter(Boolean)
    .join(", ");
  const responsivenessBody = [
    lagSummary ? `<p class="sub">${lagSummary}.</p>` : "",
    when(lagPoints.length > 0, "event-loop lag", () =>
      lineChart("Event-loop lag p95", lagPoints, data, formatMs, { warnAt: 100 }),
    ),
    when(cpu.length > 0, "process CPU", () => lineChart("Process CPU", cpu, data, percent)),
    when(memory.length > 0, "memory", () => lineChart("Memory (RSS)", memory, data, megabytes)),
    when(
      operations.length > 0,
      "blocking operations",
      () =>
        `<h3>What blocked the loop longest</h3>${table(["Operation", "Longest", "Times"], operations)}`,
    ),
  ].join("");
  const responsiveness = responsivenessBody
    ? section("responsiveness", "Responsiveness", responsivenessBody, picked !== null)
    : "";

  const queueRows = (["job", "outbox"] as const).flatMap((kind) => {
    const label = kind === "job" ? "queue" : "kind";
    const depth = groups(named(data, `${kind}.depth`), label);
    const oldest = groups(named(data, `${kind}.oldest_age_ms`), label);
    const waits = groups(named(data, `${kind}.wait`), label);
    return [...new Set([...depth.keys(), ...waits.keys()])].sort().map((name) => {
      const waiting = latestGauge(depth.get(name) ?? [], data, stepMs);
      const age = waiting > 0 ? latestGauge(oldest.get(name) ?? [], data, stepMs) : 0;
      const p95 = combine(waits.get(name) ?? []).p95;
      return [
        `<span class="mono">${kind === "job" ? "Job" : "Outbox"}: ${esc(name)}</span>`,
        `<span class="mono">${waiting}</span>`,
        `<span class="mono">${waiting > 0 ? formatMs(age) : "—"}</span>`,
        `<span class="mono">${p95 === null ? "—" : formatMs(p95)}</span>`,
        status(p95 === null ? null : waitLevel(p95)),
      ];
    });
  });
  const queues = when(queueRows.length > 0, "queues", () =>
    section(
      "queues",
      "Queues",
      table(["Queue", "Waiting now", "Oldest", "Wait p95", "State"], queueRows),
      picked !== null,
    ),
  );

  const lowest = (name: string) => timeline(named(data, name), (point) => point.gauge, Math.min);
  const remaining = (name: string) => {
    const points = lowest(name);
    return points.length ? String(Math.round(points.at(-1)!.v)) : null;
  };
  const callHead = ["Caller", "Calls", "p95", "", "Errors"];
  const service = (title: string, metric: string) => {
    const rows = callRows(named(data, `${metric}.call`), "caller");
    const currentBudget = metric === "linear" ? budgetLine : "";
    const left = currentBudget ? null : remaining(`${metric}.rate_remaining`);
    const budget = metric === "github" ? lowest("github.rate_remaining") : [];
    const callers =
      metric === "github" ? callerCounts(named(data, "github.call"), data, stepMs) : [];
    const peak = Math.max(0, ...callers.flatMap((entry) => entry.points.map((point) => point.v)));
    const per = stepMs === 60_000 ? "minute" : "hour";
    const perCaller = callers.length
      ? `<h3>GitHub requests per ${per}, by caller</h3><div class="grid grid-cols-2 gap-3 xl:grid-cols-3" data-perf-callers>${callers
          .map((entry) =>
            lineChart(esc(entry.caller), entry.points, data, (v) => String(Math.round(v)), {
              top: peak,
              heading: "h4",
              height: 96,
            }),
          )
          .join("")}</div>`
      : "";
    const parts =
      currentBudget +
      (left === null
        ? ""
        : `<p class="sub">Rate limit left: <span class="mono">${left}</span></p>`) +
      (budget.length
        ? lineChart("Lowest GitHub budget left", budget, data, (v) => String(Math.round(v)))
        : "") +
      perCaller +
      when(rows.length > 0, `${title} calls`, () => table(callHead, rows));
    if (left === null && !currentBudget) missing.add(`${title} rate limit`);
    return parts ? `<h3>${title}</h3>${parts}` : "";
  };
  const routes = callRows(named(data, "http.request"), "route");
  const servicesBody = [
    service("Linear", "linear"),
    service("GitHub", "github"),
    when(
      routes.length > 0,
      "dashboard routes",
      () => `<h3>Dashboard routes</h3>${table(["Route", "Requests", "p95", "", "Errors"], routes)}`,
    ),
  ].join("");
  const services = servicesBody ? servicesSection(servicesBody) : "";
  const repositoryRows = data.repositories ?? [];
  const byRepository = picked
    ? ""
    : when(repositoryRows.length > 0, "repositories", () => repositoryTable(repositoryRows));
  const unavailable = missing.size
    ? `<p class="sub" data-perf-unavailable>No data in this range for ${[...missing].join(", ")}.</p>`
    : "";
  return `${head}${tiles}${work}${byRepository}${responsiveness}${queues}${services}${unavailable}`;
}

export function createPerformance() {
  let root: HTMLElement | null = null;
  let engine: string | null = null;
  let range: PerformanceRange = "24h";
  let data: Data | null = null;
  let loading = false;
  let error: string | null = null;
  let generation = 0;
  let budgetGeneration = 0;
  let linearBudget: StatusLinearBudget | null = null;
  let repository: string | null = null;
  const known = new Set<string>();

  const paint = () => {
    if (root)
      renderMarkup(
        root,
        renderPerformance({
          range,
          data,
          loading,
          error,
          repository,
          repositories: [...known],
          linearBudget,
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
    if (body === null || started !== budgetGeneration) return;
    const parsed = parseOverviewResponse(body);
    if (parsed.ok) {
      linearBudget = parsed.response.linearBudget;
      paint();
    }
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
  const click = (event: Event) => {
    const row = (event.target as Element).closest<HTMLElement>("[data-perf-pick]")?.dataset
      .perfPick;
    if (row) return pick(row);
    const choice = (event.target as Element).closest<HTMLElement>("[data-perf-range]")?.dataset
      .perfRange;
    if (!choice || !(choice in PERFORMANCE_RANGES) || choice === range) return;
    range = choice as PerformanceRange;
    void load();
  };
  return {
    mount(next: HTMLElement, nextEngine: string | null) {
      if (root === next && engine === nextEngine) return;
      root?.removeEventListener("click", click);
      root?.removeEventListener("change", change);
      root = next;
      engine = nextEngine;
      data = null;
      linearBudget = null;
      generation++;
      const started = ++budgetGeneration;
      repository = new URL(window.location.href).searchParams.get("repository") || null;
      root.addEventListener("click", click);
      root.addEventListener("change", change);
      if (engine) {
        void load();
        void loadBudget(started);
      } else paint();
    },
  };
}
