import { describe, expect, test } from "bun:test";
import { movesOf } from "../../../core";
import { savedMove } from "../../test/place";
import type { Where } from "../work-place";
import { TEST_VMS } from "../../../../test/vm-providers";
import type { ItemAgentUsageRow, ItemInfraCostRow, ItemIssueVmRuntime } from "../../../db";
import { issueVmRate } from "./time-cost-reads";
import { TIME_COST_INTERVAL_LIMIT, timeCostFor, type TimeCostSubject } from "./time-costs";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 11, 1, 10);

type Change = TimeCostSubject["events"][number];

function change(at: number, from: Where, to: Where, extra: Partial<Change> = {}): Change {
  return {
    at,
    ...savedMove(from, to),
    event: "dispatched",
    kind: "transition",
    reason: null,
    ...extra,
  };
}

function subject(
  events: Change[],
  extra: Partial<TimeCostSubject> = {},
  id = "item-1",
): TimeCostSubject {
  return {
    workItemId: id,
    role: "issue",
    key: id,
    title: `Task ${id}`,
    state: movesOf(events).at(-1)?.to ?? "slot",
    createdAt: T0,
    events,
    ...extra,
  };
}

function usage(id: string, at: number, extra: Partial<ItemAgentUsageRow> = {}): ItemAgentUsageRow {
  return {
    id,
    itemId: "item-1",
    workspaceId: "workspace",
    commandId: `command-${id}`,
    observedAt: at,
    costMicros: 1_000_000,
    currency: "USD",
    estimateMicros: null,
    estimable: false,
    turn: true,
    ...extra,
  };
}

function vm(
  id: string,
  awake: ItemIssueVmRuntime["awake"],
  extra: Partial<ItemIssueVmRuntime> = {},
): ItemIssueVmRuntime {
  return {
    id,
    itemId: "item-1",
    workspaceId: "workspace",
    provider: "harbor",
    state: "asleep",
    createdAt: awake[0]?.startedAt ?? T0,
    stateAt: T0,
    deletedAt: null,
    spec: null,
    provisionedSize: null,
    awake,
    ...extra,
  };
}

const none = { agent: [], vms: [], ledger: [], ledgerDays: [] };

