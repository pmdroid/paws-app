import { describe, expect, test } from "bun:test";
import { fullStatusFixture, pageData } from "../../test/fixtures";
import type { Where } from "../work-place";
import { movesOf } from "../../../core";
import { savedMove } from "../../test/place";
import type { StatusTimeCost } from "../contract";
import { issueVmRate } from "../live/time-cost-reads";
import { timeCostFor, type TimeCostRecords, type TimeCostSubject } from "../live/time-costs";
import { emptyCloseoutView } from "./closeout";
import { issueUsage } from "./issue-sidebar";
import { issueTimeCost, meterDuration, timeCostToggleKey } from "./issue-time-cost";
import type { IssueVmSetupView } from "./issue-vm-setup";
import { render } from "./render";

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.UTC(2026, 11, 1, 10);

type Change = TimeCostSubject["events"][number];
const change = (at: number, from: Where, to: Where, extra: Partial<Change> = {}) =>
  ({
    at,
    ...savedMove(from, to),
    event: "dispatched",
    kind: "transition",
    reason: null,
    ...extra,
  }) as Change;

const JOURNEY: Change[] = [
  change(T0 + 10 * MIN, "slot", "agent"),
  change(T0 + 40 * MIN, "agent", "answer", { kind: "ask", reason: "question" }),
  change(T0 + 70 * MIN, "answer", "agent", { event: "answer_received" }),
  change(T0 + 80 * MIN, "agent", "closeout", { event: "turn_ended" }),
  change(T0 + 90 * MIN, "closeout", "slot", {
    event: "restart",
    kind: "restart",
    reason: "findings",
  }),
  change(T0 + 90 * MIN, "slot", "agent"),
  change(T0 + 100 * MIN, "agent", "closeout", { event: "turn_ended" }),
  change(T0 + 110 * MIN, "closeout", "delivery", { event: "closeout_accepted" }),
  change(T0 + 120 * MIN, "delivery", "merged", { event: "merge_accepted" }),
];

const RECORDS: TimeCostRecords = {
  agent: [
    {
      id: "u1",
      itemId: "item-1",
      workspaceId: "w",
      commandId: "c1",
      observedAt: T0 + 20 * MIN,
      costMicros: 1_250_000,
      currency: "USD",
      estimateMicros: null,
      estimable: false,
      turn: true,
    },
    {
      id: "u2",
      itemId: "item-1",
      workspaceId: "w",
      commandId: "c2",
      observedAt: T0 + 95 * MIN,
      costMicros: null,
      currency: null,
      estimateMicros: 400_000,
      estimable: true,
      turn: true,
    },
  ],
  vms: [
    {
      id: "vm",
      itemId: "item-1",
      workspaceId: "w",
      provider: "harbor",
      state: "asleep",
      createdAt: T0 + 2 * MIN,
      stateAt: T0,
      deletedAt: null,
      spec: null,
      provisionedSize: null,
      awake: [{ id: "a", startedAt: T0 + 5 * MIN, endedAt: T0 + 115 * MIN, hourlyUsd: 0.6 }],
    },
  ],
  ledger: [
    {
      day: "2026-12-01",
      kind: "runner",
      sourceId: "runner",
      itemId: "item-1",
      seconds: 600,
      micros: 3_000_000,
      currency: "USD",
    },
  ],
  ledgerDays: [],
};

function subject(events: Change[], extra: Partial<TimeCostSubject> = {}): TimeCostSubject {
  return {
    workItemId: "item-1",
    role: "issue",
    key: "ENG-102",
    title: "Issue",
    state: movesOf(events).at(-1)?.to ?? "slot",
    createdAt: T0,
    events,
    ...extra,
  };
}

function model(
  events: Change[] = JOURNEY,
  records: TimeCostRecords = RECORDS,
  extra: TimeCostSubject[] = [],
  now = T0 + 3 * HOUR,
): StatusTimeCost {
  return timeCostFor([subject(events), ...extra], records, now, issueVmRate);
}

