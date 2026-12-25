import { expect, test } from "bun:test";
import { readAlerts } from "../src/alerts";
import { checkCostBudgets } from "../src/costs";
import { saveCostBudgetSteps, type Db } from "../src/db";
import { describeSharedPglite, seed } from "./pglite-fixtures";

const workspaceId = "workspace";
const DEC = Date.parse("2026-12-10T12:00:00Z");
let next = 0;

const budget = (db: Db, usd: number | null) =>
  db.run((q) =>
    saveCostBudgetSteps(q, {
      workspaceId,
      monthlyMicros: usd === null ? null : usd * 1_000_000,
      updatedBy: null,
      now: 0,
    }),
  );

const spend = (
  db: Db,
  usd: number,
  at = DEC,
  extra: {
    billing?: "included" | "pay_per_use";
    currency?: string | null;
    costMicros?: bigint | null;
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

const runnerCost = (db: Db, usd: number) =>
  seed(
    db,
    (q) =>
      q.orm.insert(q.t.runner).values({
        id: "runner",
        name: "Runner",
        workspaceId,
        ownerUserId: "admin",
        status: "active",
        createdAt: 0,
      }),
    (q) =>
      q.orm.insert(q.t.infraCost).values({
        day: "2026-12-10",
        sourceId: "runner",
        kind: "runner",
        itemId: "item",
        seconds: 10n,
        amountMicros: BigInt(usd * 1_000_000),
      }),
  );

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
      id: "cost_budget:100",
      severity: "critical",
      title: "100% of the monthly budget is used",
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
    expect((await budgetAlerts(db())).map((alert) => alert.id)).toEqual(["cost_budget:80"]);
    await budget(db(), 150);
    expect((await checkCostBudgets(db(), DEC)).map((row) => row.level)).toEqual([100]);
  });

  test("a new UTC month starts with no levels", async () => {
    const lastMinute = Date.parse("2026-12-31T23:59:00Z");
    const january = Date.parse("2027-01-01T00:30:00Z");
    await budget(db(), 100);
    await spend(db(), 60, lastMinute);
    expect((await checkCostBudgets(db(), lastMinute)).map((row) => row.level)).toEqual([50]);
    expect(await checkCostBudgets(db(), january)).toEqual([]);
    expect(await budgetAlerts(db(), january)).toEqual([]);
    await spend(db(), 55, january);
    expect(await checkCostBudgets(db(), january)).toEqual([
      { workspaceId, month: "2027-01", level: 50 },
    ]);
  });

  test("unknown costs give the known amount as at least and other currencies are named", async () => {
    await budget(db(), 100);
    await spend(db(), 50);
    await spend(db(), 0, DEC, { costMicros: null, currency: null });
    await spend(db(), 70, DEC, { currency: "EUR" });
    expect((await checkCostBudgets(db(), DEC)).map((row) => row.level)).toEqual([50]);
    const [alert] = await budgetAlerts(db());
    expect(alert!.detail).toContain("at least $50.00 of the $100.00");
    expect(alert!.detail).toContain("Some costs are unknown");
    expect(alert!.detail).toContain("EUR 70.00");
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
