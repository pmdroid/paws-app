import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { insertQueuedItem, recordSessionActivitySteps, type Db } from "../src/db";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { sessionTimeline } from "./session-timeline";
import { activityFacts } from "./message-keys";

const NOW = 1_700_000_000_000;
const SESSION = "ses_1";

async function withPosts(run: (db: Db) => Promise<void>) {
  const { db, close } = await tempStore();
  try {
    for (const id of ["PAS-1", "PAS-2"])
      await insertQueuedItem(db, { id, sessionKey: SESSION, title: "Sort widgets" });
    const posts = [
      ["PAS-1", "thought", "Preparing the checkout.", "post:preparing:PAS-1:run-1"],
      ["PAS-1", "thought", "Found the cause in the sorter.", "post:update:PAS-1:run-1:0:1"],
      ["PAS-1", "action", "Pat sent a message: Keep it small.", "paws-action:message:r-1"],
      ["PAS-1", "action", "Ran the sorter tests.", "post:update:PAS-1:run-1:0:2"],
      ["PAS-1", "error", "The push was refused.", "post:fail:PAS-1:run-1"],
      ["PAS-1", "response", "The change is ready.", "outbox:7"],
      ["PAS-2", "thought", "Reading the other widget.", "post:update:PAS-2:run-2:0:1"],
    ] as const;
    for (const [index, [itemId, kind, body, sourceKey]] of posts.entries())
      await db.run((q) =>
        recordSessionActivitySteps(q, {
          sessionId: SESSION,
          itemId,
          kind,
          body,
          sourceKey,
          ...activityFacts(sourceKey),
          ...(sourceKey.startsWith("post:preparing:") ? { temporary: true } : {}),
          now: NOW + index,
        }),
      );
    await run(db);
  } finally {
    await close();
  }
}

test("an item with a tracker session shows its agent's updates and people's messages, not Paws' notices or a sibling's updates", async () => {
  await withPosts(async (db) => {
    const page = await sessionTimeline(db, "PAS-1");
    expect(page.pawsOnly).toBe(false);
    expect(page.activities).toEqual([
      {
        kind: "thought",
        body: "Found the cause in the sorter.",
        at: new Date(NOW + 1).toISOString(),
      },
      {
        kind: "action",
        personMessage: true,
        message: { name: "Pat", text: "Keep it small.", queued: false },
        body: "Pat sent a message: Keep it small.",
        at: new Date(NOW + 2).toISOString(),
      },
      { kind: "action", body: "Ran the sorter tests.", at: new Date(NOW + 3).toISOString() },
    ]);
    expect((await sessionTimeline(db, "PAS-2")).activities.map((entry) => entry.body)).toEqual([
      "Reading the other widget.",
    ]);
  });
});

test("an item with no tracker session still shows every post of its own, the temporary ones too", async () => {
  await withPosts(async (db) => {
    await seed(db, (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ linearIssueId: null, linearIdentifier: null, sessionKey: null })
        .where(eq(q.t.workItem.id, "PAS-1")),
    );
    const page = await sessionTimeline(db, "PAS-1");
    expect(page.pawsOnly).toBe(true);
    expect(page.activities[0]?.pawsUpdate).toBe(true);
    expect(page.activities[1]?.pawsUpdate).toBeUndefined();
    expect(page.activities.map((entry) => entry.body)).toEqual([
      "Preparing the checkout.",
      "Found the cause in the sorter.",
      "Pat sent a message: Keep it small.",
      "Ran the sorter tests.",
      "The push was refused.",
      "The change is ready.",
    ]);
  });
});