const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");

function metrics(html: string): Record<string, string> {
  const summary = html.match(/<summary[^>]*>(.*?)<\/summary>/)?.[1] ?? "";
  const out: Record<string, string> = {};
  for (const [, label, value] of summary.matchAll(
    /<span(?: class="total")?>([^<]+)<b>(.*?)<\/b><\/span>/g,
  ))
    out[label!] = text(value!)
      .trim()
      .replace(/\u00a0/g, " ");
  return out;
}

function rows(html: string): [string, string[]][] {
  return [
    ...html.matchAll(
      /<div class="issue-meter-data" role="row" data-time-row="([^"]+)">(.*?)<\/div>/g,
    ),
  ].map(([, key, row]) => [
    key!,
    [
      ...row!.matchAll(
        /<(?:span|strong) role="cell">(.*?)<\/(?:span|strong)>(?=<(?:span|strong) role="cell">|$)/g,
      ),
    ].map(([, cell]) => text(cell!).trim()),
  ]);
}

const note = (html: string) =>
  text(html.match(/<p class="issue-meter-billnote">(.*?)<\/p>/)?.[1] ?? "").trim();
const scope = (html: string) =>
  text(html.match(/<p class="issue-meter-caption">(.*?)<\/p>/)?.[1] ?? "").trim();

const meter = (
  built: StatusTimeCost | undefined,
  view: "simple" | "detailed" = "detailed",
  open = true,
) => issueTimeCost(built, { view, open, itemId: "ENG-102" });

describe("durations", () => {
  test("reads like the mock: seconds, minutes and seconds, hours and minutes", () => {
    expect(meterDuration(42_000)).toBe("42s");
    expect(meterDuration(252_000)).toBe("4m 12s");
    expect(meterDuration(8 * MIN)).toBe("8m 00s");
    expect(meterDuration(2 * HOUR + 5 * MIN)).toBe("2h 05m");
    expect(meterDuration(0)).toBe("0s");
    expect(meterDuration(300)).toBe("<1s");
  });
});