describe("state intervals", () => {
  test("a state entered again, a retry and a pause each get their own interval", () => {
    const model = timeCostFor(
      [
        subject([
          change(T0 + 5 * MIN, "slot", "agent", { event: "dispatched" }),
          change(T0 + 20 * MIN, "agent", "closeout", { event: "turn_ended" }),
          change(T0 + 25 * MIN, "closeout", "slot", {
            event: "restart",
            kind: "restart",
            reason: "findings",
          }),
          change(T0 + 27 * MIN, "slot", "agent", { event: "dispatched" }),
          change(T0 + 35 * MIN, "agent", "resume", { event: "pause" }),
          change(T0 + 50 * MIN, "resume", "agent", { event: "resume" }),
          change(T0 + 60 * MIN, "agent", "merged", { event: "merge_accepted" }),
        ]),
      ],
      none,
      T0 + 10 * HOUR,
      issueVmRate,
    );
    const item = model.items[0]!;
    expect(item.intervals.map(({ state, ms, entry }) => [state, ms / MIN, entry])).toEqual([
      ["slot", 5, 1],
      ["agent", 15, 1],
      ["closeout", 5, 1],
      ["slot", 2, 2],
      ["agent", 8, 2],
      ["resume", 15, 1],
      ["agent", 10, 3],
      ["merged", 0, 1],
    ]);
    const retry = item.intervals[3]!;
    expect([retry.kind, retry.reason, retry.event]).toEqual(["restart", "findings", "restart"]);
    expect(item.intervals[0]!.event).toBeNull();
    expect(item.states.find((entry) => entry.state === "agent")).toMatchObject({
      ms: 33 * MIN,
      entries: 3,
    });
    expect(item.states.reduce((sum, entry) => sum + entry.ms, 0)).toBe(60 * MIN);
  });

  test("a finished item's figures stop at its terminal state, however late it is read", () => {
    const events = [
      change(T0 + 5 * MIN, "slot", "agent"),
      change(T0 + 30 * MIN, "agent", "cancelled"),
    ];
    const early = timeCostFor([subject(events)], none, T0 + HOUR, issueVmRate);
    const late = timeCostFor([subject(events)], none, T0 + 30 * DAY, issueVmRate);
    expect(late.issue.elapsed).toEqual(early.issue.elapsed);
    expect(late.issue.elapsed).toMatchObject({ ms: 30 * MIN, open: false });
    expect(late.items[0]!.intervals.at(-1)).toMatchObject({
      state: "cancelled",
      ms: 0,
      endedAt: new Date(T0 + 30 * MIN).toISOString(),
    });
  });

  test("an open item counts up to the read time and its current interval has no end", () => {
    const model = timeCostFor(
      [subject([change(T0 + 5 * MIN, "slot", "agent")])],
      none,
      T0 + 45 * MIN,
      issueVmRate,
    );
    expect(model.issue.elapsed).toMatchObject({ ms: 45 * MIN, open: true });
    expect(model.items[0]!.intervals.at(-1)).toMatchObject({ state: "agent", endedAt: null });
    expect(model.asOf).toBe(new Date(T0 + 45 * MIN).toISOString());
  });

  test("an item with no history spends its whole life in its current state", () => {
    const model = timeCostFor([subject([])], none, T0 + 10 * MIN, issueVmRate);
    expect(model.items[0]!.intervals).toMatchObject([{ state: "slot", ms: 10 * MIN }]);
    expect(model.issue.agent).toMatchObject({ records: 0, status: "none", amounts: [] });
    expect(model.issue.vm).toMatchObject({ runtimeMs: 0, status: "none", amounts: [] });
    expect(model.issue.runner.status).toBe("none");
    expect(model.issue.combined).toEqual({ amounts: [], complete: true });
  });

  test("lists only the newest intervals but totals every one", () => {
    const events: Change[] = [];
    for (let index = 0; index < TIME_COST_INTERVAL_LIMIT + 10; index += 1)
      events.push(
        change(
          T0 + (index + 1) * MIN,
          index % 2 === 0 ? "slot" : "agent",
          index % 2 === 0 ? "agent" : "slot",
        ),
      );
    const item = timeCostFor([subject(events)], none, T0 + DAY, issueVmRate).items[0]!;
    expect(item.intervals).toHaveLength(TIME_COST_INTERVAL_LIMIT);
    expect(item.intervalsOmitted).toBe(11);
    expect(item.states.reduce((sum, entry) => sum + entry.entries, 0)).toBe(
      TIME_COST_INTERVAL_LIMIT + 11,
    );
  });
});

