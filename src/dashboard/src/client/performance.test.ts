import { fullStatusFixture, overviewOf } from "../../test/fixtures";
import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { apiLevel, createPerformance, formatMs, lagLevel, renderPerformance } from "./performance";
import { settleReactWork } from "./settle-react";
import { unmountReactRoots } from "./react-roots";

const point = (at: number, p95: number, gauge: number | null = null) => ({
  ...{ at, count: 10, sum: p95 * 10, max: p95 * 2, gauge, p50: p95, p95, p99: p95 },
  atMostMs: null,
});

function mountPage(window: Window): HTMLElement {
  window.document.body.innerHTML = '<div id="settings-head-actions"></div><div id="page"></div>';
  return window.document.querySelector("#page") as unknown as HTMLElement;
}

const cells = (row: Element) => [...row.querySelectorAll("td")].map((cell) => cell.textContent);

test("renders every section from fixture data, refetches on a new range and shows an empty range", async () => {
  const window = new Window({ url: "http://127.0.0.1:8787/dashboard/workspace/performance" });
  const globals = ["window", "document", "Element", "HTMLElement", "Event"] as const;
  const saved = globals.map((name) => globalThis[name]);
  const realFetch = globalThis.fetch;
  const calls: URL[] = [];
  const now = Date.now();
  try {
    for (const name of globals)
      (globalThis as Record<string, unknown>)[name] =
        name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
    globalThis.fetch = (async (url: URL | string) => {
      const target = new URL(String(url));
      if (target.pathname === "/api/overview") {
        const fixture = fullStatusFixture();
        fixture.linearBudget = {
          requestsRemaining: 4999,
          requestsLimit: 5000,
          resetAt: null,
          holdUntil: null,
        };
        return Response.json(overviewOf(fixture));
      }
      calls.push(target);
      const empty =
        target.searchParams.get("step") === "minute" ||
        Number(target.searchParams.get("from")) > now - 2 * 3_600_000;
      if (target.pathname === "/api/metrics/stages")
        return Response.json({
          items: empty
            ? []
            : [
                {
                  ...{ itemId: "i1", identifier: "PAS-1", title: "Slow one", state: "merged" },
                  stagesMs: {
                    queued: 60_000,
                    running: 600_000,
                    verifying: 300_000,
                    awaitingInput: 0,
                    mergeQueue: 120_000,
                  },
                },
              ],
          checks: empty
            ? []
            : [
                {
                  ...{ checkId: "test", runs: 3, timeouts: 0 },
                  ...{ medianMs: 90_000, p95Ms: 120_000, waitedP95Ms: 600_000 },
                },
              ],
        });
      const series = (name: string, labels: Record<string, string>, value: number) => ({
        name,
        labels,
        points: [point(now - 7_200_000, value, value), point(now - 3_600_000, value, value)],
      });
      return Response.json({
        step: "hour",
        from: now - 86_400_000,
        to: now,
        series: empty
          ? []
          : [
              series("process.event_loop_lag", {}, 40),
              series("process.cpu_percent", {}, 12),
              series("process.rss_bytes", {}, 300 * 1024 ** 2),
              series("host.operation", { operation: "closeout.report" }, 250),
              series("http.request", { route: "/api/issues", status_class: "2xx" }, 120),
              series("linear.call", { caller: "poll", status_class: "2xx" }, 400),
              series("github.call", { caller: "pulls", status_class: "5xx" }, 900),
              series("github.rate_remaining", { installation: "1", resource: "core" }, 4_100),
              series("github.rate_limit", { installation: "1", resource: "core" }, 5_000),
              series("job.depth", { queue: "merge" }, 2),
              series("job.oldest_age_ms", { queue: "merge" }, 30_000),
              series("job.wait", { queue: "merge" }, 500),
            ],
      });
    }) as typeof fetch;
    const root = mountPage(window);
    createPerformance().mount(root, "http://127.0.0.1:8787");
    await settleReactWork();

    expect(calls.map((call) => call.pathname).sort()).toEqual([
      "/api/metrics",
      "/api/metrics/stages",
    ]);
    expect(calls[0]!.searchParams.get("step")).toBe("hour");
    const sections = () =>
      [...root.querySelectorAll("[data-perf-section]")].map((node) => [
        node.getAttribute("data-perf-section"),
        node.querySelector("h2")?.textContent,
      ]);
    expect(sections()).toEqual([
      ["services", "Linear, GitHub and the dashboard"],
      ["work", "Where an issue's time goes"],
      ["responsiveness", "Event loop, queues, CPU"],
      ["calls", "Calls and routes"],
    ]);
    const linear = root.querySelector('[data-perf-budget="linear"]')!;
    expect(linear.textContent).toContain("Linear request budget");
    expect(linear.textContent).toContain("This hour4,999 of 5,000 left");
    expect(linear.textContent).toContain("No hold active");
    const github = root.querySelector('[data-perf-budget="github"]')!;
    expect(github.textContent).toContain("This hour4,100 of 5,000 left");
    expect(github.querySelector(".settings-usage-fill")?.getAttribute("width")).toBe("18.00");
    expect(
      [...root.querySelectorAll("[data-perf-reading]")].map((node) => node.textContent),
    ).toEqual(["Good18 min", "Good120 ms p95"]);
    const charts = [...root.querySelectorAll("[data-perf-chart]")];
    expect(charts.map((chart) => chart.querySelector("strong")?.textContent)).toEqual([
      "40 ms p95, 80 ms max",
      "12% average",
      "300 MB",
      "20",
      "4,100",
    ]);
    expect(charts.every((chart) => chart.querySelector("details[id] table"))).toBe(true);
    expect(charts[0]!.querySelector('svg[role="img"]')?.getAttribute("aria-label")).toBe(
      "Event-loop lag: 40 ms p95, 80 ms max",
    );
    const work = root.querySelector('[data-perf-section="work"]')!;
    expect(work.textContent).toContain("Waiting for a person0 ms");
    const checkRow = [...work.querySelectorAll("tr")].find((row) =>
      row.textContent?.startsWith("test"),
    );
    expect(cells(checkRow!)).toEqual(["test", "2 min", "2 min", "10 min", "0 of 3", "0"]);
    const table = (label: string) =>
      [...root.querySelectorAll(`[aria-label="${label}"] tbody tr`)].map(cells);
    expect(table("Slowest issues")).toEqual([["PAS-1", "Slow one", "18 min"]]);
    expect(table("Queues")).toEqual([["Job: merge", "2", "30.0 s", "500 ms", "Good"]]);
    expect(table("What blocked the loop longest")).toEqual([["closeout.report", "20", "500 ms"]]);
    expect(table("GitHub calls")).toEqual([["pulls", "20", "100.0%", "900 ms"]]);
    expect(root.querySelector('a[href$="/issues/i1"]')?.textContent).toBe("PAS-1");
    expect(root.querySelector("[data-perf-unavailable]")).toBeNull();
    expect(root.querySelector("select[data-perf-repository]")).toBeNull();

    const tab = (range: string) =>
      window.document.querySelector(
        `#settings-head-actions [data-perf-range="${range}"]`,
      ) as unknown as HTMLElement;
    expect(tab("24h").getAttribute("aria-pressed")).toBe("true");
    tab("1h").focus();
    tab("1h").click();
    await settleReactWork();
    expect(calls.length).toBe(4);
    expect(calls[2]!.searchParams.get("step")).toBe("minute");
    expect(tab("1h").getAttribute("aria-pressed")).toBe("true");
    expect(window.document.activeElement?.id).toBe("perf-range-1h");
    expect(sections().map(([id]) => id)).toEqual(["services", "work"]);
    expect(root.querySelector('[data-perf-budget="linear"]')?.textContent).toContain(
      "4,999 of 5,000 left",
    );
    expect(root.querySelector('[data-perf-budget="github"]')?.textContent).toContain(
      "Shown once Paws has called GitHub in this range.",
    );
    expect(root.textContent).toContain("No issues in this range.");
    expect(root.querySelector("[data-perf-unavailable]")?.textContent).toContain(
      "Shown as sparklines once data exists.",
    );
  } finally {
    await unmountReactRoots();
    globalThis.fetch = realFetch;
    globals.forEach((name, index) => {
      (globalThis as Record<string, unknown>)[name] = saved[index];
    });
    await window.happyDOM.close();
  }
});