describe("summary", () => {
  test("shows the six figures in both views, Total cost last and set apart", () => {
    for (const view of ["simple", "detailed"] as const) {
      const html = meter(model(), view, false);
      expect(metrics(html)).toEqual({
        "Total time": "2h 00m",
        "VM runtime": "1h 50m",
        "Agent turns": "2",
        "Agent cost": "$1.65",
        "VM cost": "$1.10",
        "Total cost": "$2.75",
      });
      expect(html).toContain('<span class="total">Total cost<b>$2.75</b></span>');
      expect(html).toContain('<span class="issue-meter-label">Usage and costs</span></summary>');
      // Invariant: The runner share is a separate charge and never part of the summary's total.
      const summary = html.match(/<summary[^>]*>(.*?)<\/summary>/)?.[1] ?? "";
      expect(summary).not.toContain("$3.00");
    }
  });

  test("an active issue counts up and says so to a screen reader", () => {
    const html = meter(model(JOURNEY.slice(0, 2), RECORDS, [], T0 + 50 * MIN));
    expect(metrics(html)["Total time"]).toBe("50m 00s so far");
    expect(html).toContain('50m 00s<span class="sr-only"> so far</span>');
  });

  test("missing data is never shown as zero", () => {
    const empty = meter(model([], { agent: [], vms: [], ledger: [], ledgerDays: [] }));
    expect(metrics(empty)).toMatchObject({
      "VM runtime": "No issue VM",
      "Agent turns": "None recorded",
      "Agent cost": "None recorded",
      "VM cost": "No issue VM",
      "Total cost": "None recorded",
    });
    const unreported = meter(
      model(JOURNEY, {
        ...RECORDS,
        agent: RECORDS.agent.map((row) => ({ ...row, costMicros: null, estimable: false })),
        vms: RECORDS.vms.map((vm) => ({
          ...vm,
          provider: "hetzner",
          awake: vm.awake.map((a) => ({ ...a, hourlyUsd: null })),
        })),
      }),
    );
    expect(metrics(unreported)).toMatchObject({
      "Agent cost": "Not reported",
      "VM cost": "Not priced",
      "Total cost": "Not reported",
    });
    expect(unreported).not.toContain("$0.00");
    // Why: No rate is known, so the note names none.
    expect(note(unreported)).not.toContain("/hour");
    expect(note(unreported)).toContain("1h 50m of VM runtime has no price.");
    expect(note(unreported)).toContain("2 agent records report no cost.");
  });

  test("partial spend is a lower bound, and a reported zero is a zero", () => {
    const partial = meter(
      model(JOURNEY, {
        ...RECORDS,
        agent: [RECORDS.agent[0]!, { ...RECORDS.agent[1]!, estimable: false }],
      }),
    );
    expect(metrics(partial)["Agent cost"]).toBe("At least $1.25");
    expect(metrics(partial)["Total cost"]).toBe("At least $2.35");
    const zero = meter(
      model(JOURNEY, { ...RECORDS, agent: [{ ...RECORDS.agent[0]!, costMicros: 0 }], vms: [] }),
    );
    expect(metrics(zero)["Agent cost"]).toBe("$0.00");
  });

  test("a missing review charge makes the displayed agent spend partial even on a host VM", () => {
    const implementer = RECORDS.agent[0]!;
    const review = {
      ...RECORDS.agent[1]!,
      observedAt: T0 + 105 * MIN,
      turn: false,
      estimateMicros: null,
      estimable: false,
    };
    const detail = pageData(fullStatusFixture(), { view: "issues", id: "ENG-102" }).issue!;
    for (const [charge, estimate, status, label] of [
      [120_000, null, "partial", "At least $0.12"],
      [180_000, null, "partial", "At least $0.18"],
      [null, 180_000, "partial", "At least $0.18"],
      [0, null, "partial", "At least $0.00"],
      [null, null, "unreported", "Not reported"],
    ] as const) {
      const usage = {
        ...implementer,
        costMicros: charge,
        currency: charge === null ? null : "USD",
        estimateMicros: estimate,
        estimable: estimate !== null,
      };
      detail.timeCost = model(JOURNEY, {
        ...RECORDS,
        agent: [usage, review],
        vms: RECORDS.vms.map((vm) => ({ ...vm, provider: "host" })),
      });
      const totals = detail.timeCost.issue;
      expect(totals.agent).toMatchObject({
        status,
        records: 2,
        turns: 1,
        unreported: status === "partial" ? 1 : 2,
      });
      expect(totals.vm.amounts).toEqual([]);
      expect(totals.combined).toEqual({ amounts: totals.agent.amounts, complete: false });
      const table = meter(detail.timeCost);
      expect(metrics(table)).toMatchObject({ "Agent cost": label, "Total cost": label });
      expect(note(table).includes("estimated from catalog prices")).toBe(estimate !== null);
      const sidebar = issueUsage(detail, {
        mode: "simple",
        costsOpen: false,
        closeout: emptyCloseoutView(),
        limits: "",
      });
      expect(text(sidebar)).toContain("Agent spend " + label);
    }
  });

  test("keeps sub-cent VM amounts readable", () => {
    const short = meter(
      model(JOURNEY, {
        ...RECORDS,
        vms: [
          {
            ...RECORDS.vms[0]!,
            awake: [
              { id: "a", startedAt: T0 + 5 * MIN, endedAt: T0 + 5 * MIN + 30_000, hourlyUsd: 0.6 },
            ],
          },
        ],
      }),
    );
    expect(metrics(short)["VM cost"]).toBe("$0.0050");
    expect(metrics(short)["Total cost"]).toBe("$1.6550");
  });

  test("never adds different currencies", () => {
    const html = meter(
      model(JOURNEY, {
        ...RECORDS,
        agent: [RECORDS.agent[0]!, { ...RECORDS.agent[0]!, id: "eur", currency: "EUR" }],
      }),
    );
    expect(metrics(html)["Agent cost"]).toBe("EUR 1.25 and $1.25");
  });

  test("renders nothing without a model so the page keeps its older cost line", () => {
    expect(meter(undefined)).toBe("");
  });
});

