import { expect, test } from "bun:test";
import {
  cancelAgentListSteps,
  getItemBranchStateSteps,
  getItemPullRequestSteps,
  recordItemBranchStateSteps,
  recordItemPullRequestSteps,
  stoppedResponseSteps,
  type WorkItemRecord,
} from "../src/db";
import { describePglite, insertWorkItem, seed } from "./pglite-fixtures";
import { agentList } from "./status-world";

const item = {
  id: "item",
  branchName: "paws/item",
  key: "PAS-1",
  checkpoint: null,
} as WorkItemRecord;

describePglite((open) => {
  test("the stop response names the branch and pull request Paws last saw", async () => {
    const { db, close } = await open();
    try {
      await insertWorkItem(db, "item");
      expect(await db.run((q) => stoppedResponseSteps(q, item, "Stopped."))).toBe(
        "Stopped. Branch paws/item has no commits; no PR was opened.",
      );
      expect(await db.run((q) => stoppedResponseSteps(q, item, "Closed.", { reason: true }))).toBe(
        "Closed.",
      );
      const state = {
        itemId: "item",
        runId: "r1",
        head: "h1",
        base: "b",
        commits: 1,
        recordedAt: 1,
      };
      await db.run((q) => recordItemBranchStateSteps(q, state));
      await db.run((q) =>
        recordItemBranchStateSteps(q, {
          ...state,
          runId: "r2",
          head: "h2",
          commits: 2,
          recordedAt: 2,
        }),
      );
      expect(await db.run((q) => getItemBranchStateSteps(q, "item"))).toEqual({
        itemId: "item",
        runId: "r2",
        head: "h2",
        base: "b",
        commits: 2,
        recordedAt: 2,
      });
      const pull = {
        itemId: "item",
        pullNumber: 12,
        pullUrl: "https://example.test/12",
        openedAt: 3,
      };
      await db.run((q) => recordItemPullRequestSteps(q, pull));
      await db.run((q) => recordItemPullRequestSteps(q, { ...pull, pullUrl: null, openedAt: 4 }));
      expect(await db.run((q) => getItemPullRequestSteps(q, "item"))).toEqual(pull);
      expect(await db.run((q) => getItemPullRequestSteps(q, "none"))).toBeNull();
      expect(
        await db.run((q) => stoppedResponseSteps(q, item, "Stopped.", { pullClosing: true })),
      ).toBe("Stopped. Branch paws/item has 2 commits; PR #12 will be closed.");
    } finally {
      await close();
    }
  });

  test("an ended session cancels the steps that its agent left open", async () => {
    const { db, close } = await open();
    try {
      const agentSteps = [
        { content: "Read", status: "completed" },
        { content: "Write", status: "inProgress" },
      ];
      const owner = { sessionId: "session", generation: 0 };
      await seed(db, (q) =>
        q.orm.insert(q.t.sessionProgress).values([
          { ...owner, identifier: "PAS-1", progress: { agentSteps } },
          { ...owner, identifier: "PAS-2", progress: { agentSteps: [] } },
        ]),
      );
      for (const identifier of ["PAS-1", "PAS-1", "PAS-2"])
        await db.transaction((q) =>
          cancelAgentListSteps(q, { sessionId: "session", generation: 1, identifier }),
        );
      const list = (key: string) => agentList(db, { sessionId: "session", key });
      expect(await list("PAS-1")).toEqual([
        { content: "Read", status: "completed" },
        { content: "Write", status: "canceled" },
      ]);
      expect(await list("PAS-2")).toEqual([]);
    } finally {
      await close();
    }
  });
});