test("labels thresholds and durations", () => {
  expect([lagLevel(99), lagLevel(100), lagLevel(1_001)]).toEqual(["ok", "warn", "bad"]);
  expect([apiLevel(299), apiLevel(2_000), apiLevel(2_001)]).toEqual(["ok", "warn", "bad"]);
  expect([formatMs(42), formatMs(1_500), formatMs(600_000), formatMs(7_200_000)]).toEqual([
    "42 ms",
    "1.5 s",
    "10 min",
    "2.0 h",
  ]);
});

test("breaks the work down by repository and picks one repository", async () => {
  const window = new Window({ url: "http://127.0.0.1:8787/dashboard/workspace/performance" });
  const globals = ["window", "document", "Element", "HTMLElement", "Event"];
  const saved = globals.map((name) => (globalThis as Record<string, unknown>)[name]);
  const realFetch = globalThis.fetch;
  const stages: URL[] = [];
  const now = Date.now();
  const repository = (name: string, failures: number) => ({
    ...{ repository: name, issues: 4, merged: 2, medianTotalMs: 7_200_000 },
    medianStagesMs: { verifying: 600_000 },
    ...{ medianWaitingForPersonMs: 60_000, avgCloseoutRounds: 1.5, checkRuns: 8 },
    ...{ checkFailures: failures, slowestCheck: { checkId: "test", medianMs: 90_000 } },
  });
  try {
    for (const name of globals)
      (globalThis as Record<string, unknown>)[name] =
        name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
    globalThis.fetch = (async (url: URL | string) => {
      const target = new URL(String(url));
      if (target.pathname === "/api/overview") return new Response(null, { status: 404 });
      if (target.pathname !== "/api/metrics/stages")
        return Response.json({
          ...{ step: "hour", from: now - 86_400_000, to: now },
          series: [
            { name: "process.cpu_percent", labels: {}, points: [point(now - 3_600_000, 9, 9)] },
            { name: "job.wait", labels: { queue: "merge" }, points: [point(now - 3_600_000, 5)] },
            {
              ...{ name: "linear.call", labels: { caller: "poll", status_class: "2xx" } },
              points: [point(now - 3_600_000, 300)],
            },
          ],
        });
      stages.push(target);
      const picked = target.searchParams.get("repository");
      return Response.json({
        items: [],
        checks: [
          { checkId: "test", runs: 3, failures: 1, timeouts: 0, medianMs: 90_000, p95Ms: 1 },
        ],
        repositories: picked
          ? [repository(picked, 2)]
          : [repository("acme/api", 2), repository("acme/web", 0)],
      });
    }) as typeof fetch;
    const root = mountPage(window);
    createPerformance().mount(root, "http://127.0.0.1:8787");
    await settleReactWork();

    expect(stages[0]!.searchParams.has("repository")).toBe(false);
    const rows = [...root.querySelectorAll("tr[data-perf-repository]")];
    expect(rows.map((row) => row.getAttribute("data-perf-repository"))).toEqual([
      "acme/api",
      "acme/web",
    ]);
    expect(cells(rows[0]!)).toEqual([
      ...["acme/api", "2 of 4", "2.0 h", "10 min", "1.5", "1 min", "2 of 8", "test 2 min"],
    ]);
    const checks = [...root.querySelectorAll('[data-perf-section="work"] tr')];
    expect(checks.find((row) => row.textContent?.includes("1 of 3"))).toBeDefined();
    expect(root.textContent).toContain("The Linear budget could not be read. Reload to try again.");
    expect(
      [...root.querySelectorAll("select[data-perf-repository] option")].map((o) => o.textContent),
    ).toEqual(["All repositories", "acme/api", "acme/web"]);

    (root.querySelector('[data-perf-pick="acme/api"]') as unknown as { click(): void }).click();
    await settleReactWork();
    expect(stages.at(-1)!.searchParams.get("repository")).toBe("acme/api");
    expect(new URL(window.location.href).searchParams.get("repository")).toBe("acme/api");
    expect(root.querySelector("tr[data-perf-repository]")).toBeNull();
    const select = root.querySelector<HTMLSelectElement>("select[data-perf-repository]")!;
    expect(select.value).toBe("acme/api");
    expect(root.querySelector("#perf-repository-hint")?.textContent).toBe(
      "Applies to the times below. The other sections cover the whole workspace.",
    );

    createPerformance().mount(
      window.document.createElement("div") as unknown as HTMLElement,
      "http://127.0.0.1:8787",
    );
    await settleReactWork();
    expect(stages.at(-1)!.searchParams.get("repository")).toBe("acme/api");
  } finally {
    await unmountReactRoots();
    globalThis.fetch = realFetch;
    globals.forEach((name, index) => {
      (globalThis as Record<string, unknown>)[name] = saved[index];
    });
    await window.happyDOM.close();
  }
});

