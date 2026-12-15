import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  getWorkItemSteps,
  latestRestartEventSteps,
  recordAgentUsageSteps,
  takeSpendSplitTurnSteps,
  type Db,
} from "../src/db";
import { decideLinkAsk } from "../src/loop";
import { holdForSpend, itemOverSpendBudget, spendBudgetMicros } from "../src/loop/spend-budget";
import { findOpenQuestion } from "../src/questions";
import {
  describePglite,
  insertWorkItem,
  seed,
  withoutForeignKeys,
  type PgliteTestDb,
} from "./pglite-fixtures";

const open: PgliteTestDb[] = [];
afterEach(async () => {
  for (const handle of open.splice(0)) await handle.close();
});

const BUDGET = 60_000_000;
const payload = { itemId: "item", reason: "findings", fixRounds: 2, fixRoundsAfter: 7 };
const held = { queue: "resume", jobKey: "restart:item:3", payload };
const actor = { workspaceId: "workspace", userId: "user", name: "Pascal" };

async function fixture(connect: () => Promise<PgliteTestDb>) {
  const handle = await connect();
  open.push(handle);
  const db: Db = handle.db;
  await withoutForeignKeys(db);
  await insertWorkItem(db, "item");
  await seed(db, (q) =>
    q.orm
      .update(q.t.workItem)
      .set({ sessionKey: "session", delegatedBy: "pascal" })
      .where(eq(q.t.workItem.id, "item")),
  );
  let count = 0;
  const spend = (amount: number) =>
    db.transaction((q) =>
      recordAgentUsageSteps(q, () => undefined, {
        runId: `run-${count % 2}`,
        generation: null,
        commandId: `command-${++count}`,
        itemId: "item",
        workspaceId: "workspace",
        repository: null,
        agent: "claude",
        model: null,
        accountId: null,
        observedAt: count,
        usage: { cost: { amount, currency: "USD" } },
      }),
    );
  const hold = (split = 0, job = held) =>
    holdForSpend(db, {
      itemId: "item",
      budgetMicros: BUDGET,
      split,
      size: undefined,
      held: job,
      publicUrl: null,
      now: 10,
    });
  const decide = async (decision: "continue" | "split" | "stop") =>
    decideLinkAsk(db, {
      questionId: (await findOpenQuestion(db, "session"))!.id,
      decision,
      note: null,
      answeredBy: "pascal",
      actor,
      now: 20,
    });
  const state = async () => (await db.run((q) => getWorkItemSteps(q, "item")))!.state;
  return { db, spend, hold, decide, state };
}

describePglite((connect) => {
  test("a queued item is held at the budget and Keep going resumes the held job", async () => {
    const { db, spend, hold, decide, state } = await fixture(connect);
    await spend(59);
    expect(await itemOverSpendBudget(db, "item", BUDGET)).toBe(false);
    expect(await hold()).toBe(false);
    await spend(1);
    expect(await itemOverSpendBudget(db, "item", 0)).toBe(false);
    expect(await hold()).toBe(true);
    expect(await state()).toBe("awaiting_input");
    const question = await findOpenQuestion(db, "session");
    expect(question?.options).toEqual(["Keep going (+$60)", "Stop"]);
    expect(question?.body).toContain("Agent spend so far is $60 across 2 runs.");

    await seed(db, (q) =>
      q.orm.insert(q.t.job).values({ ...held, status: "done", runAt: 1, createdAt: 1 }),
    );
    expect(await decide("continue")).toBe("answered");
    expect(await state()).toBe("queued");
    const job = await db.run((q) =>
      q.one(
        q.orm
          .select()
          .from(q.t.job)
          .where(eq(q.t.job.jobKey, `resume:spend:${question!.id}`)),
      ),
    );
    expect(job).toMatchObject({
      queue: "resume",
      status: "pending",
      payload,
    });
    expect(
      await db.run((q) =>
        q.one(q.orm.select().from(q.t.job).where(eq(q.t.job.jobKey, held.jobKey))),
      ),
    ).toMatchObject({ payload: { ...payload, fixRounds: 0 } });
    expect((await db.run((q) => latestRestartEventSteps(q, "item")))?.reason).toBe("findings");

    await spend(59);
    expect(await itemOverSpendBudget(db, "item", 30_000_000)).toBe(false);
    await spend(1);
    expect(await itemOverSpendBudget(db, "item", 30_000_000)).toBe(true);
    expect(await itemOverSpendBudget(db, "item", 200_000_000)).toBe(false);
  });

  test("the budget keeps microdollar precision and 0 turns it off", () => {
    expect([spendBudgetMicros(undefined), spendBudgetMicros(0), spendBudgetMicros(0.001)]).toEqual([
      60_000_000, 0, 1_000,
    ]);
  });

  test("Split allows one turn and Stop ends the item", async () => {
    const { db, spend, hold, decide, state } = await fixture(connect);
    await spend(60);
    expect(await hold(2)).toBe(true);
    expect((await findOpenQuestion(db, "session"))?.options).toEqual([
      "Keep going (+$60)",
      "Split the issue",
      "Stop",
    ]);
    expect(await decide("split")).toBe("answered");
    expect(await state()).toBe("queued");
    expect(await hold(2)).toBe(false);
    expect(await hold(2)).toBe(false);
    await db.run((q) => takeSpendSplitTurnSteps(q, "item"));
    expect(await hold(2)).toBe(true);
    expect(await decide("stop")).toBe("answered");
    expect(await state()).toBe("failed");
  });
});
