import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  beginImplementRun,
  bindWorkItemRepository,
  enterMergeQueue,
  getWorkItem,
  insertQueuedItem,
  insertRun,
  joinMergeQueue,
  listJobs,
  pendingPullComments,
  recordItemPullRequest,
  setCurrentRun,
  type Db,
} from "../db";
import { acceptCloseout, acceptGitHubDelivery, enqueueVerifiedMerge } from "./index";
import { seed } from "../../test/pglite-fixtures";
import { tempStore } from "../../test/pglite";
import { linkReviewers, reviewer } from "../../test/linked-reviewers";
import { countSavepoints } from "../../test/savepoints";

const closeStores: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closeStores.splice(0)) await close();
});

async function openStore(): Promise<Db> {
  const { db, close } = await tempStore();
  closeStores.push(close);
  return db;
}

const base = "b".repeat(40);
const head = "a".repeat(40);

async function verifying(db: Db) {
  await insertQueuedItem(db, { id: "item", now: 1 });
  await seed(db, (q) =>
    q.orm.update(q.t.workItem).set({ state: "verifying" }).where(eq(q.t.workItem.id, "item")),
  );
  await joinMergeQueue(db, { itemId: "item", repository: "acme/platform", now: 1 });
  const run = await insertRun(db, { itemId: "item", kind: "recheck", status: "active", now: 1 });
  await setCurrentRun(db, "item", run.id);
  const item = (await getWorkItem(db, "item"))!;
  return { version: item.version, runId: run.id };
}

test("accepting Closeout moves the item and queues its merge without a savepoint", async () => {
  const db = await openStore();
  const expected = await verifying(db);
  const counted = countSavepoints(db);
  const accepted = await acceptCloseout(counted.store, {
    itemId: "item",
    expected,
    base,
    head,
    summary: "accepted",
    now: 10,
  });
  expect(accepted).not.toBeNull();
  expect(counted.count()).toBe(0);
  expect((await getWorkItem(db, "item"))!.state).toBe("merge_queue");
  expect((await listJobs(db)).map((job) => [job.id, job.status])).toEqual([[accepted!, "pending"]]);
});

test("queueing a verified merge takes no savepoint", async () => {
  const db = await openStore();
  await insertQueuedItem(db, { id: "item", now: 1 });
  const counted = countSavepoints(db);
  const id = await enqueueVerifiedMerge(counted.store, {
    itemId: "item",
    head,
    summary: "accepted",
    now: 10,
  });
  expect(counted.count()).toBe(0);
  expect((await listJobs(db)).map((job) => [job.id, job.status, job.payload])).toEqual([
    [id, "pending", { itemId: "item", summary: "accepted", head }],
  ]);
});

test("a pull request comment delivery records the comment without a savepoint", async () => {
  const db = await openStore();
  await insertQueuedItem(db, { id: "eng-1", now: 1, sessionKey: "s-1" });
  await linkReviewers(db, "eng-1", ["pascal"]);
  await bindWorkItemRepository(db, "eng-1", {
    owner: "acme",
    repo: "one",
    remoteUrl: "https://github.com/acme/one.git",
  });
  await beginImplementRun(db, "eng-1", 1);
  await enterMergeQueue(db, "eng-1", { phase: "merge_queue", baseSha: "b", wipCommit: "h" });
  await recordItemPullRequest(db, { itemId: "eng-1", pullNumber: 7, pullUrl: null, openedAt: 1 });
  const counted = countSavepoints(db);
  const accepted = await acceptGitHubDelivery(
    counted.store,
    {
      deliveryId: "d-1",
      event: "issue_comment",
      payload: JSON.stringify({
        action: "created",
        repository: { id: 11, name: "one", owner: { login: "acme" } },
        issue: {
          number: 7,
          pull_request: { url: "https://api.github.com/repos/acme/one/pulls/7" },
        },
        comment: {
          id: 901,
          body: "Please rename this.",
          author_association: "MEMBER",
          user: reviewer("pascal"),
        },
      }),
    },
    1_000,
    {
      appId: async () => null,
      appLogin: () => null,
      ignoredComments: () => ({ bots: [], markers: [] }),
      repositoryPermission: async () => "write",
    },
  );
  expect(accepted).toBe(true);
  expect(counted.count()).toBe(0);
  expect((await pendingPullComments(db, "eng-1")).map((comment) => comment.commentId)).toEqual([
    901,
  ]);
});
