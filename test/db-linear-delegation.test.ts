import { expect, test } from "bun:test";
import { enqueueIssueStatusSteps, listOutboxSteps } from "../src/db";
import { describePglite, insertWorkItem, seed } from "./pglite-fixtures";

describePglite((open) => {
  test("issue status respects delegation ownership and deduplicates", async () => {
    const { db, close } = await open();
    try {
      await insertWorkItem(db, "item");
      const item = { id: "item", linearIssueId: "issue-item", sessionKey: null, version: 0 };
      const enqueue = (from: Parameters<typeof enqueueIssueStatusSteps>[1] = item) =>
        db.transaction((q) => enqueueIssueStatusSteps(q, from, "completed", 1));
      const queued = () => db.run((q) => listOutboxSteps(q));
      await seed(db, (q) =>
        q.orm.insert(q.t.linearTaskDelegation).values({
          itemId: "item",
          issueId: "issue-item",
          teamId: "team",
          appUserId: "app",
          humanActorId: null,
        }),
      );
      await enqueue();
      expect(await queued()).toHaveLength(0);
      await seed(db, (q) => q.orm.update(q.t.linearTaskDelegation).set({ humanActorId: "person" }));
      await enqueue({ ...item, linearIssueId: null });
      expect(await queued()).toHaveLength(0);
      for (let i = 0; i < 2; i++) await enqueue();
      expect(
        (await queued()).map(({ op, orderingKey, payload }) => [op, orderingKey, payload]),
      ).toEqual([
        ["status", "item", { itemId: "item", linearIssueId: "issue-item", stateType: "completed" }],
      ]);
    } finally {
      await close();
    }
  });
});
