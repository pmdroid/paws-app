import { describe, expect, test } from "bun:test";
import { fullStatusFixture, pageData } from "../../test/fixtures";
import type { StatusTimeCost } from "../contract";
import { issueVmRate } from "../live/time-cost-reads";
import { timeCostFor, type TimeCostRecords, type TimeCostSubject } from "../live/time-costs";
import { emptyCloseoutView } from "./closeout";
import { issueTimeCost, timeCostToggleKey } from "./issue-time-cost";
import { render } from "./render";

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.UTC(2026, 11, 1, 10);

type Change = TimeCostSubject["events"][number];
const change = (at: number, fromState: string, toState: string, extra: Partial<Change> = {}) =>
  ({
    at,
    fromState,
    toState,
    event: "dispatched",
    kind: "transition",
    reason: null,
    ...extra,
  }) as Change;

/** A completed issue: VM setup while queued, a question, a Closeout retry and the merge queue. */
const JOURNEY: Change[] = [
  change(T0 + 10 * MIN, "queued", "running"),
  change(T0 + 40 * MIN, "running", "awaiting_input", { kind: "ask", reason: "question" }),
  change(T0 + 70 * MIN, "awaiting_input", "running", { event: "answer_received" }),
  change(T0 + 80 * MIN, "running", "verifying", { event: "turn_ended" }),
  change(T0 + 90 * MIN, "verifying", "running", {
    event: "restart",
    kind: "restart",
    reason: "findings",
  }),
  change(T0 + 100 * MIN, "running", "verifying", { event: "turn_ended" }),
  change(T0 + 110 * MIN, "verifying", "merge_queue", { event: "closeout_accepted" }),
  change(T0 + 120 * MIN, "merge_queue", "merged", { event: "merge_accepted" }),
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
      provider: "boat",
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
    state: (events.at(-1)?.toState ?? "queued") as TimeCostSubject["state"],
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

function facts(html: string): Record<string, string> {
  const out: Record<string, string> = {};
  const block = html.match(/<dl class="issue-time-facts"[^>]*>(.*?)<\/dl>/)?.[1] ?? "";
  for (const [, label, value] of block.matchAll(/<dt>(.*?)<\/dt><dd>(.*?)<\/dd>/g))
    out[label!] = value!.replace(/&amp;/g, "&").replace(/\u00a0/g, " ");
  return out;
}

describe("compact summary", () => {
  test("shows elapsed, VM runtime, turns and agent, VM and combined costs in both views", () => {
    for (const detailed of [false, true]) {
      const html = issueTimeCost(model(), { detailed, open: false, itemId: "ENG-102" });
      expect(facts(html)).toEqual({
        Elapsed: "2 h",
        "VM runtime": "1 h 50 min",
        "Agent turns": "2",
        "Agent cost": "$1.65, $0.40 of it estimated",
        "Issue VM cost": "$1.10 estimated",
        "Agent + VM": "$2.75, $1.50 of it estimated",
      });
      // The runner share is a separate charge and never part of the summary's total.
      expect(text(html)).not.toContain("$3.00");
    }
  });

  test("an active issue counts up and says so", () => {
    const html = issueTimeCost(model(JOURNEY.slice(0, 2), RECORDS, [], T0 + 50 * MIN), {
      detailed: false,
      open: false,
      itemId: "ENG-102",
    });
    expect(facts(html).Elapsed).toBe("50 min so far");
  });

  test("missing data is never shown as zero", () => {
    const empty = issueTimeCost(model([], { agent: [], vms: [], ledger: [], ledgerDays: [] }), {
      detailed: false,
      open: false,
      itemId: "ENG-102",
    });
    expect(facts(empty)).toMatchObject({
      "VM runtime": "No issue VM",
      "Agent turns": "None recorded",
      "Agent cost": "None recorded",
      "Issue VM cost": "No issue VM",
      "Agent + VM": "None recorded",
    });
    const unreported = issueTimeCost(
      model(JOURNEY, {
        ...RECORDS,
        agent: RECORDS.agent.map((row) => ({ ...row, costMicros: null, estimable: false })),
        vms: RECORDS.vms.map((vm) => ({
          ...vm,
          provider: "hetzner",
          awake: vm.awake.map((a) => ({ ...a, hourlyUsd: null })),
        })),
      }),
      { detailed: false, open: false, itemId: "ENG-102" },
    );
    expect(facts(unreported)).toMatchObject({
      "Agent cost": "Not reported",
      "Issue VM cost": "Not priced",
      "Agent + VM": "Not reported",
    });
    expect(unreported).not.toContain("$0.00");
  });

  test("partial spend is a lower bound, and a reported zero is a zero", () => {
    const partial = issueTimeCost(
      model(JOURNEY, {
        ...RECORDS,
        agent: [RECORDS.agent[0]!, { ...RECORDS.agent[1]!, estimable: false }],
      }),
      { detailed: false, open: false, itemId: "ENG-102" },
    );
    expect(facts(partial)["Agent cost"]).toBe("At least $1.25; 1 not reported");
    expect(facts(partial)["Agent + VM"]).toBe("At least $2.35, $1.10 of it estimated");
    const zero = issueTimeCost(
      model(JOURNEY, { ...RECORDS, agent: [{ ...RECORDS.agent[0]!, costMicros: 0 }], vms: [] }),
      { detailed: false, open: false, itemId: "ENG-102" },
    );
    expect(facts(zero)["Agent cost"]).toBe("$0.00");
  });

  test("never adds different currencies", () => {
    const html = issueTimeCost(
      model(JOURNEY, {
        ...RECORDS,
        agent: [RECORDS.agent[0]!, { ...RECORDS.agent[0]!, id: "eur", currency: "EUR" }],
      }),
      { detailed: false, open: false, itemId: "ENG-102" },
    );
    expect(facts(html)["Agent cost"]).toBe("EUR 1.25 and $1.25");
  });

  test("renders nothing without a model so the page keeps its older cost line", () => {
    expect(issueTimeCost(undefined, { detailed: true, open: true, itemId: "x" })).toBe("");
  });
});

describe("per-state breakdown", () => {
  test("Simple has no breakdown; Detailed has a collapsed disclosure until opened", () => {
    const simple = issueTimeCost(model(), { detailed: false, open: true, itemId: "ENG-102" });
    expect(simple).not.toContain("Time and cost by state");
    const closed = issueTimeCost(model(), { detailed: true, open: false, itemId: "ENG-102" });
    expect(closed).toContain('data-action="section-toggle"');
    expect(closed).toContain(`data-item="${timeCostToggleKey("ENG-102")}"`);
    expect(closed).toContain('aria-expanded="false"');
    expect(closed).not.toContain('id="issue-time-breakdown"');
  });

  test("lists setup, human wait, retries and the merge queue with labelled bars", () => {
    const html = issueTimeCost(model(), { detailed: true, open: true, itemId: "ENG-102" });
    expect(html).toContain('aria-expanded="true" aria-controls="issue-time-breakdown"');
    const rows = [...html.matchAll(/<li data-time-state="([a-z_]+)">(.*?)<\/li>/g)].map(
      ([, state, body]) => [state, text(body!).trim()],
    );
    expect(rows.map(([state]) => state)).toEqual([
      "queued",
      "running",
      "awaiting_input",
      "verifying",
      "merge_queue",
      "merged",
    ]);
    const row = (state: string) => rows.find(([name]) => name === state)![1]!;
    // The VM came up while the item still waited for a runner: setup before the agent.
    expect(row("queued")).toContain("VM time 5 min");
    expect(row("queued")).toContain("Turns 0");
    expect(row("awaiting_input")).toContain("Awaiting input 30 min");
    expect(row("running")).toContain("3 times");
    expect(row("running")).toContain("Agent cost $1.65, $0.40 of it estimated");
    expect(row("verifying")).toContain("2 times");
    expect(row("merge_queue")).toContain("Merge queue 10 min");
    expect(html).toContain('aria-label="Awaiting input: 30 min, 25% of elapsed time"');
    expect(html).toMatch(/<meter min="0" max="7200000" value="1800000"/);
    expect(text(html)).toContain("Total 2 h");
    expect(text(html)).toContain("VM cost per state is estimated from VM rates.");
    expect(text(html)).toContain("Runner share $3.00, not included in Agent + VM.");
  });

  test("shows each delegated item and a group total that counts shared time once", () => {
    const sibling: TimeCostSubject = {
      workItemId: "item-2",
      role: "sibling",
      key: "ENG-103",
      title: "Sibling",
      state: "running",
      createdAt: T0 + 30 * MIN,
      events: [change(T0 + 30 * MIN, "queued", "running")],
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
    const html = issueTimeCost(built, { detailed: true, open: true, itemId: "ENG-102" });
    expect(html).toContain('data-time-item="item-2"');
    const group = html.slice(html.indexOf('data-time-scope="group"'));
    // 10:00 to 13:00 wall time: the sibling ran alongside the issue, so 3 h, not 2 h + 2.5 h.
    expect(facts(`<dl class="issue-time-facts" ${group}`).Elapsed).toBe("3 h so far");
    expect(facts(`<dl class="issue-time-facts" ${group}`)["Agent turns"]).toBe("3");
    const simple = issueTimeCost(built, { detailed: false, open: false, itemId: "ENG-102" });
    expect(text(simple)).toContain("With items delegated together: 3 h so far");
  });
});

describe("on the issue page", () => {
  function page(mode: "simple" | "detailed", open: boolean, timeCost?: StatusTimeCost) {
    const data = pageData(fullStatusFixture(), { view: "issues", id: "ENG-102" });
    if (timeCost) data.issue!.timeCost = timeCost;
    const closeout = emptyCloseoutView();
    if (open) closeout.open[`section\n${timeCostToggleKey("ENG-102")}`] = true;
    return render({
      phase: "ready",
      error: null,
      engineUrl: null,
      ...data,
      closeout,
      issueViewMode: mode,
    }).content as string;
  }

  test("sits in the summary slot and replaces the older cost line", () => {
    const html = page("simple", false, model());
    const summary = html.slice(html.indexOf('data-issue-slot="summary"'));
    expect(summary.indexOf("issue-time-cost")).toBeLessThan(
      summary.indexOf('data-issue-slot="stages"'),
    );
    expect(html).not.toContain('id="issue-costs"');
    expect(page("simple", false)).toContain('id="issue-costs"');
  });

  test("keeps the breakdown open across a refresh with newer figures", () => {
    const first = page("detailed", true, model());
    const refreshed = page("detailed", true, model(JOURNEY, RECORDS, [], T0 + 5 * HOUR));
    for (const html of [first, refreshed]) expect(html).toContain('id="issue-time-breakdown"');
    expect(page("detailed", false, model())).not.toContain('id="issue-time-breakdown"');
  });
});