test("leads a partial range with its slow issues and lists what has no data once", async () => {
  const window = new Window({ url: "http://127.0.0.1:8787/dashboard/workspace/performance" });
  const globals = ["window", "document", "Element", "HTMLElement", "Event"];
  const saved = globals.map((name) => (globalThis as Record<string, unknown>)[name]);
  const realFetch = globalThis.fetch;
  const now = Date.now();
  const stagesMs = (scale: number) => ({
    ...{ queued: 60_000 * scale, running: 600_000 * scale, verifying: 0 },
    ...{ awaitingInput: 0, mergeQueue: 0 },
  });
  try {
    for (const name of globals)
      (globalThis as Record<string, unknown>)[name] =
        name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
    globalThis.fetch = (async (url: URL | string) =>
      new URL(String(url)).pathname === "/api/overview"
        ? new Response(null, { status: 404 })
        : new URL(String(url)).pathname === "/api/metrics/stages"
          ? Response.json({
              items: [1, 2, 3, 4].map((scale) => ({
                ...{ itemId: `i${scale}`, identifier: `PAS-${scale}`, title: `Item ${scale}` },
                ...{ state: "running", stagesMs: stagesMs(scale) },
              })),
              checks: [],
            })
          : Response.json({
              step: "hour",
              from: now - 86_400_000,
              to: now,
              series: [],
            })) as typeof fetch;
    const root = mountPage(window);
    createPerformance().mount(root, "http://127.0.0.1:8787");
    await settleReactWork();

    expect(
      [...root.querySelectorAll("[data-perf-section]")].map((node) =>
        node.getAttribute("data-perf-section"),
      ),
    ).toEqual(["services", "work"]);
    expect(
      [...root.querySelectorAll('[data-perf-section="work"] a')].map((a) => a.textContent),
    ).toEqual(["PAS-4", "PAS-3", "PAS-2", "PAS-1"]);
    expect(root.textContent).not.toContain("Delegation to merge");
    expect(root.querySelectorAll("[data-perf-chart]").length).toBe(0);
    expect(root.querySelectorAll("[data-perf-unavailable]").length).toBe(1);
    expect(root.querySelector("[data-perf-unavailable] .ds-hint")?.textContent).toBe(
      "No data in this range for event-loop lag, process CPU, memory, blocking operations, queues, dashboard API, Linear calls, GitHub calls, dashboard routes, merged issues and Closeout checks.",
    );
  } finally {
    await unmountReactRoots();
    globalThis.fetch = realFetch;
    globals.forEach((name, index) => {
      (globalThis as Record<string, unknown>)[name] = saved[index];
    });
    await window.happyDOM.close();
  }
});

