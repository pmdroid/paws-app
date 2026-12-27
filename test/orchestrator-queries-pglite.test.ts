import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { JOB_KIND } from "../src/core";
import {
  cancelPendingItemJobsSteps,
  dropUnsentSessionActivitySteps,
  hasOpenItemJobSteps,
  itemDelegationIssueIdSteps,
  itemParentTaskKeySteps,
  landedItemBlockersSteps,
  latestRestartEventSteps,
  latestRunningAnswerSteps,
  linearOutboxKeyedSteps,
  recentRepositoryNamesSteps,
  saveItemDependenciesSteps,
  type Db,
  type Q,
} from "../src/db";
import {
  describePglite,
  insertWorkItem,
  json,
  seed,
  withoutForeignKeys,
  type PgliteTestDb,
} from "./pglite-fixtures";

const opened: PgliteTestDb[] = [];
afterEach(async () => {
  for (const handle of opened.splice(0)) await handle.close();
});

async function connect(open: () => Promise<PgliteTestDb>, ...items: string[]): Promise<Db> {
  const handle = await open();
  opened.push(handle);
  for (const [index, id] of items.entries()) await insertWorkItem(handle.db, id, index);
  await withoutForeignKeys(handle.db);
  return handle.db;
}

const item = (id: string, fields: Record<string, unknown>) => (q: Q) =>
  q.orm.update(q.t.workItem).set(fields).where(eq(q.t.workItem.id, id));

const issue = (issueExternalId: string) => ({
  linearIssueId: null,
  linearIdentifier: null,
  issueProvider: "tracker",
  issueInstance: "tracker",
  issueExternalId,
  issueKey: issueExternalId,
});

describePglite((open) => {
  test("a dependency hands off the latest landed work item behind each blocker", async () => {
    const db = await connect(open, "old", "blocker", "running", "blocked", "elsewhere");
    await seed(
      db,
      item("old", { ...issue("issue-1"), state: "merged" }),
      item("blocker", { ...issue("issue-1"), state: "merged", currentRunId: "run" }),
      item("running", { ...issue("issue-2"), state: "running" }),
      item("elsewhere", { ...issue("issue-3"), state: "merged" }),
      (q) =>
        q.orm.insert(q.t.run).values({
          id: "run",
          itemId: "blocker",
          kind: "implement",
          agent: "codex",
          status: "ended",
          checkpoint: json(db, { resultBody: "Done." }),
          createdAt: 0,
          updatedAt: 0,
        }),
    );
    await db.transaction((q) =>
      saveItemDependenciesSteps(q, "blocked", [
        { kind: "tracker", ref: "issue-1" },
        { kind: "tracker", ref: "issue-2" },
      ]),
    );
    const [landed, ...others] = await db.run((q) => landedItemBlockersSteps(q, "blocked"));
    expect(others).toEqual([]);
    expect(landed).toMatchObject({ id: "blocker", identifier: "issue-1" });
    expect(JSON.parse(landed!.checkpoint!)).toEqual({ resultBody: "Done." });
    await seed(db, item("blocker", { state: "cancelled" }));
    expect(await db.run((q) => landedItemBlockersSteps(q, "blocked"))).toEqual([
      { id: "old", identifier: "issue-1", checkpoint: null },
    ]);
  });

  test("an item's task key and delegation issue come from its brief", async () => {
    const db = await connect(open, "a");
    await seed(
      db,
      item("a", { taskKey: "task:item:issue-a", brief: json(db, { epic: { issueId: "epic" } }) }),
    );
    expect(await db.run((q) => itemParentTaskKeySteps(q, "a"))).toBe("task");
    expect(await db.run((q) => itemDelegationIssueIdSteps(q, "a"))).toBe("epic");
    await seed(
      db,
      (q) =>
        q.orm.insert(q.t.workItemEvent).values({
          itemId: "a",
          version: 1,
          at: 0,
          fromState: "verifying",
          toState: "queued",
          event: "restart",
          kind: "restart",
          reason: "ci",
        }),
      (q) =>
        q.orm.insert(q.t.workItemRepository).values({
          itemId: "a",
          owner: "Acme",
          repo: "App",
          remoteUrl: "https://github.com/Acme/App.git",
        }),
    );
    expect(await db.run((q) => latestRestartEventSteps(q, "a"))).toEqual({
      reason: "ci",
      version: 1,
    });
    expect(await db.run((q) => recentRepositoryNamesSteps(q, 50))).toEqual(["acme/app"]);
  });

  test("a run's latest answer carries its options as JSON text", async () => {
    const db = await connect(open, "a");
    await seed(db, item("a", { state: "running" }), (q) =>
      q.orm.insert(q.t.question).values({
        id: "question",
        itemId: "a",
        runId: "run",
        sessionId: "s",
        body: "Which?",
        options: json(db, ["one", "two"]),
        status: "answered",
        answer: "one",
        createdAt: 0,
        answeredAt: 1,
      }),
    );
    const answered = await db.run((q) => latestRunningAnswerSteps(q, "run"));
    expect(answered).toMatchObject({ id: "question", itemId: "a", answer: "one" });
    expect(JSON.parse(answered!.options!)).toEqual(["one", "two"]);
  });

  test("an item's open jobs are found and its pending ones cancelled", async () => {
    const db = await connect(open);
    await seed(db, (q) =>
      q.orm.insert(q.t.job).values({
        queue: JOB_KIND.start,
        payload: json(db, { itemId: "a" }),
        runAt: 0,
        createdAt: 0,
      }),
    );
    const [{ id }] = (await db.run((q) =>
      q.all(q.orm.select({ id: q.t.job.id }).from(q.t.job)),
    )) as [{ id: number }];
    expect(await db.run((q) => hasOpenItemJobSteps(q, JOB_KIND.start, "a"))).toBe(true);
    expect(await db.run((q) => hasOpenItemJobSteps(q, JOB_KIND.start, "a", id))).toBe(false);
    await db.run((q) => cancelPendingItemJobsSteps(q, JOB_KIND.start, "a", 9));
    expect(await db.run((q) => hasOpenItemJobSteps(q, JOB_KIND.start, "a"))).toBe(false);
  });

  test("a sent first activity drops its unsent duplicate", async () => {
    const db = await connect(open);
    const activity = (key: string, body: string) => (q: Q) =>
      q.orm.insert(q.t.outbox).values({
        target: "linear",
        op: "activity",
        orderingKey: "s",
        idempotencyKey: key,
        payload: json(db, { body }),
        createdAt: 0,
      });
    await seed(db, activity("pull-request-ready:a:1", "first"), activity("other", "second"));
    expect(await db.run((q) => linearOutboxKeyedSteps(q, "pull-request-ready:a:"))).toBe(true);
    await db.run((q) =>
      dropUnsentSessionActivitySteps(q, {
        orderingKey: "s",
        body: "first",
        error: "Sent.",
        now: 1,
      }),
    );
    expect(await db.run((q) => linearOutboxKeyedSteps(q, "pull-request-ready:a:"))).toBe(false);
    expect(await db.run((q) => linearOutboxKeyedSteps(q, "oth"))).toBe(true);
  });
});