describe("issue VM runtime", () => {
  const events = [
    change(T0 + 10 * MIN, "slot", "agent"),
    change(T0 + 70 * MIN, "agent", "answer", { kind: "ask", reason: "question" }),
    change(T0 + 130 * MIN, "answer", "agent"),
    change(T0 + 190 * MIN, "agent", "merged"),
  ];

  test("comes from awake intervals: waiting before creation, sleep, wake and replacement", () => {
    const vms = [
      vm("vm-1", [
        { id: "a1", startedAt: T0 + 20 * MIN, endedAt: T0 + 80 * MIN, hourlyUsd: 1 },
        { id: "a2", startedAt: T0 + 130 * MIN, endedAt: T0 + 140 * MIN, hourlyUsd: 1 },
      ]),
      vm("vm-2", [{ id: "b1", startedAt: T0 + 135 * MIN, endedAt: T0 + 200 * MIN, hourlyUsd: 2 }]),
    ];
    const model = timeCostFor([subject(events)], { ...none, vms }, T0 + DAY, issueVmRate);
    const item = model.items[0]!;
    expect(model.issue.vm.runtimeMs).toBe((60 + 70) * MIN);
    expect(model.issue.vm.vms).toBe(2);
    expect(item.intervals.map(({ state, vmMs }) => [state, vmMs / MIN])).toEqual([
      ["slot", 0],
      ["agent", 50],
      ["answer", 10],
      ["agent", 60],
      ["merged", 10],
    ]);
    expect(item.intervals.reduce((sum, entry) => sum + entry.vmMs, 0)).toBe(
      model.issue.vm.runtimeMs,
    );
    const micros = Math.round((70 / 60) * 1_000_000) + Math.round((65 / 60) * 2_000_000);
    expect(model.issue.vm.amounts).toEqual([{ currency: "USD", micros, estimatedMicros: micros }]);
    expect(model.issue.vm.status).toBe("estimated");
  });

  test("an open awake interval counts to the read time only while the VM is live", () => {
    const awake = [{ id: "a", startedAt: T0 + 20 * MIN, endedAt: null, hourlyUsd: 1 }];
    const live = timeCostFor(
      [subject(events.slice(0, 1))],
      { ...none, vms: [vm("vm", awake, { state: "awake" })] },
      T0 + 50 * MIN,
      issueVmRate,
    );
    expect(live.issue.vm.runtimeMs).toBe(30 * MIN);
    const gone = timeCostFor(
      [subject(events.slice(0, 1))],
      { ...none, vms: [vm("vm", awake, { state: "deleted", deletedAt: T0 + 40 * MIN })] },
      T0 + 5 * HOUR,
      issueVmRate,
    );
    expect(gone.issue.vm.runtimeMs).toBe(20 * MIN);
  });

  test("an installed provider's awake VM has a price, and one the ledger covers has none of its own", () => {
    const [shipped]: NonNullable<Parameters<typeof issueVmRate>[2]> = TEST_VMS;
    const price = { hourlyUsd: 0.4, stoppedHourlyUsd: 0 };
    const acme = {
      ...shipped!,
      id: "acme-vm",
      catalogue: {
        ...shipped!.catalogue,
        price: () => price,
        smallest: () => ({ cpu: 4, memoryGb: 8, diskGb: 50, ...price }),
      },
    };
    const billed = {
      ...acme,
      allocationLedger: true as const,
      catalogue: { ...acme.catalogue, billedWhile: "exists" as const },
    };
    const awake = { id: "a", startedAt: T0, endedAt: T0 + HOUR, hourlyUsd: null };
    const rented = { ...vm("vm", [awake]), provider: "acme-vm" };
    expect(issueVmRate(rented, awake, [acme])).toBe(0.4);
    expect(issueVmRate(rented, { ...awake, hourlyUsd: 0.3 }, [acme])).toBe(0.3);
    expect(issueVmRate(rented, awake, [billed])).toBeNull();
    expect(issueVmRate(rented, awake, [])).toBeNull();
  });

  test("ledger days replace estimates; later time is estimated and flagged", () => {
    const start = Date.UTC(2026, 11, 1, 22);
    const vms = [
      vm("vm", [{ id: "a", startedAt: start, endedAt: start + 4 * HOUR, hourlyUsd: 1 }]),
    ];
    const ledger: ItemInfraCostRow[] = [
      {
        day: "2026-12-01",
        kind: "issue_vm",
        sourceId: "vm",
        itemId: "item-1",
        seconds: 7200,
        micros: 2_000_000,
        currency: "USD",
      },
    ];
    const model = timeCostFor(
      [subject([], { createdAt: start })],
      { ...none, vms, ledger, ledgerDays: ["2026-12-01"] },
      start + DAY,
      issueVmRate,
    );
    expect(model.ledgerThrough).toBe("2026-12-01");
    expect(model.issue.vm.amounts).toEqual([
      { currency: "USD", micros: 4_000_000, estimatedMicros: 2_000_000 },
    ]);
    expect(model.issue.vm.status).toBe("estimated");
    const priced = timeCostFor(
      [subject([], { createdAt: start })],
      { ...none, vms, ledger, ledgerDays: ["2026-12-01", "2026-12-02"] },
      start + DAY,
      issueVmRate,
    );
    expect(priced.issue.vm.amounts).toEqual([
      { currency: "USD", micros: 2_000_000, estimatedMicros: 0 },
    ]);
    expect(priced.issue.vm.status).toBe("reported");
  });

  test("names each distinct hourly rate the VM runtime was priced at", () => {
    const awake = [
      { id: "a", startedAt: T0, endedAt: T0 + HOUR, hourlyUsd: 0.6 },
      { id: "b", startedAt: T0 + 2 * HOUR, endedAt: T0 + 3 * HOUR, hourlyUsd: 1.2 },
      { id: "c", startedAt: T0 + 4 * HOUR, endedAt: T0 + 5 * HOUR, hourlyUsd: 0.6 },
    ];
    const model = timeCostFor(
      [subject([])],
      { ...none, vms: [vm("vm", awake)] },
      T0 + 6 * HOUR,
      issueVmRate,
    );
    expect(model.issue.vm.rates).toEqual([
      { currency: "USD", hourlyMicros: 600_000 },
      { currency: "USD", hourlyMicros: 1_200_000 },
    ]);
  });

  test("time Paws can't price is unreported, never zero; host time is a runner charge", () => {
    const awake = [{ id: "a", startedAt: T0, endedAt: T0 + HOUR, hourlyUsd: null }];
    const hetzner = timeCostFor(
      [subject([])],
      { ...none, vms: [vm("vm", awake, { provider: "hetzner" })] },
      T0 + 2 * HOUR,
      issueVmRate,
    );
    expect(hetzner.issue.vm).toMatchObject({
      runtimeMs: HOUR,
      unpricedMs: HOUR,
      amounts: [],
      status: "unreported",
    });
    expect(hetzner.issue.combined.complete).toBe(false);
    expect(hetzner.issue.vm.rates).toEqual([]);
    const host = timeCostFor(
      [subject([])],
      {
        ...none,
        vms: [vm("vm", awake, { provider: "host" })],
        ledger: [
          {
            day: "2026-12-01",
            kind: "runner",
            sourceId: "runner",
            itemId: "item-1",
            seconds: 3600,
            micros: 500_000,
            currency: "USD",
          },
        ],
      },
      T0 + 2 * HOUR,
      issueVmRate,
    );
    expect(host.issue.vm).toMatchObject({ runtimeMs: HOUR, unpricedMs: 0, status: "none" });
    expect(host.issue.vm.rates).toEqual([]);
    expect(host.issue.runner).toEqual({
      amounts: [{ currency: "USD", micros: 500_000, estimatedMicros: 0 }],
      ms: HOUR,
      status: "reported",
    });
    expect(host.issue.combined.amounts).toEqual([]);
  });
});

