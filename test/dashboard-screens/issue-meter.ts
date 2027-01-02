import type { Page } from "@playwright/test";
import type { StatusIssueVm, StatusIssueVmAttempt } from "../../src/dashboard/src/contract";
import {
  timeCostFor,
  type TimeCostRecords,
  type TimeCostSubject,
} from "../../src/dashboard/src/live/time-costs";
import {
  fullStatusFixture,
  issueResource,
  type FullStatus,
} from "../../src/dashboard/test/fixtures";
import { movesOf } from "../../src/core";
import { savedMove } from "../../src/dashboard/test/place";
import type { Where } from "../../src/dashboard/src/work-place";
import { SCREEN_NOW, waitForIssueView, statusApi, type Screen } from "./screen";

const MIN = 60_000;
const NOW = Date.parse(SCREEN_NOW);
/* Invariant: A time `minutes` before the screens' now. */
const ago = (minutes: number) => NOW - minutes * MIN;
const iso = (at: number) => new Date(at).toISOString();

type Change = TimeCostSubject["events"][number];
const change = (
  minutesAgo: number,
  from: Where,
  to: Where,
  event: Change["event"],
  extra: Partial<Change> = {},
): Change => ({
  at: ago(minutesAgo),
  ...savedMove(from, to),
  event,
  kind: "transition",
  reason: null,
  ...extra,
});

function subject(key: string, createdMinutesAgo: number, events: Change[]): TimeCostSubject {
  return {
    workItemId: `wi-${key.toLowerCase()}`,
    role: "issue",
    key,
    title: key,
    state: movesOf(events).at(-1)?.to ?? "slot",
    createdAt: ago(createdMinutesAgo),
    events,
  };
}

const turn = (key: string, minutesAgo: number, micros: number, n: number) => ({
  id: `${key}-u${n}`,
  itemId: `wi-${key.toLowerCase()}`,
  workspaceId: "workspace",
  commandId: `${key}-c${n}`,
  observedAt: ago(minutesAgo),
  costMicros: micros,
  currency: "USD",
  estimateMicros: null,
  estimable: false,
  turn: true,
});

const vm = (key: string, from: number, to: number | null): TimeCostRecords["vms"][number] => ({
  id: `${key}-vm`,
  itemId: `wi-${key.toLowerCase()}`,
  workspaceId: "workspace",
  provider: "exe-dev",
  state: to === null ? "awake" : "deleted",
  createdAt: ago(from + 1),
  stateAt: ago(to ?? from),
  deletedAt: to === null ? null : ago(to),
  spec: null,
  provisionedSize: null,
  awake: [
    {
      id: `${key}-awake`,
      startedAt: ago(from),
      endedAt: to === null ? null : ago(to),
      hourlyUsd: 0.6,
    },
  ],
});

function issueApi(
  full: FullStatus,
  key: string,
  time: { subject: TimeCostSubject; records: TimeCostRecords },
  vmSetup?: { issueVm: StatusIssueVm; issueVmAttempts: StatusIssueVmAttempt[] },
): Record<string, unknown> {
  return {
    ...statusApi(full),
    [`/api/issues/${key}`]: {
      ...issueResource(full, key),
      ...vmSetup,
      timeCost: timeCostFor(
        [time.subject],
        time.records,
        NOW,
        (_vm, interval) => interval.hourlyUsd,
      ),
    },
  };
}

const running = issueApi(fullStatusFixture(), "ENG-102", {
  subject: subject("ENG-102", 47, [
    change(35, "slot", "agent", "dispatched"),
    change(23, "agent", "answer", "blocking_question", {
      kind: "ask",
      reason: "question",
    }),
    change(17, "answer", "agent", "answer_received"),
  ]),
  records: {
    agent: [
      turn("ENG-102", 30, 1_840_000, 1),
      turn("ENG-102", 24, 960_000, 2),
      turn("ENG-102", 8, 1_420_000, 3),
    ],
    vms: [vm("ENG-102", 44, null)],
    ledger: [],
    ledgerDays: [],
  },
});

const mergedFull = fullStatusFixture();
const merged = issueApi(mergedFull, "ENG-99", {
  subject: subject("ENG-99", 180, [
    change(172, "slot", "agent", "dispatched"),
    change(140, "agent", "answer", "blocking_question", {
      kind: "ask",
      reason: "question",
    }),
    change(118, "answer", "agent", "answer_received"),
    change(96, "agent", "closeout", "turn_ended"),
    change(88, "closeout", "agent", "restart", { kind: "restart", reason: "findings" }),
    change(70, "agent", "closeout", "turn_ended"),
    change(62, "closeout", "delivery", "closeout_accepted"),
    change(48, "delivery", "merged", "merge_accepted"),
  ]),
  records: {
    agent: [
      turn("ENG-99", 160, 2_310_000, 1),
      turn("ENG-99", 141, 1_120_000, 2),
      turn("ENG-99", 104, 1_870_000, 3),
      turn("ENG-99", 75, 940_000, 4),
    ],
    vms: [vm("ENG-99", 177, 50)],
    ledger: [],
    ledgerDays: [],
  },
});

