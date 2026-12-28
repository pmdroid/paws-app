import { expect, test } from "bun:test";
import { readAlerts } from "../src/alerts";
import { checkCostBudgets, COST_BUDGET_PATH, handleCostBudgetRequest } from "../src/costs";
import { recordCostBudgetLevelsSteps, saveCostBudgetSteps, type Db } from "../src/db";
import { describeSharedPglite, seed } from "./pglite-fixtures";

const workspaceId = "workspace";
const DEC = Date.parse("2026-12-10T12:00:00Z");
let next = 0;

const budget = (db: Db, usd: number | null, now = 0) =>
  db.run((q) =>
    saveCostBudgetSteps(q, {
      workspaceId,
      monthlyMicros: usd === null ? null : usd * 1_000_000,
      updatedBy: null,
      now,
    }),
  );

const spend = (
  db: Db,
  usd: number,
  at = DEC,
  extra: {
    billing?: "included" | "pay_per_use" | null;
    currency?: string | null;
    costMicros?: bigint | null;
    model?: string;
    inputTokens?: number;
  } = {},
) => {
  const id = `turn-${++next}`;
  return seed(db, (q) =>
    q.orm.insert(q.t.agentUsage).values({
      id,
      commandId: id,
      workspaceId,
      itemId: "item",
      agent: "codex",
      reported: true,
      observedAt: at,
      currency: "USD",
      billing: "pay_per_use",
      costMicros: BigInt(usd * 1_000_000),
      ...extra,
    }),
  );
};

const runnerCost = (db: Db, usd: number, day = "2026-12-10") =>
  seed(
    db,
    (q) =>
      q.orm
        .insert(q.t.runner)
        .values({
          id: "runner",
          name: "Runner",
          workspaceId,
          ownerUserId: "admin",
          status: "active",
          createdAt: 0,
        })
        .onConflictDoNothing(),
    (q) =>
      q.orm.insert(q.t.infraCost).values({
        day,
        sourceId: "runner",
        kind: "runner",
        itemId: "item",
        seconds: 10n,
        amountMicros: BigInt(usd * 1_000_000),
      }),
  );

const admin = { role: "admin", userId: null, workspaceId } as never;
const member = { role: "member", userId: null, workspaceId } as never;
async function call(db: Db, principal: never, body?: unknown, token = "csrf") {
  const url = `http://127.0.0.1:8787${COST_BUDGET_PATH}`;
  const headers = { "x-paws-csrf": token, "content-type": "application/json" };
  const init = body ? { method: "PUT", headers, body: JSON.stringify(body) } : { headers };
  const request = new Request(url, init);
  const response = await handleCostBudgetRequest(request, db, principal, "csrf", undefined, DEC);
  return [response.status, await response.json()];
}

const budgetAlerts = async (db: Db, now = DEC) =>
  (await readAlerts(db, now, undefined, undefined, workspaceId)).filter((alert) =>
    alert.id.startsWith("cost_budget:"),
  );