describe("agent spend", () => {
  const events = [
    change(T0 + 10 * MIN, "slot", "agent"),
    change(T0 + 40 * MIN, "agent", "closeout"),
  ];

  test("turns and amounts follow the state they were observed in", () => {
    const rows = [
      usage("u1", T0 + 15 * MIN),
      usage("u1b", T0 + 16 * MIN, { commandId: "command-u1", costMicros: 500_000 }),
      usage("u2", T0 + 45 * MIN, { turn: false, costMicros: 250_000 }),
    ];
    const item = timeCostFor([subject(events)], { ...none, agent: rows }, T0 + HOUR, issueVmRate)
      .items[0]!;
    expect(item.totals.agent).toEqual({
      turns: 1,
      records: 3,
      unreported: 0,
      amounts: [{ currency: "USD", micros: 1_750_000, estimatedMicros: 0 }],
      status: "reported",
    });
    expect(item.states.map(({ state, turns, agent }) => [state, turns, agent])).toEqual([
      ["slot", 0, []],
      ["agent", 1, [{ currency: "USD", micros: 1_500_000, estimatedMicros: 0 }]],
      ["closeout", 0, [{ currency: "USD", micros: 250_000, estimatedMicros: 0 }]],
    ]);
  });

  test("tells a reported zero, an estimate and an unreported amount apart", () => {
    const read = (rows: ItemAgentUsageRow[]) =>
      timeCostFor([subject(events)], { ...none, agent: rows }, T0 + HOUR, issueVmRate).issue.agent;
    expect(read([usage("zero", T0, { costMicros: 0 })])).toMatchObject({
      status: "reported",
      amounts: [{ currency: "USD", micros: 0, estimatedMicros: 0 }],
    });
    const estimated = { costMicros: null, currency: null, estimable: true, estimateMicros: 300 };
    expect(read([usage("e", T0, estimated)])).toMatchObject({
      status: "estimated",
      amounts: [{ currency: "USD", micros: 300, estimatedMicros: 300 }],
    });
    const unreported = { costMicros: null, currency: null };
    expect(read([usage("n", T0, unreported)])).toMatchObject({
      status: "unreported",
      unreported: 1,
      amounts: [],
    });
    expect(read([usage("n", T0, unreported), usage("r", T0)])).toMatchObject({
      status: "partial",
      unreported: 1,
    });
  });

  test("never sums different currencies, and combined adds only agent and VM spend", () => {
    const rows = [usage("usd", T0), usage("eur", T0, { currency: "EUR", costMicros: 2_000_000 })];
    const vms = [vm("vm", [{ id: "a", startedAt: T0, endedAt: T0 + HOUR, hourlyUsd: 1 }])];
    const ledger: ItemInfraCostRow[] = [
      {
        day: "2026-12-01",
        kind: "runner",
        sourceId: "runner",
        itemId: "item-1",
        seconds: 60,
        micros: 9_000_000,
        currency: "USD",
      },
    ];
    const model = timeCostFor(
      [subject(events)],
      { agent: rows, vms, ledger, ledgerDays: [] },
      T0 + HOUR,
      issueVmRate,
    );
    expect(model.issue.agent.amounts).toEqual([
      { currency: "EUR", micros: 2_000_000, estimatedMicros: 0 },
      { currency: "USD", micros: 1_000_000, estimatedMicros: 0 },
    ]);
    expect(model.issue.combined).toEqual({
      amounts: [
        { currency: "EUR", micros: 2_000_000, estimatedMicros: 0 },
        { currency: "USD", micros: 2_000_000, estimatedMicros: 1_000_000 },
      ],
      complete: true,
    });
    expect(model.issue.runner.amounts).toEqual([
      { currency: "USD", micros: 9_000_000, estimatedMicros: 0 },
    ]);
  });
});