const setupFull = fullStatusFixture();
const setupItem = setupFull.items.find((entry) => entry.id === "ENG-104")!;
setupItem.blockers = [];
const setup = issueApi(
  setupFull,
  "ENG-104",
  {
    subject: subject("ENG-104", 9, []),
    records: { agent: [], vms: [vm("ENG-104", 7, null)], ledger: [], ledgerDays: [] },
  },
  {
    issueVm: {
      provider: "exe-dev",
      providerLabel: "exe.dev",
      state: "awake",
      phase: "online",
      since: iso(ago(1)),
      detail: "Its issue VM is online: waiting for its slot to free up.",
    },
    issueVmAttempts: [
      {
        attempt: 1,
        provider: "exe-dev",
        providerLabel: "exe.dev",
        state: "awake",
        runner: "issue-vm-eng-104",
        host: null,
        requestedAt: iso(ago(9)),
        createdAt: iso(ago(7)),
        packagesAt: iso(ago(6)),
        runnerInstallAt: iso(ago(3)),
        runnerOnlineAt: iso(ago(1)),
        endedAt: null,
        failure: null,
      },
    ],
  },
);

async function openUsage(page: Page) {
  // Why: The base dashboard keeps usage in the details rail.
  const history = page.getByRole("tab", { name: "Run history" });
  if (await history.isVisible()) await history.click();
  else {
    const toggle = page.locator(".work-details-open");
    if (await toggle.isVisible()) await toggle.click();
  }
}

const detailed = async (page: Page) => {
  await waitForIssueView(page);
  if (!(await page.locator(".issue-meter[open]").isVisible())) {
    await openUsage(page);
    const usage = page.locator(".issue-rail-usage");
    if ((await usage.getAttribute("open")) === null) await usage.locator("summary").first().click();
    await page.getByRole("button", { name: "Time and cost breakdown" }).click();
  }
  await page.locator(".issue-meter[open]").waitFor();
};

const METER = ".issue-layout[data-issue-view]";
const widths = [1440, 390];

export default [
  {
    name: "issue-meter-running-summary",
    path: "/issues/ENG-102",
    api: running,
    widths,
    ready: METER,
    act: async (page: Page) => {
      await waitForIssueView(page);
      await openUsage(page);
      const usage = page.locator(".issue-rail-usage > summary");
      if (await usage.isVisible()) await usage.click();
    },
  },
  {
    name: "issue-meter-running-detailed",
    path: "/issues/ENG-102",
    api: running,
    widths,
    ready: METER,
    act: detailed,
  },
  {
    name: "issue-meter-merged-detailed",
    path: "/issues/ENG-99",
    api: merged,
    widths,
    ready: METER,
    act: detailed,
  },
  {
    name: "issue-meter-vm-setup-detailed",
    path: "/issues/ENG-104",
    api: setup,
    widths,
    ready: METER,
    act: detailed,
  },
  {
    name: "issue-meter-zz-probe",
    path: "/issues/ENG-102",
    api: running,
    widths: [1440],
    ready: METER,
    act: async (page: Page) => {
      await detailed(page);
      await page.evaluate(`(() => {
        const box = (el) => {
          if (!el) return "none";
          const r = el.getBoundingClientRect();
          const cs = getComputedStyle(el);
          return Math.round(r.top) + "-" + Math.round(r.bottom) + " d=" + cs.display + " rows=" + cs.gridTemplateRows + " pad=" + cs.padding + " mar=" + cs.margin;
        };
        const d = document.querySelector(".issue-meter");
        const s = d.querySelector("summary");
        const slot = document.querySelector('.issue-run-summary, [data-issue-slot="summary"]');
        const lines = [
          "details " + box(d),
          "summary " + box(s),
          ...[...s.children].map((c, i) => "child" + i + " " + box(c)),
          "after " + getComputedStyle(s, "::after").display + " " + getComputedStyle(s, "::after").gridArea,
          "table " + box(d.querySelector(".issue-meter-table")),
          "note " + box(d.querySelector(".issue-meter-billnote")),
          "slot " + box(slot) + " kids=" + slot.children.length + " " + [...slot.children].map((c) => c.tagName).join(","),
          "stages " + box(document.querySelector(".issue-stages")),
          "ua " + navigator.userAgent,
        ];
        const out = document.createElement("pre");
        out.textContent = lines.join("\\n");
        out.style.cssText = "position:fixed;left:0;top:0;z-index:9999;background:#fff;color:#000;font:11px monospace;padding:8px;white-space:pre-wrap;width:1440px";
        document.body.append(out);
      })()`);
    },
  },
] satisfies Screen[];