describeSharedPglite((db) => {
  test("with no budget nothing is raised or shown", async () => {
    await spend(db(), 500);
    expect(await checkCostBudgets(db(), DEC)).toEqual([]);
    await budget(db(), null);
    expect(await checkCostBudgets(db(), DEC)).toEqual([]);
    expect(await budgetAlerts(db())).toEqual([]);
  });

  test("each level is raised once from paid agent, runner and VM costs", async () => {
    await budget(db(), 100);
    await spend(db(), 30);
    expect(await checkCostBudgets(db(), DEC)).toEqual([]);
    await spend(db(), 25);
    expect(await checkCostBudgets(db(), DEC)).toEqual([
      { workspaceId, month: "2026-12", level: 50 },
    ]);
    expect(await checkCostBudgets(db(), DEC + 3_600_000)).toEqual([]);
    await runnerCost(db(), 30);
    await spend(db(), 40, DEC, { billing: "included" });
    expect((await checkCostBudgets(db(), DEC)).map((row) => row.level)).toEqual([80]);
    await spend(db(), 15);
    expect((await checkCostBudgets(db(), DEC)).map((row) => row.level)).toEqual([100]);
    const [alert] = await budgetAlerts(db());
    expect(alert).toMatchObject({
      id: "cost_budget:2026-12:100",
      severity: "critical",
      title: "100% of the 2026-12 budget is used",
    });
    expect(alert!.detail).toContain("are $100.00 of the $100.00 monthly budget");
  });

  test("a changed budget works the levels out again without announcing one twice", async () => {
    await budget(db(), 100);
    await spend(db(), 85);
    expect((await checkCostBudgets(db(), DEC)).map((row) => row.level)).toEqual([50, 80]);
    await budget(db(), 200);
    expect(await checkCostBudgets(db(), DEC)).toEqual([]);
    expect(await budgetAlerts(db())).toEqual([]);
    await spend(db(), 85);
    expect(await checkCostBudgets(db(), DEC)).toEqual([]);
    expect((await budgetAlerts(db())).map((alert) => alert.id)).toEqual(["cost_budget:2026-12:80"]);
    await budget(db(), 150);
    expect((await checkCostBudgets(db(), DEC)).map((row) => row.level)).toEqual([100]);
    const stale = { workspaceId, monthlyMicros: 100_000_000, month: "2026-12", now: DEC };
    expect(
      await db().transaction((q) =>
        recordCostBudgetLevelsSteps(q, { ...stale, reached: [50, 80, 100], detail: "" }),
      ),
    ).toEqual([]);
  });

  test("a new UTC month starts with no levels and late ledger days still count", async () => {
    const lastMinute = Date.parse("2026-12-31T23:59:00Z");
    const january = Date.parse("2027-01-01T00:30:00Z");
    await budget(db(), 100);
    await spend(db(), 60, lastMinute);
    expect((await checkCostBudgets(db(), lastMinute)).map((row) => row.level)).toEqual([50]);
    await runnerCost(db(), 25, "2026-12-31");
    expect(await checkCostBudgets(db(), january)).toEqual([
      { workspaceId, month: "2026-12", level: 80 },
    ]);
    expect((await budgetAlerts(db(), january)).map((alert) => alert.id)).toEqual([
      "cost_budget:2026-12:80",
    ]);
    await spend(db(), 55, january);
    expect(await checkCostBudgets(db(), january)).toEqual([
      { workspaceId, month: "2027-01", level: 50 },
    ]);
    const later = Date.parse("2027-01-03T01:00:00Z");
    expect((await budgetAlerts(db(), later)).map((alert) => alert.id)).toEqual([
      "cost_budget:2027-01:50",
    ]);
  });

  test("a budget set in a new month isn't held against the month before", async () => {
    const january = Date.parse("2027-01-01T09:00:00Z");
    await spend(db(), 500);
    await budget(db(), 100, january);
    expect(await checkCostBudgets(db(), january)).toEqual([]);
    expect(await budgetAlerts(db(), january)).toEqual([]);
  });

  test("a VM without a known price makes the amount at least", async () => {
    await budget(db(), 100);
    await spend(db(), 60);
    await seed(
      db(),
      (q) =>
        q.orm.insert(q.t.issueVm).values({
          ...{ id: "vm", itemId: "item", memberUserId: "admin", provider: "removed", workspaceId },
          ...{ state: "asleep", createdAt: DEC - 1, stateAt: DEC },
        }),
      (q) =>
        q.orm
          .insert(q.t.issueVmAwake)
          .values({ id: "awake", issueVmId: "vm", startedAt: DEC - 3_600_000, endedAt: DEC }),
    );
    await checkCostBudgets(db(), DEC);
    expect((await budgetAlerts(db()))[0]!.detail).toContain("at least $60.00");
  });

  test("unknown costs give the known amount as at least and other currencies are named", async () => {
    await budget(db(), 100);
    await spend(db(), 50);
    await spend(db(), 0, DEC, { costMicros: null, currency: null });
    await spend(db(), 70, DEC, { currency: "EUR" });
    await seed(db(), (q) =>
      q.orm.insert(q.t.modelsDevPrice).values({
        agent: "codex",
        model: "priced",
        inputMicros: 10_000_000,
        cachedReadMicros: 0,
        cachedWriteMicros: null,
        outputMicros: 0,
        fetchedAt: 0,
      }),
    );
    await spend(db(), 0, DEC, { costMicros: null, model: "priced", inputTokens: 10 });
    expect((await checkCostBudgets(db(), DEC)).map((row) => row.level)).toEqual([50]);
    const [alert] = await budgetAlerts(db());
    expect(alert!.detail).toContain("at least $50.00 of the $100.00");
    expect(alert!.detail).toContain("Some costs are unknown");
    expect(alert!.detail).toContain("EUR 70.00");
  });

  test("a turn with unknown billing makes the amount at least", async () => {
    await budget(db(), 100);
    await spend(db(), 50);
    await spend(db(), 0, DEC, { billing: null, costMicros: null });
    await checkCostBudgets(db(), DEC);
    expect((await budgetAlerts(db()))[0]!.detail).toContain("at least $50.00");
  });

  test("an admin sets, reads and clears the budget, and a bad amount changes nothing", async () => {
    expect(await call(db(), admin)).toEqual([200, { monthlyUsd: null }]);
    expect(await call(db(), admin, { monthlyUsd: 250.5 })).toEqual([200, { monthlyUsd: 250.5 }]);
    for (const monthlyUsd of [0, -1, 1.005, "10"])
      expect((await call(db(), admin, { monthlyUsd }))[0]).toBe(400);
    expect((await call(db(), admin, { monthlyUsd: 1 }, "wrong"))[0]).toBe(403);
    expect([
      (await call(db(), member))[0],
      (await call(db(), member, { monthlyUsd: 1 }))[0],
    ]).toEqual([403, 403]);
    expect(await call(db(), admin)).toEqual([200, { monthlyUsd: 250.5 }]);
    expect(await call(db(), admin, { monthlyUsd: null })).toEqual([200, { monthlyUsd: null }]);
  });

  test("saving another budget updates the alert at once", async () => {
    await spend(db(), 85);
    await call(db(), admin, { monthlyUsd: 100 });
    expect((await budgetAlerts(db()))[0]!.detail).toContain("$85.00 of the $100.00");
    await call(db(), admin, { monthlyUsd: 150 });
    expect(await budgetAlerts(db())).toMatchObject([
      { id: "cost_budget:2026-12:50", detail: expect.stringContaining("of the $150.00") },
    ]);
    await call(db(), admin, { monthlyUsd: 1000 });
    expect(await budgetAlerts(db())).toEqual([]);
  });

  test("two processes checking at once raise each level once", async () => {
    await budget(db(), 100);
    await spend(db(), 90);
    const raised = (await Promise.all([checkCostBudgets(db(), DEC), checkCostBudgets(db(), DEC)]))
      .flat()
      .map((row) => row.level)
      .sort();
    expect(raised).toEqual([50, 80]);
  });
});
