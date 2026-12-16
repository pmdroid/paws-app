import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  getWorkItemSteps,
  latestRestartEventSteps,
  openFixRecordsSteps,
  recordAgentUsageSteps,
} from "../src/db";
import { decideLinkAsk } from "../src/loop";
import { holdForSpend } from "../src/loop/spend-budget";
import { findOpenQuestion } from "../src/questions";
import * as f from "./pglite-fixtures";

const open: f.PgliteTestDb[] = [];
afterEach(async () => {
  for (const handle of open.splice(0)) await handle.close();
});

const payload = { itemId: "item", reason: "transient_failure", fixRounds: 2, fixRoundsAfter: 7 };

async function fixture(connect: () => Promise<f.PgliteTestDb>) {
  const handle = await connect();
  open.push(handle);
  const db = handle.db;
  await f.withoutForeignKeys(db);
  await f.insertWorkItem(db, "item");
  await f.seed(db, (q) =>
    q.orm.update(q.t.workItem).set({ sessionKey: "session", delegatedBy: "pascal" }),
  );
  await f.seed(db, (q) =>
    q.orm.insert(q.t.workItemEvent).values({
      ...{ itemId: "item", version: 0, at: 1, fromState: "verifying", toState: "queued" },
      ...{ event: "restart", kind: "restart", reason: "findings" },
    }),
  );
  await f.seed(db, (q) =>
    q.orm.insert(q.t.fixRecord).values({
      ...{ id: "fix", itemId: "item", linearIdentifier: "ACME-1", reason: "ci" },
      ...{ triggers: {}, round: 1, startedAt: 1, headBefore: "abc" },
    }),
  );
  let count = 0;
  const spend = (amount: number, agent = "claude", review = false) =>
    db.transaction((q) =>
      recordAgentUsageSteps(q, () => undefined, {
        ...{ runId: `run-${agent}`, generation: null, commandId: `command-${++count}` },
        ...{ itemId: "item", workspaceId: "workspace", repository: null, agent, model: null },
        ...{ accountId: null, observedAt: count, review },
        usage: { cost: { amount, currency: "USD" } },
      }),
    );
  const hold = async (budgetMicros = 60_000_000) =>
    holdForSpend(db, {
      version: (await db.run((q) => getWorkItemSteps(q, "item")))!.version,
      ...{ itemId: "item", budgetMicros, size: async () => undefined, publicUrl: null, now: 10 },
      held: { queue: "resume", jobKey: "restart:item:3", payload },
    });
  const decide = async (decision: "continue" | "stop") =>
    decideLinkAsk(db, {
      ...{ questionId: (await findOpenQuestion(db, "session"))!.id, decision, note: null },
      ...{ answeredBy: "pascal", actor: { workspaceId: "workspace", userId: "u", name: "P" } },
      now: 20,
    });
  const state = async () => (await db.run((q) => getWorkItemSteps(q, "item")))!.state;
  return { db, spend, hold, decide, state };
}

f.describePglite((connect) => {
  test("two runs and agents add up without reviewer spend, Keep going resumes the held fix with its restart reason and Stop fails", async () => {
    const { db, spend, hold, decide, state } = await fixture(connect);
    await spend(59);
    await spend(100, "codex", true);
    expect(await hold()).toBe(false);
    await spend(1, "codex");
    expect(await hold(0)).toBe(false);
    expect(await hold()).toBe(true);
    expect(await state()).toBe("awaiting_input");
    const question = (await findOpenQuestion(db, "session"))!;
    expect(question.options).toEqual(["Keep going (+$60)", "Stop"]);
    expect(question.body).toContain("Agent spend so far is $60 across 2 runs.");

    expect(await decide("continue")).toBe("answered");
    expect(await state()).toBe("queued");
    const job = await db.run((q) =>
      q.one(
        q.orm
          .select()
          .from(q.t.job)
          .where(eq(q.t.job.jobKey, `resume:spend:${question.id}`)),
      ),
    );
    expect(job).toMatchObject({ queue: "resume", payload: { ...payload, fixRounds: 0 } });
    expect((await db.run((q) => latestRestartEventSteps(q, "item")))?.reason).toBe("findings");
    expect((await db.run((q) => openFixRecordsSteps(q, "item"))).map(({ id }) => id)).toEqual([
      "fix",
    ]);

    await spend(59);
    expect(await hold(30_000_000)).toBe(false);
    await spend(1);
    expect(await hold(200_000_000)).toBe(true);
    expect(await decide("continue")).toBe("answered");
    await spend(80);
    expect(await hold()).toBe(false);
    await spend(120);
    expect(await hold()).toBe(true);
    expect(await decide("continue")).toBe("answered");
    expect(await hold()).toBe(false);
    await spend(60);
    expect(await hold()).toBe(true);
    expect(await decide("stop")).toBe("answered");
    expect(await state()).toBe("failed");
  });
});