test("charts GitHub requests per minute for each caller on one scale beside the budget", async () => {
  const window = new Window();
  try {
    const to = Date.UTC(2026, 10, 30, 7, 0, 30);
    const from = to - 3_600_000;
    const minute = (offset: number) => Math.floor(to / 60_000) * 60_000 - offset * 60_000;
    const calls = (labels: Record<string, string>, counts: [number, number][]) => ({
      name: "github.call",
      labels: { installation: "171413222", resource: "core", status_class: "2xx", ...labels },
      points: counts.map(([offset, count]) => ({ ...point(minute(offset), 100), count })),
    });
    const html = renderPerformance({
      range: "1h",
      loading: false,
      error: null,
      data: {
        ...{ from, to, items: [], checks: [] },
        series: [
          calls({ caller: "merge" }, [
            [3, 40],
            [2, 60],
          ]),
          calls({ caller: "merge", status_class: "4xx" }, [[2, 20]]),
          calls({ caller: "ci-recheck" }, [[2, 30]]),
          calls({ caller: "checks" }, [[1, 9]]),
          calls({ caller: "release" }, [[1, 5]]),
          calls({ caller: "<b>pulls</b>" }, [[1, 4]]),
          calls({ caller: "graphql" }, [[0, 3]]),
          calls({ caller: "pulls.merge" }, [[0, 2]]),
          {
            name: "github.rate_remaining",
            labels: { installation: "171413222", resource: "core" },
            points: [point(minute(3), 0, 400), point(minute(2), 0, 300)],
          },
        ],
      },
    });
    const root = window.document.createElement("div");
    root.innerHTML = html;
    const section = root.querySelector('[data-perf-section="calls"]')!;
    expect(section.textContent).toContain(
      "Requests per minute. Every line uses the same scale, up to 80.",
    );
    expect(root.querySelector('[data-perf-budget="github"]')?.textContent).toContain(
      "This hour: 300 left",
    );
    const charts = [...section.querySelectorAll("[data-perf-callers] [data-perf-chart]")];
    expect(
      charts.map((chart) => [
        chart.querySelector(".settings-perf-id")?.textContent,
        chart.querySelector("strong")?.textContent,
      ]),
    ).toEqual([
      ["merge", "120"],
      ["ci-recheck", "30"],
      ["checks", "9"],
      ["release", "5"],
      ["<b>pulls</b>", "4"],
      ["Other callers (2)", "5"],
    ]);
    expect(section.querySelector("[data-perf-callers] b")).toBeNull();
    const rows = (index: number) =>
      [...charts[index]!.querySelectorAll("tbody tr")].map((row) =>
        [...row.querySelectorAll("td")].map((cell) => cell.textContent).join(" "),
      );
    expect(rows(0).length).toBe(61);
    expect(rows(0).slice(-4)).toEqual(["06:57 40", "06:58 80", "06:59 0", "07:00 0"]);
    expect(rows(5).slice(-2)).toEqual(["06:59 0", "07:00 5"]);
    expect(charts[0]!.querySelectorAll("circle title")[58]?.textContent).toBe("06:58 UTC: 80");
  } finally {
    await window.happyDOM.close();
  }
});