describe("scope", () => {
  test("earlier sessions and siblings: wall time once, shared records once", () => {
    const current = subject([change(T0 + HOUR, "slot", "agent")], {
      createdAt: T0 + 30 * MIN,
    });
    const earlier = subject(
      [change(T0 + 10 * MIN, "slot", "agent"), change(T0 + 40 * MIN, "agent", "cancelled")],
      { role: "earlier", workItemId: "item-0", key: "item-1" },
      "item-0",
    );
    const sibling = subject([change(T0 + 50 * MIN, "slot", "agent")], {
      role: "sibling",
      workItemId: "item-2",
      key: "item-2",
      createdAt: T0 + 20 * MIN,
    });
    const shared = usage("shared", T0 + 70 * MIN);
    const model = timeCostFor(
      [current, earlier, sibling],
      {
        agent: [
          shared,
          shared,
          usage("old", T0 + 20 * MIN, { itemId: "item-0" }),
          usage("sib", T0 + 60 * MIN, { itemId: "item-2" }),
          // Invariant: A record for an item outside the scope never counts.
          usage("foreign", T0 + 60 * MIN, { itemId: "other-workspace-item" }),
        ],
        vms: [],
        ledger: [],
        ledgerDays: [],
      },
      T0 + 2 * HOUR,
      issueVmRate,
    );
    expect(model.issue.elapsed).toMatchObject({ ms: 2 * HOUR, open: true });
    expect(model.issue.agent).toMatchObject({ records: 2, turns: 2 });
    expect(model.group?.agent).toMatchObject({ records: 3, turns: 3 });
    expect(model.group?.elapsed?.ms).toBe(2 * HOUR);
    const sum = model.items.reduce((total, item) => total + item.totals.elapsed!.ms, 0);
    expect(sum).toBeGreaterThan(model.group!.elapsed!.ms);
    expect(
      model.items.map((item) => [item.workItemId, item.role, item.totals.agent.records]),
    ).toEqual([
      ["item-1", "issue", 1],
      ["item-0", "earlier", 1],
      ["item-2", "sibling", 1],
    ]);
  });

  test("leaves the group out when nothing was delegated with the issue", () => {
    const model = timeCostFor([subject([])], none, T0 + MIN, issueVmRate);
    expect(model.group).toBeUndefined();
  });
});
