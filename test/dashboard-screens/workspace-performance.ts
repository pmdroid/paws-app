import { fullStatusFixture } from "../../src/dashboard/test/fixtures";
import { SCREEN_NOW, statusApi, type Screen } from "./screen";

const HOUR = 3_600_000;
const MINUTE = 60_000;
const to = Date.parse(SCREEN_NOW);
const from = to - 24 * HOUR;
const hours = Array.from(
  { length: 25 },
  (_, hour) => Math.floor(to / HOUR) * HOUR - (24 - hour) * HOUR,
);

type Series = { name: string; labels: Record<string, string>; points: unknown[] };

/** One point an hour. `value` is the p95 of a duration and the reading of a gauge. */
function series(
  name: string,
  labels: Record<string, string>,
  value: (hour: number) => number,
  count: (hour: number) => number = () => 60,
): Series {
  const points = hours.map((at, hour) => {
    const p95 = value(hour);
    const calls = Math.round(count(hour));
    return {
      ...{ at, count: calls, sum: p95 * calls * 0.6, max: p95 * 2, gauge: p95 },
      ...{ p50: p95 / 2, p95, p99: p95 * 1.4, atMostMs: null },
    };
  });
  return { name, labels, points };
}

const wave = (hour: number, size: number) => size * (1 + Math.sin(hour / 2.4)) * 0.5;
const app = { installation: "app", resource: "core" };
const ok = { status_class: "2xx" };
const github = { ...app, ...ok };

function budgets(left: number): Series[] {
  return [
    series("github.rate_remaining", app, (hour) =>
      hour === 24 ? left : 4_900 - wave(hour, 1_900),
    ),
    series("github.rate_limit", app, () => 5_000),
  ];
}

const history: Series[] = [
  ...budgets(4_812),
  series("process.event_loop_lag", {}, (hour) => (hour === 14 ? 164 : 24 + wave(hour, 30))),
  series("process.cpu_percent", {}, (hour) => 14 + wave(hour, 22)),
  series("process.rss_bytes", {}, (hour) => (310 + hour * 3 + wave(hour, 40)) * 1024 ** 2),
  series(
    "host.operation",
    { operation: "closeout.report" },
    () => 210,
    () => 3,
  ),
  series(
    "host.operation",
    { operation: "git.fetch" },
    () => 96,
    () => 11,
  ),
  series(
    "http.request",
    { route: "/api/issues", ...ok },
    () => 180,
    () => 210,
  ),
  series(
    "http.request",
    { route: "/api/overview", ...ok },
    () => 410,
    () => 180,
  ),
  series(
    "http.request",
    { route: "/api/merge-queue", ...ok },
    () => 120,
    () => 90,
  ),
  series(
    "linear.call",
    { caller: "sessions", ...ok },
    () => 340,
    () => 24,
  ),
  series(
    "linear.call",
    { caller: "poll", ...ok },
    () => 290,
    () => 12,
  ),
  series(
    "github.call",
    { caller: "checks", ...github },
    () => 520,
    (hour) => 20 + wave(hour, 90),
  ),
  series(
    "github.call",
    { caller: "merge", ...github },
    () => 640,
    (hour) => 6 + wave(hour + 3, 40),
  ),
  series(
    "github.call",
    { caller: "pulls", ...github },
    () => 380,
    (hour) => 10 + wave(hour + 5, 30),
  ),
  series("job.depth", { queue: "merge" }, () => 3),
  series("job.oldest_age_ms", { queue: "merge" }, () => 42_000),
  series("job.wait", { queue: "merge" }, () => 1_800),
  series("job.depth", { queue: "work" }, () => 0),
  series("job.wait", { queue: "work" }, () => 240),
  series("outbox.wait", { kind: "linear.comment" }, () => 120),
];

function issue(number: number, title: string, minutes: number[], state = "merged") {
  const [queued, running, verifying, awaitingInput, mergeQueue] = minutes.map((n) => n * MINUTE);
  return {
    ...{ itemId: `ENG-${number}`, identifier: `ENG-${number}`, title, state },
    stagesMs: { queued, running, verifying, awaitingInput, mergeQueue },
  };
}