test("shows the Linear hold, a low budget and the tightest current GitHub budget", async () => {
  const window = new Window();
  try {
    const to = Date.now();
    const gauge = (name: string, resource: string, at: number, value: number) => ({
      name,
      labels: { installation: "1", resource },
      points: [point(at, 0, value)],
    });
    const root = window.document.createElement("div");
    const paint = (holdUntil: string | null, requestsRemaining: number | null) => {
      root.innerHTML = renderPerformance({
        ...{ range: "24h", loading: false, error: null },
        data: {
          ...{ from: to - 86_400_000, to, items: [], checks: [] },
          series: [
            gauge("github.rate_remaining", "core", to - 60_000, 4_000),
            gauge("github.rate_limit", "core", to - 60_000, 5_000),
            gauge("github.rate_remaining", "graphql", to - 60_000, 1_000),
            gauge("github.rate_limit", "graphql", to - 60_000, 5_000),
            gauge("github.rate_remaining", "old", to - 80_000_000, 1),
            gauge("github.rate_limit", "old", to - 80_000_000, 5_000),
          ],
        },
        linearBudget: { requestsRemaining, requestsLimit: 5_000, resetAt: null, holdUntil },
      });
      return root.querySelector('[data-perf-budget="linear"]')?.textContent;
    };
    const until = new Date(to + 600_000).toISOString();
    expect(paint(until, 0)).toContain(`On hold until ${until.slice(11, 16)} UTC`);
    expect(paint(until, 0)).not.toContain("No hold active");
    expect(paint(until, null)).toContain("On hold until");
    expect(paint(null, 400)).toContain("Running lowNo hold active");
    const github = root.querySelector('[data-perf-budget="github"]')?.textContent;
    expect(github).toContain("This hour1,000 of 5,000 left");
    expect(github).toContain("The lowest of 2 budgets GitHub reports.");
    const seen = to - 80_000_000;
    root.innerHTML = renderPerformance({
      ...{ range: "24h", loading: false, error: null, linearBudget: null },
      data: {
        ...{ from: to - 86_400_000, to, items: [], checks: [] },
        series: [
          gauge("github.rate_remaining", "core", seen, 3_000),
          gauge("github.rate_limit", "core", seen, 5_000),
        ],
      },
    });
    expect(root.querySelector('[data-perf-budget="github"]')?.textContent).toContain(
      `Last seen ${new Date(seen).toISOString().slice(11, 16)} UTC3,000 of 5,000 left`,
    );
    expect(root.querySelector('[data-perf-budget="linear"]')?.textContent).toContain(
      "Shown once Paws has called Linear.",
    );
  } finally {
    await window.happyDOM.close();
  }
});
