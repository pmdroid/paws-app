import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { getWorkItem, insertQueuedItem, linearConversationUrlAsync, type Db } from "../db";
import { visualReviewPullRequestNote } from "./visual-review";
import { json, seed, withoutForeignKeys } from "../../test/pglite-fixtures";
import { tempStore } from "../../test/pglite";

const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

async function store(): Promise<Db> {
  const { db, close } = await tempStore();
  open.push(close);
  await withoutForeignKeys(db);
  return db;
}

/** Work started in Paws: no Linear issue, no Linear session, only its Paws key. */
async function pawsOnlyItem(db: Db, id: string) {
  await insertQueuedItem(db, { id, title: "Sort widgets" });
  await seed(db, (q) =>
    q.orm
      .update(q.t.workItem)
      .set({ linearIssueId: null, linearIdentifier: null, sessionKey: null, pawsKey: "PAWS-7" })
      .where(eq(q.t.workItem.id, id)),
  );
  return (await getWorkItem(db, id))!;
}

async function acceptedReview(db: Db, itemId: string) {
  await seed(db, (q) =>
    q.orm.insert(q.t.visualReview).values({
      questionId: `q-${itemId}`,
      itemId,
      checkId: "ui",
      evidenceIds: json(db, []),
      createdAt: 10,
      outcome: "accepted",
      answeredBy: "Ada",
      answeredAt: 11,
    }),
  );
}

test("work with no issue has no Linear conversation link", async () => {
  const db = await store();
  const item = await pawsOnlyItem(db, "native");
  expect(item.issue).toBeNull();
  expect(await linearConversationUrlAsync(db, item)).toBeNull();
});

test("work from Linear keeps its Linear conversation link", async () => {
  const db = await store();
  const item = await insertQueuedItem(db, { id: "ENG-1", sessionKey: "session" });
  expect(await linearConversationUrlAsync(db, item)).toBe("https://linear.app/issue/ENG-1");
});

test("the visual review note for work with no issue points to its Paws page, not Linear", async () => {
  const db = await store();
  const item = await pawsOnlyItem(db, "native");
  await acceptedReview(db, item.id);
  const note = await visualReviewPullRequestNote(db, item, "https://paws.example/");
  expect(note).toBe(
    "Visual review accepted by Ada in [Paws](<https://paws.example/dashboard/issues/PAWS-7>).",
  );
  expect(note).not.toContain("linear.app");
});

test("without a public address the note names Paws with no link", async () => {
  const db = await store();
  const item = await pawsOnlyItem(db, "native");
  await acceptedReview(db, item.id);
  const note = await visualReviewPullRequestNote(db, item, null);
  expect(note).toBe("Visual review accepted by Ada in Paws.");
});

test("the visual review note for work from Linear keeps its Linear link", async () => {
  const db = await store();
  const item = await insertQueuedItem(db, { id: "ENG-1", sessionKey: "session" });
  await acceptedReview(db, item.id);
  expect(await visualReviewPullRequestNote(db, item, "https://paws.example/")).toBe(
    "Visual review accepted by Ada in [Linear](<https://linear.app/issue/ENG-1>).",
  );
});