describe("bill note", () => {
  test("takes the VM rate from the model and says what Total cost leaves out", () => {
    expect(note(meter(model()))).toBe(
      "Estimated VM cost at $0.60/hour of runtime. Agent cost is partly estimated from catalog prices. Total cost includes agent and issue VM only. The runner share, $3.00, is not included.",
    );
    const dearer = model(JOURNEY, {
      ...RECORDS,
      vms: [{ ...RECORDS.vms[0]!, awake: [{ ...RECORDS.vms[0]!.awake[0]!, hourlyUsd: 1.25 }] }],
    });
    expect(note(meter(dearer))).toStartWith("Estimated VM cost at $1.25/hour of runtime.");
  });

  test("names the ledger when it priced the VM", () => {
    const ledgered = model(JOURNEY, {
      ...RECORDS,
      ledger: [
        ...RECORDS.ledger,
        {
          day: "2026-12-01",
          kind: "issue_vm",
          sourceId: "vm",
          itemId: "item-1",
          seconds: 6600,
          micros: 1_000_000,
          currency: "USD",
        },
      ],
      ledgerDays: ["2026-12-01"],
    });
    expect(note(meter(ledgered))).toStartWith(
      "VM cost comes from the cost ledger through 2026-12-01.",
    );
  });
});

describe("table", () => {
  test("Simple and Detailed have separate saved choices", () => {
    const simple = meter(model(), "simple", false);
    expect(simple).toMatch(
      /^<details class="issue-time-cost issue-meter" data-time-scope="issue">/,
    );
    expect(simple).toContain(`data-item="${timeCostToggleKey("ENG-102", "simple")}"`);
    const detailed = meter(model(), "detailed", true);
    expect(detailed).toMatch(
      /^<details class="issue-time-cost issue-meter" data-time-scope="issue" open>/,
    );
    expect(detailed).toContain('<summary data-action="section-toggle"');
    expect(timeCostToggleKey("ENG-102", "simple")).not.toBe(
      timeCostToggleKey("ENG-102", "detailed"),
    );
  });

  test("has the mock's columns and one row per state, with labelled bars", () => {
    const html = meter(model());
    expect(
      text(
        html.match(/<div class="issue-meter-data issue-meter-columns"[^]*?<\/div>/)?.[0] ?? "",
      ).trim(),
    ).toBe("State Share of the time shown Time VM time Agent cost VM cost Turns");
    const table = Object.fromEntries(rows(html));
    expect(Object.keys(table)).toEqual(["slot", "agent", "answer", "closeout", "delivery"]);
    // Invariant: The VM came up while the item still waited for a runner: setup before the agent.
    expect(table.slot).toEqual(["Queued", "", "10m 00s", "5m 00s", "None", "$0.05", "0"]);
    expect(table.agent![0]).toBe("Running 3 times");
    expect(table.agent![4]).toBe("$1.65");
    expect(table.closeout![0]).toBe("Verifying 2 times");
    expect(table.answer!.slice(0, 3)).toEqual(["Awaiting input", "", "30m 00s"]);
    expect(html).toContain('aria-label="Awaiting input: 30m 00s, 25% of the time shown"');
    expect(html).toMatch(
      /<meter class="issue-meter-scale issue-meter-wait" min="0" max="7200000" value="1800000"/,
    );
    expect(html).toMatch(/data-time-row="agent">.*?<meter class="issue-meter-scale" /);
  });

  test("shows issue VM setup steps while the VM is still being set up", () => {
    const at = (min: number) => new Date(T0 + min * MIN).toISOString();
    const setup: IssueVmSetupView = {
      settingUp: true,
      failed: false,
      replacement: null,
      attempts: [
        {
          attempt: 1,
          provider: "Harbor",
          runner: null,
          host: null,
          label: "Installing the runner",
          tone: "running",
          failure: null,
          steps: [
            {
              id: "requested",
              label: "VM requested",
              state: "done",
              at: at(0),
              ms: 40_000,
              detail: null,
            },
            {
              id: "created",
              label: "VM created",
              state: "done",
              at: at(1),
              ms: 20_000,
              detail: null,
            },
            {
              id: "packages",
              label: "Package install started",
              state: "done",
              at: at(2),
              ms: 31_000,
              detail: null,
            },
            {
              id: "runner_install",
              label: "Installing the runner",
              state: "current",
              at: at(3),
              ms: 12_000,
              detail: null,
            },
            {
              id: "runner_online",
              label: "Runner online",
              state: "upcoming",
              at: null,
              ms: null,
              detail: null,
            },
          ],
        },
      ],
    };
    const html = issueTimeCost(model([]), {
      view: "detailed",
      open: true,
      itemId: "ENG-102",
      setup: { view: setup, phase: "installing" },
    });
    const table = Object.fromEntries(rows(html));
    expect(Object.keys(table)).toEqual(["Provisioning", "Installing packages", "Runner setup"]);
    expect(table.Provisioning).toEqual(["Provisioning", "", "1m 00s", "0s", "None", "None", "0"]);
    expect(table["Installing packages"]).toEqual([
      "Installing packages",
      "",
      "31s",
      "31s",
      "None",
      "$0.0052",
      "0",
    ]);
    expect(html).toContain('aria-label="Time and cost by setup step"');
    expect(scope(html)).toContain("The table shows issue VM setup.");
  });

  test("the caption names earlier sessions and items delegated together", () => {
    const sibling: TimeCostSubject = {
      workItemId: "item-2",
      role: "sibling",
      key: "ENG-103",
      title: "Sibling",
      state: "agent",
      createdAt: T0 + 30 * MIN,
      events: [change(T0 + 30 * MIN, "slot", "agent")],
    };
    const built = model(
      JOURNEY,
      {
        ...RECORDS,
        agent: [
          ...RECORDS.agent,
          { ...RECORDS.agent[0]!, id: "s", commandId: "c3", itemId: "item-2" },
        ],
      },
      [sibling],
    );
    expect(scope(meter(built))).toContain(
      "With ENG-103, delegated together: total time 3h 00m, total cost $4.00. Shared time and records count once.",
    );
    expect(scope(meter(model()))).toBe("");
  });
});

