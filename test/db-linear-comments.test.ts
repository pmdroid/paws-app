import { expect, test } from "bun:test";
import { pendingLinearCommentsSteps } from "../src/db";
import { describePglite, seed } from "./pglite-fixtures";

describePglite((open) => {
  test("the comments still queued for an item are listed oldest first", async () => {
    const { db, close } = await open();
    try {
      const comment = (commentId: string, extra: object = {}) => ({
        commentId,
        issueId: "issue",
        organizationId: "org",
        authorId: `author-${commentId}`,
        body: `body ${commentId}`,
        createdAtMs: 20,
        updatedAtMs: 20,
        receivedAt: 100,
        source: "webhook",
        state: "queued",
        authority: "person",
        itemId: "item",
        sessionId: "session",
        generation: 2,
        ...extra,
      });
      await seed(db, (q) =>
        q.orm
          .insert(q.t.linearComment)
          .values([
            comment("b"),
            comment("a"),
            comment("c", { createdAtMs: 5, edited: 1 }),
            comment("answered", { state: "answered" }),
            comment("received", { state: "received", itemId: null }),
            comment("elsewhere", { itemId: "other" }),
          ]),
      );
      const pending = await db.run((q) => pendingLinearCommentsSteps(q, "item"));
      expect(pending.map((row) => row.commentId)).toEqual(["c", "a", "b"]);
      expect(pending[0]).toMatchObject({
        body: "body c",
        authorId: "author-c",
        edited: true,
        state: "queued",
        generation: 2,
        authority: "person",
        reason: null,
        removedAt: null,
      });
      expect(await db.run((q) => pendingLinearCommentsSteps(q, "missing"))).toEqual([]);
    } finally {
      await close();
    }
  });
});
