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
              series("github.rate_remaining", {}, 4_100),
              series("job.depth", { queue: "merge" }, 2),
              series("job.oldest_age_ms", { queue: "merge" }, 30_000),
              series("job.wait", { queue: "merge" }, 500),
            ],
      });
    }) as typeof fetch;
    const root = window.document.createElement("div") as unknown as HTMLElement;
    window.document.body.appendChild(root as never);
    createPerformance().mount(root, "http://127.0.0.1:8787");
    await settleReactWork();

    expect(calls.map((call) => call.pathname).sort()).toEqual([
      "/api/metrics",
      "/api/metrics/stages",
    ]);
    expect(calls[0]!.searchParams.get("step")).toBe("hour");
    for (const name of ["work", "responsiveness", "queues", "services"])
      expect(root.querySelector(`[data-perf-section="${name}"]`)).not.toBeNull();
    expect(root.querySelector('[data-perf-section="services"]')?.textContent).toContain(
      "Linear budget: 4999 of 5000 requests left this hour",
    );
    expect(root.querySelectorAll("[data-perf-tile]").length).toBe(4);
    expect(root.querySelectorAll("[data-perf-chart]").length).toBe(5);
    expect(root.querySelectorAll("[data-perf-chart] details").length).toBe(5);
    expect(root.querySelector("[data-perf-callers] h4")?.textContent).toBe("pulls");
    const stageRows = [...root.querySelectorAll('[data-perf-section="work"] tr')];
    expect(stageRows.find((row) => row.textContent?.startsWith("Waiting"))?.textContent).toBe(
      "Waiting for a person0 ms",
    );
    expect(root.querySelector('[data-perf-section="responsiveness"] p')?.textContent).toBe(
      "Lag p95 40 ms, max 80 ms.",
    );
    expect(root.querySelector("[data-perf-unavailable]")?.textContent).toBe(
      "No data in this range for repositories.",
    );
    const checkRow = stageRows.find((row) => row.textContent?.startsWith("test"));
    expect([...checkRow!.querySelectorAll("td")].map((cell) => cell.textContent)).toEqual([
      ...["test", "3", "0 of 3", "2 min", "", "2 min", "10 min", "0"],
    ]);
    const text = root.textContent ?? "";
    expect(text).toContain("PAS-1");
    expect(text).toContain("closeout.report");
    expect(text).toContain("Job: merge");
    expect(text).toContain("4100");
    expect(root.querySelector('a[href$="/issues/i1"]')).not.toBeNull();

    (root.querySelector('[data-perf-range="1h"]') as unknown as { click(): void }).click();
    await settleReactWork();
    expect(calls.length).toBe(4);
    expect(calls[2]!.searchParams.get("step")).toBe("minute");
    expect(root.querySelector("[data-perf-empty]")?.textContent).toBe("No data in this range");
    expect(root.querySelector('[data-perf-range="1h"]')?.getAttribute("aria-pressed")).toBe("true");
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
    const root = window.document.createElement("div") as unknown as HTMLElement;
    window.document.body.appendChild(root as never);
    createPerformance().mount(root, "http://127.0.0.1:8787");
    await settleReactWork();

    expect(stages[0]!.searchParams.has("repository")).toBe(false);
    const rows = [...root.querySelectorAll("tr[data-perf-repository]")];
    expect(rows.map((row) => row.getAttribute("data-perf-repository"))).toEqual([
      "acme/api",
      "acme/web",
    ]);
    expect(rows[0]!.textContent).toContain("2 of 8 runs");
    expect(root.querySelector('[data-perf-section="repositories"]')?.textContent).toContain(
      "By repository",
    );
    const checks = [...root.querySelectorAll('[data-perf-section="work"] tr')];
    expect(checks.find((row) => row.textContent?.includes("1 of 3"))).toBeDefined();
    expect(root.querySelector("[data-perf-workspace-note]")).toBeNull();
    expect(
      [...root.querySelectorAll("select[data-perf-repository] option")].map((o) => o.textContent),
    ).toEqual(["All repositories", "acme/api", "acme/web"]);

    (root.querySelector('[data-perf-pick="acme/api"]') as unknown as { click(): void }).click();
    await settleReactWork();
    expect(stages.at(-1)!.searchParams.get("repository")).toBe("acme/api");
    expect(new URL(window.location.href).searchParams.get("repository")).toBe("acme/api");
    expect(root.querySelector('[data-perf-section="repositories"]')).toBeNull();
    expect(root.querySelector("#perf-work")?.textContent).toContain("acme/api");
    const notes = [...root.querySelectorAll("[data-perf-workspace-note]")];
    expect(
      notes.map((note) => note.closest("[data-perf-section]")?.getAttribute("data-perf-section")),
    ).toEqual(["responsiveness", "queues", "services"]);
    expect(notes[0]!.textContent).toBe("For the whole workspace");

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
    const root = window.document.createElement("div") as unknown as HTMLElement;
    window.document.body.appendChild(root as never);
    createPerformance().mount(root, "http://127.0.0.1:8787");
    await settleReactWork();

    expect(root.querySelectorAll("[data-perf-tile]").length).toBe(0);
    expect(
      [...root.querySelectorAll("[data-perf-section]")].map((node) =>
        node.getAttribute("data-perf-section"),
      ),
    ).toEqual(["work"]);
    expect(root.querySelector("#perf-work + h3")?.textContent).toBe("Slowest issues");
    expect(
      [...root.querySelectorAll('[data-perf-section="work"] a')].map((a) => a.textContent),
    ).toEqual(["PAS-4", "PAS-3", "PAS-2", "PAS-1"]);
    expect(root.textContent).not.toContain("Median per stage");
    expect(root.querySelectorAll("[data-perf-unavailable]").length).toBe(1);
    expect(root.querySelector("[data-perf-unavailable]")?.textContent).toBe(
      "No data in this range for event-loop lag, process CPU, dashboard API, merged issues, Closeout checks, memory, blocking operations, queues, Linear calls, Linear rate limit, GitHub calls, GitHub rate limit, dashboard routes, repositories.",
    );
    expect(root.querySelectorAll("p.sub").length).toBe(1);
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
    const services = root.querySelector('[data-perf-section="services"]')!;
    const headings = [...services.querySelectorAll("h3")].map((node) => node.textContent);
    expect(headings.slice(0, 3)).toEqual([
      "GitHub",
      "Lowest GitHub budget left",
      "GitHub requests per minute, by caller",
    ]);
    const charts = [...services.querySelectorAll("[data-perf-callers] [data-perf-chart]")];
    expect(charts.map((chart) => chart.querySelector("h4")?.textContent)).toEqual([
      "merge",
      "ci-recheck",
      "checks",
      "release",
      "<b>pulls</b>",
      "Other callers (2)",
    ]);
    expect(services.querySelector("[data-perf-callers] b")).toBeNull();
    expect(charts.map((chart) => chart.querySelector(".between .sub")?.textContent)).toEqual(
      Array(6).fill("80"),
    );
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