const items = [
  issue(142, "Move the billing webhooks to the new queue", [6, 94, 31, 48, 12]),
  issue(138, "Export the audit log as CSV", [4, 71, 26, 0, 18]),
  issue(151, "Show a warning before an invite link expires", [9, 62, 22, 14, 0], "running"),
  issue(147, "Retry failed uploads with a longer wait", [3, 38, 17, 0, 9]),
  issue(149, "Fix the time zone on the weekly report", [2, 21, 12, 0, 7]),
];

const check = (
  checkId: string,
  [runs, failures, timeouts]: [number, number, number],
  [median, p95, waited]: [number, number, number],
) => ({
  ...{ checkId, runs, failures, timeouts, medianMs: median * 1000, p95Ms: p95 * 1000 },
  waitedP95Ms: waited * 1000,
});

const repository = (
  name: string,
  [merged, issues, failures, runs]: [number, number, number, number],
  [total, closeout, waiting]: [number, number, number],
) => ({
  ...{ repository: name, issues, merged, medianTotalMs: total * MINUTE },
  medianStagesMs: { verifying: closeout * MINUTE },
  ...{ medianWaitingForPersonMs: waiting * MINUTE, avgCloseoutRounds: 1.4, checkRuns: runs },
  ...{ checkFailures: failures, slowestCheck: { checkId: "test", medianMs: 6 * MINUTE } },
});

const stages = {
  items,
  checks: [
    check("test", [18, 3, 1], [372, 780, 95]),
    check("review", [16, 4, 0], [214, 405, 20]),
    check("typecheck", [18, 1, 0], [64, 88, 12]),
    check("lint", [18, 0, 0], [21, 34, 9]),
  ],
  repositories: [
    repository("acme/platform", [3, 4, 6, 52], [72, 24, 11]),
    repository("acme/web", [1, 1, 2, 18], [42, 12, 0]),
  ],
  closeoutLatency: {
    count: 9,
    p50Ms: 14 * MINUTE,
    p95Ms: 38 * MINUTE,
    open: [{ ageMs: 7 * MINUTE }],
  },
};

const budget = {
  ...{ requestsRemaining: 4_999, requestsLimit: 5_000 },
  ...{ resetAt: new Date(to + 25 * MINUTE).toISOString(), holdUntil: null as string | null },
};

function api(
  metrics: Series[],
  times: Record<string, unknown>,
  linearBudget: typeof budget | null = budget,
): Record<string, unknown> {
  return {
    ...statusApi({ ...fullStatusFixture(), linearBudget: linearBudget ?? undefined }),
    "/api/metrics": { step: "hour", from, to, series: metrics },
    "/api/metrics/stages": times,
  };
}

const path = "/workspace/performance";
const ready = "[data-perf-section]";
const full = api(history, stages);
const show =
  (selector: string): Screen["act"] =>
  async (page) => {
    await page.evaluate(`document.querySelector('${selector}').scrollIntoView()`);
  };

export default [
  { name: "workspace-performance", path, ready, api: full },
  {
    ...{ name: "workspace-performance-checks", path, ready, api: full },
    act: show('[aria-label="Slowest issues"]'),
  },
  {
    ...{ name: "workspace-performance-event-loop", path, ready, api: full },
    act: show('[data-perf-section="responsiveness"]'),
  },
  {
    ...{ name: "workspace-performance-calls", path, ready, api: full },
    act: show('[data-perf-section="calls"]'),
  },
  {
    // The state in the mockup: both budgets and two issues, and no other measurement yet.
    ...{ name: "workspace-performance-new", path, ready },
    api: api(
      budgets(4_812).map((entry) => ({ ...entry, points: entry.points.slice(-1) })),
      {
        items: [
          issue(1, "Add a health check to the API", [0.2, 0.6, 0.2, 0, 0]),
          issue(2, "Link the changelog from the footer", [0.2, 0.6, 0.2, 0, 0]),
        ].map((item) => ({ ...item, state: "running" })),
        checks: [],
      },
    ),
  },
  {
    ...{ name: "workspace-performance-empty", path, ready },
    api: api([], { items: [], checks: [] }, null),
  },
  {
    ...{ name: "workspace-performance-hold", path, ready },
    api: api(history, stages, {
      ...{ ...budget, requestsRemaining: 140 },
      holdUntil: new Date(to + 12 * MINUTE).toISOString(),
    }),
  },
] satisfies Screen[];
