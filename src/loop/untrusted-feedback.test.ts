import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  beginImplementRun,
  bindWorkItemRepository,
  enterMergeQueue,
  getWorkItem,
  insertQueuedItem,
  listJobs,
  listOutbox,
  type Db,
} from "../db";
import type { RepositoryPermission } from "../github";
import { createFakeTracker } from "../linear";
import { deliverLinearOutbox } from "./dispatch";
import { acceptGitHubDelivery } from "./merge-jobs";
import { worktreeBranch } from "./sources";
import { UNTRUSTED_FEEDBACK_COMMENT_OP } from "./untrusted-feedback";
import { tempStore } from "../../test/pglite";
import { linkReviewers, reviewer } from "../../test/linked-reviewers";

const closeStores: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closeStores.splice(0)) await close();
});

const HOUR = 60 * 60_000;

async function setup(permission: RepositoryPermission = "read") {
  const { db, close } = await tempStore();
  closeStores.push(close);
  await insertQueuedItem(db, { id: "eng-1", now: 1, sessionKey: "s-1" });
  await linkReviewers(db, "eng-1", ["member"]);
  await bindWorkItemRepository(db, "eng-1", {
    owner: "acme",
    repo: "one",
    remoteUrl: "https://github.com/acme/one.git",
  });
  await beginImplementRun(db, "eng-1", 1);
  await enterMergeQueue(db, "eng-1", { phase: "merge_queue", baseSha: "b", wipCommit: "h" });
  const branch = worktreeBranch((await getWorkItem(db, "eng-1"))!);
  const filter = {
    appId: async () => null,
    appLogin: () => null,
    ignoredComments: () => ({ bots: ["status[bot]"], markers: [], reviewApps: [] }),
    repositoryPermission: async () => permission,
  };
  const review = (id: number, author: string, at: number, body = "Please rename this.") =>
    acceptGitHubDelivery(
      db,
      {
        deliveryId: `review-${id}`,
        event: "pull_request_review",
        payload: JSON.stringify({
          action: "submitted",
          review: {
            id,
            state: "changes_requested",
            body,
            commit_id: "h",
            html_url: `https://github.com/acme/one/pull/7#pullrequestreview-${id}`,
            user: reviewer(author),
          },
          pull_request: { number: 7, head: { ref: branch, sha: "h", repo: { id: 11 } } },
          repository: { id: 11, name: "one", owner: { login: "acme" } },
        }),
      },
      at,
      filter,
    );
  return { db, review };
}

const tracker = createFakeTracker();

async function postComments(db: Db, at?: number) {
  tracker.issueComments.clear();
  for (const row of await listOutbox(db))
    if (row.op === UNTRUSTED_FEEDBACK_COMMENT_OP)
      await deliverLinearOutbox(
        row,
        tracker,
        async () => {},
        undefined,
        db,
        undefined,
        undefined,
        "https://paws.example",
        at ?? row.createdAt,
      );
  return [...tracker.issueComments.values()];
}

async function feedbackRows(db: Db) {
  const rows = await db.run((q) =>
    q.all(
      q.orm
        .select()
        .from(q.t.untrustedPullFeedback)
        .where(eq(q.t.untrustedPullFeedback.itemId, "eng-1")),
    ),
  );
  return rows.sort((a, b) => a.createdAt - b.createdAt);
}

test("an unlinked author's change request is stored once and posted once to the issue", async () => {
  const { db, review } = await setup();
  const before = (await listJobs(db)).length;
  await review(91, "outsider", 1_000, "Please rename this.\nAnd add a test.");
  await review(91, "outsider", 2_000, "Please rename this.\nAnd add a test.");
  const rows = await feedbackRows(db);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    kind: "review",
    githubId: 91,
    authorLogin: "outsider",
    linked: false,
    repository: "acme/one",
    pullNumber: 7,
  });
  const comments = await postComments(db);
  expect(comments).toHaveLength(1);
  const item = (await getWorkItem(db, "eng-1"))!;
  expect(comments[0]!.issueId).toBe(item.linearIssueId!);
  expect(comments[0]!.body).toContain("**outsider** reviewed acme/one#7");
  expect(comments[0]!.body).toContain("> Please rename this.\n> And add a test.");
  expect(comments[0]!.body).toContain("isn't a Paws member with a linked GitHub account");
  expect(comments[0]!.body).toContain("(https://paws.example/dashboard/settings/account)");
  expect(comments[0]!.body).toContain(
    "[Full comment on GitHub](https://github.com/acme/one/pull/7#pullrequestreview-91)",
  );
  expect(comments[0]!.body).toEndWith(
    "To send it to the agent, reply in this issue's Paws session.\n\n<!-- paws-untrusted-feedback -->",
  );
  expect(item.state).toBe("merge_queue");
  expect((await listJobs(db)).length).toBe(before);
  expect((await listOutbox(db)).filter((row) => row.op !== UNTRUSTED_FEEDBACK_COMMENT_OP)).toEqual(
    [],
  );
});

test("a linked author without push access gets the can't-push reason", async () => {
  const { db, review } = await setup("read");
  await review(92, "member", 1_000);
  const [row] = await feedbackRows(db);
  expect(row).toMatchObject({ linked: true, permission: "read" });
  const [comment] = await postComments(db);
  expect(comment!.body).toContain("the author can't push to acme/one.");
});

test("a second drop from the same author within an hour is stored but not posted", async () => {
  const { db, review } = await setup();
  await review(93, "outsider", 1_000);
  await review(94, "outsider", 1_000 + HOUR - 1);
  await review(95, "someone", 2_000);
  await review(96, "outsider", 1_000 + HOUR + 1);
  expect((await feedbackRows(db)).map((row) => row.githubId)).toEqual([93, 95, 94, 96]);
  expect((await postComments(db)).map((comment) => comment.body.split(" ")[0])).toEqual([
    "**outsider**",
    "**someone**",
    "**outsider**",
  ]);
});

test("notices queued more than an hour apart but delivered together post once per author", async () => {
  const { db, review } = await setup();
  await review(101, "outsider", 1_000);
  await review(102, "outsider", 1_000 + 2 * HOUR);
  expect(await feedbackRows(db)).toHaveLength(2);
  const later = 1_000 + 3 * HOUR;
  const comments = await postComments(db, later);
  expect(comments).toHaveLength(1);
  expect(comments[0]!.body).toContain("pullrequestreview-101");
  expect(await postComments(db, later + 2 * HOUR)).toHaveLength(1);
});

test("a bot on the ignore list is stored without a comment; another bot gets the bot reason", async () => {
  const { db, review } = await setup();
  await review(97, "status[bot]", 1_000);
  await review(98, "helper[bot]", 2_000);
  expect((await feedbackRows(db)).map((row) => row.authorLogin)).toEqual([
    "status[bot]",
    "helper[bot]",
  ]);
  const comments = await postComments(db);
  expect(comments).toHaveLength(1);
  expect(comments[0]!.body).toContain("is a bot this repository's paws.yaml doesn't follow.");
});
