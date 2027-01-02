import { shown } from "../../src/dashboard/test/place";
import type { Where } from "../../src/dashboard/src/work-place";
import { fullStatusFixture } from "../../src/dashboard/test/fixtures";
import { codeHost, gitHubSession } from "./code-host";
import { localSession, SCREEN_NOW, standaloneSession, statusApi, type Screen } from "./screen";

const HOUR = 3_600_000;
const MINUTE = 60_000;
const to = Date.parse(SCREEN_NOW);
const from = to - 24 * HOUR;
const hours = Array.from(
  { length: 25 },
  (_, hour) => Math.floor(to / HOUR) * HOUR - (24 - hour) * HOUR,
);

type Series = { name: string; labels: Record<string, string>; points: unknown[] };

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
const app = { connection: "app", resource: "core" };
const ok = { status_class: "2xx" };
const github = { ...app, ...ok };

function budgets(left: number): Series[] {
  return [
    series("code_host.rate_remaining", app, (hour) =>
      hour === 24 ? left : 4_900 - wave(hour, 1_900),
    ),
    series("code_host.rate_limit", app, () => 5_000),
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
    "tracker.call",
    { caller: "sessions", ...ok },
    () => 340,
    () => 24,
  ),
  series(
    "tracker.call",
    { caller: "poll", ...ok },
    () => 290,
    () => 12,
  ),
  series(
    "code_host.call",
    { caller: "checks", ...github },
    () => 520,
    (hour) => 20 + wave(hour, 90),
  ),
  series(
    "code_host.call",
    { caller: "merge", ...github },
    () => 640,
    (hour) => 6 + wave(hour + 3, 40),
  ),
  series(
    "code_host.call",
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

function issue(number: number, title: string, minutes: number[], where: Where = "merged") {
  const [queued, running, verifying, awaitingInput, mergeQueue] = minutes.map((n) => n * MINUTE);
  return {
    ...{ itemId: `ENG-${number}`, identifier: `ENG-${number}`, title, ...shown(where) },
    stagesMs: { queued, running, verifying, awaitingInput, mergeQueue },
  };
}

const items = [
  issue(142, "Move the billing webhooks to the new queue", [6, 94, 31, 48, 12]),
  issue(138, "Export the audit log as CSV", [4, 71, 26, 0, 18]),
  issue(151, "Show a warning before an invite link expires", [9, 62, 22, 14, 0], "agent"),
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

const LINEAR = {
  id: "issue-provider:linear",
  label: "Linear",
  version: "0.1.0",
  checkedAt: to - 120_000,
};
const GITHUB = {
  id: "code-host:github",
  label: "GitHub",
  version: "0.1.0",
  checkedAt: to - 120_000,
};
const TAILSCALE = {
  id: "network:tailscale",
  label: "Tailscale",
  version: "0.1.0",
  checkedAt: to - 3_600_000,
};
const PASSING = [
  { name: "git", ok: true, detail: "/usr/bin/git" },
  { name: "bun", ok: true, detail: "1.4.4" },
  { name: "home", ok: true, detail: "/home/paws/.paws" },
  { name: "repository", ok: true, detail: "acme/platform, acme/web" },
  { name: "public-url", ok: true, detail: "https://paws.example.com" },
  {
    name: "linear-client",
    label: "OAuth client",
    ok: true,
    detail: "OAuth client from settings",
    plugin: LINEAR,
  },
  {
    name: "linear-scopes",
    label: "Granted scopes",
    ok: true,
    detail: "read, write, app:assignable, app:mentionable",
    plugin: LINEAR,
  },
  {
    name: "linear-webhook",
    label: "Webhook signing secret",
    ok: true,
    detail: "secret configured (settings)",
    plugin: LINEAR,
  },
  {
    name: "github-app",
    label: "GitHub App",
    ok: true,
    detail: "app 123456",
    plugin: GITHUB,
  },
  {
    name: "tailscale-check",
    label: "Setup check",
    ok: true,
    detail: "The OAuth client works.",
    plugin: TAILSCALE,
  },
  {
    name: "tailscale-tag_owners",
    label: "Tag owners",
    ok: true,
    warn: true,
    detail: "tag:paws-runner has no owner in the tailnet policy.",
    plugin: TAILSCALE,
  },
];
const WEBHOOK_MISSING = {
  name: "github-webhook",
  label: "GitHub webhook",
  ok: false,
  detail: "no signed GitHub webhook delivery has arrived",
  fix: "Enable the GitHub App webhook at PAWS_PUBLIC_URL/webhooks/github with the webhook secret saved on the GitHub page in Workspace › Plugins and the Check runs, Check suites, Statuses, Pull requests, Pull request reviews, Pull request review comments, Issue comments and Merge groups events (docs/github-app.md).",
  plugin: GITHUB,
};

function api(metrics: Series[], times: Record<string, unknown>): Record<string, unknown> {
  return {
    ...statusApi(fullStatusFixture()),
    "/api/auth/session": gitHubSession,
    "/api/metrics": { step: "hour", from, to, series: metrics },
    "/api/metrics/stages": times,
    "/api/settings/doctor": { checks: PASSING },
  };
}

const path = "/workspace/health";
const ready = "[data-perf-section]";
const full = api(history, stages);
const show =
  (selector: string): Screen["act"] =>
  async (page) => {
    await page.evaluate(`document.querySelector('${selector}').scrollIntoView()`);
  };

export default [
  { name: "workspace-performance", path, ready, api: full, widths: [1440, 1024, 390] },
  {
    ...{ name: "workspace-performance-prerequisites", path, ready },
    widths: [1440, 390],
    api: { ...full, "/api/settings/doctor": { checks: [...PASSING, WEBHOOK_MISSING] } },
    act: async (page) => await page.locator("#doctor-checks summary").click(),
  },
  {
    ...{ name: "workspace-performance-local", path, ready },
    api: {
      ...full,
      "/api/auth/session": { ...localSession, codeHost },
      "/api/settings/doctor": {
        checks: [
          ...PASSING.slice(0, 3),
          { name: "workspace", ok: true, detail: "Paws" },
          ...PASSING.filter((passing) => passing.plugin === LINEAR),
          {
            name: "github",
            label: "GitHub",
            ok: true,
            note: true,
            detail:
              "not connected; connect it on the GitHub page in Workspace › Plugins if you use it",
            plugin: GITHUB,
          },
        ],
      },
    },
  },
  {
    ...{ name: "workspace-performance-checks", path, ready, api: full },
    act: show("[data-perf-reading]"),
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
    api: api([], { items: [], checks: [] }),
  },
  {
    ...{ name: "workspace-performance-no-code-host", path, ready },
    widths: [1440, 390],
    api: {
      ...api(
        history.filter((entry) => !entry.name.startsWith("code_host.")),
        stages,
      ),
      "/api/auth/session": { ...standaloneSession, codeHostMissing: true },
      "/api/settings/doctor": {
        checks: PASSING.filter((passing) => passing.plugin !== GITHUB),
      },
    },
  },
] satisfies Screen[];