describe("on the issue page", () => {
  function page(
    mode: "simple" | "detailed",
    open: boolean | undefined,
    timeCost?: StatusTimeCost,
    issueTab: "issue" | "history" = "history",
  ) {
    const data = pageData(fullStatusFixture(), { view: "issues", id: "ENG-102" });
    if (timeCost) data.issue!.timeCost = timeCost;
    const closeout = emptyCloseoutView();
    if (open !== undefined) closeout.open[`section\n${timeCostToggleKey("ENG-102", mode)}`] = open;
    return render({
      phase: "ready",
      error: null,
      engineUrl: null,
      ...data,
      closeout,
      issueViewMode: mode,
      issueTab,
    }).content as string;
  }

  test("the usage summary displays configured workspace references only for comparable totals", () => {
    const detail = pageData(fullStatusFixture(), { view: "issues", id: "ENG-102" }).issue!;
    detail.timeCost = model();
    const usage = () =>
      issueUsage(detail, {
        mode: "simple",
        costsOpen: false,
        closeout: emptyCloseoutView(),
        limits: "",
      });
    expect(usage()).not.toContain("<meter");
    detail.workspaceLimits = { turns: 40, spendUsd: 10 };
    const html = usage();
    expect(html).toContain("$1.65 of $10");
    expect(html).toContain("2 of 40");
    expect(html).toContain('max="40"');
    expect(html).toContain('max="10"');
    expect(html).toContain("Workspace default");
    detail.timeCost.issue.agent.amounts = [{ currency: "EUR", micros: 10000, estimatedMicros: 0 }];
    expect(usage()).not.toContain('max="10"');
    expect(usage()).not.toContain("of $10");
  });

  test("only Run history shows Usage and Run details, collapsed in both views", () => {
    for (const mode of ["simple", "detailed"] as const) {
      const issue = page(mode, undefined, model(), "issue");
      expect(issue).toContain('aria-label="Issue progress"');
      expect(issue).not.toContain('class="issue-run-summary"');
      expect(issue).not.toContain("issue-meter");
      const html = page(mode, undefined, model());
      const history = html.slice(
        html.indexOf('id="issue-history"'),
        html.indexOf('aria-label="History"'),
      );
      const rail = html.slice(html.indexOf('data-issue-slot="rail"'));
      expect(rail).not.toContain("issue-run-summary");
      expect(rail).not.toContain("issue-meter");
      expect(history).toContain('aria-label="Usage by phase"');
      expect(history).toContain(`data-item="time-cost:${mode}:ENG-102"`);
      expect(history).toContain(`data-item="issue-usage:${mode}:ENG-102"`);
      expect(history).toContain('<details class="issue-rail-usage">');
      expect(history).toContain('<details id="issue-run-properties"><summary><h2>Run details</h2>');
      expect(history).toContain("$1.65");
      expect(history).toContain('aria-label="Active time"');
      expect(history.match(/<i><\/i>/g)).toHaveLength(2);
    }
  });

  test("a reader can keep Usage open across refreshes without opening it in another issue", () => {
    const detail = pageData(fullStatusFixture(), { view: "issues", id: "ENG-102" }).issue!;
    detail.timeCost = model();
    const closeout = emptyCloseoutView();
    closeout.open["section\nissue-usage:simple:ENG-102"] = true;
    closeout.open["section\nissue-usage:detailed:ENG-102"] = false;
    const usage = (mode: "simple" | "detailed") =>
      issueUsage(detail, { mode, costsOpen: false, closeout, limits: "" });
    const expanded = '<details class="issue-rail-usage" open>';
    expect(usage("simple")).toContain(expanded);
    expect(usage("detailed")).not.toContain(expanded);
    detail.issue.id = "ENG-103";
    expect(usage("simple")).not.toContain(expanded);
  });

  test("the time and cost meter replaces the older cost line in Run history", () => {
    const html = page("simple", undefined, model());
    expect(html).toContain("issue-meter");
    expect(html).not.toContain('id="issue-costs"');
    const fallback = page("simple", undefined);
    expect(fallback).toContain('id="issue-costs"');
    expect(fallback.indexOf('id="issue-history"')).toBeLessThan(
      fallback.indexOf('id="issue-costs"'),
    );
    expect(page("simple", undefined, undefined, "issue")).not.toContain('id="issue-costs"');
  });

  test("starts collapsed in both views and keeps the reader's choice across a refresh with newer figures", () => {
    const opened = (html: string) =>
      /<details class="issue-time-cost issue-meter"[^>]* open>/.test(html);
    expect(opened(page("simple", undefined, model()))).toBe(false);
    expect(opened(page("detailed", undefined, model()))).toBe(false);
    expect(opened(page("detailed", true, model()))).toBe(true);
    expect(opened(page("detailed", false, model()))).toBe(false);
    const first = page("simple", true, model());
    const refreshed = page("simple", true, model(JOURNEY, RECORDS, [], T0 + 5 * HOUR));
    for (const html of [first, refreshed]) expect(opened(html)).toBe(true);
  });
});
