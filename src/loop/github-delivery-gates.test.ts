import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { faultyStore } from "../../test/db-faults";
import { tempStore } from "../../test/pglite";
import { githubDeliveryRows } from "../../test/pglite-fixtures";
import { linkReviewers, reviewer } from "../../test/linked-reviewers";
import {
  bindWorkItemRepository,
  insertQueuedItem,
  pendingChangeRequests,
  pendingPullComments,
  recordItemPullRequest,
} from "../db";
import { acceptGitHubDelivery } from "./merge-jobs";

const repository = { id: 1, owner: { login: "acme" }, name: "one" };
const comment = { id: 42, body: "Feedback", user: reviewer("rev") };

let fixture: Awaited<ReturnType<typeof tempStore>>;

beforeEach(async () => {
  fixture = await tempStore();
});

afterEach(async () => {
  await fixture.close();
});

function filter() {
  return {
    appId: mock(async () => null),
    appLogin: () => null,
    ignoredComments: mock(() => ({ bots: [], markers: [] })),
    repositoryPermission: mock(async () => "write" as const),
    commentWait: mock(async () => ({ quietMs: 20, maxMs: 100 })),
  };
}

function delivery(event: string, fields: Record<string, unknown>, id = event) {
  return { event, deliveryId: id, payload: JSON.stringify({ repository, ...fields }) };
}

async function ownPull() {
  const { db } = fixture;
  await insertQueuedItem(db, { id: "item", now: 1, branchName: "paws-branch" });
  await bindWorkItemRepository(db, "item", {
    owner: "acme",
    repo: "one",
    remoteUrl: "https://github.com/acme/one.git",
  });
  await recordItemPullRequest(db, {
    itemId: "item",
    pullNumber: 7,
    pullUrl: null,
    openedAt: 1,
  });
  await linkReviewers(db, "item", ["rev"]);
}

test("an in-progress check run records the delivery without reading settings or scanning jobs", async () => {
  const { db } = fixture;
  const store = faultyStore(db, { match: 'from "job"' });
  const comments = filter();
  const check = delivery("check_run", {
    action: "created",
    check_run: { status: "in_progress", head_sha: "head" },
  });
  expect(await acceptGitHubDelivery(store, check, 100, comments)).toBe(true);
  expect(store.matched).toBe(0);
  expect(comments.commentWait).not.toHaveBeenCalled();
  expect(await githubDeliveryRows(db)).toHaveLength(1);
});

test.each([
  ["issue_comment", "conversation"],
  ["pull_request_review_comment", "inline"],
  ["pull_request_review", "review"],
] as const)("%s resolves rules only when Paws owns the target", async (event, source) => {
  const { db } = fixture;
  const comments = filter();
  const makeDelivery = (owned: boolean) => {
    const number = owned ? 7 : 99;
    const branch = owned ? "paws-branch" : "another-branch";
    return delivery(
      event,
      {
        action: source === "review" ? "submitted" : "created",
        comment,
        review: { ...comment, state: "commented" },
        issue: { number, pull_request: {} },
        pull_request: { number, head: { ref: branch, repo: { id: 1 } } },
      },
      `${event}-${number}`,
    );
  };
  await ownPull();

  expect(await acceptGitHubDelivery(db, makeDelivery(false), 100, comments)).toBe(true);
  expect(comments.appId).not.toHaveBeenCalled();
  expect(comments.ignoredComments).not.toHaveBeenCalled();
  expect(comments.repositoryPermission).not.toHaveBeenCalled();
  expect(await pendingPullComments(db, "item")).toEqual([]);
  expect(comments.commentWait).toHaveBeenCalledTimes(source === "review" ? 1 : 0);

  comments.commentWait.mockClear();
  expect(await acceptGitHubDelivery(db, makeDelivery(true), 101, comments)).toBe(true);
  expect(comments.appId).toHaveBeenCalledTimes(1);
  expect(comments.ignoredComments).toHaveBeenCalledTimes(1);
  expect(comments.repositoryPermission).toHaveBeenCalledTimes(1);
  expect(comments.commentWait).toHaveBeenCalledTimes(1);
  expect(await pendingPullComments(db, "item")).toMatchObject([{ source, commentId: 42 }]);
});

test("changes requested read the wait and author trust, and record a review without comment rules", async () => {
  const { db } = fixture;
  await ownPull();
  const comments = filter();
  const review = delivery("pull_request_review", {
    action: "submitted",
    review: { ...comment, state: "changes_requested" },
    pull_request: { number: 7, head: { ref: "paws-branch", repo: { id: 1 } } },
  });
  expect(await acceptGitHubDelivery(db, review, 100, comments)).toBe(true);
  expect(comments.commentWait).toHaveBeenCalledTimes(1);
  expect(comments.appId).not.toHaveBeenCalled();
  expect(comments.ignoredComments).toHaveBeenCalledTimes(1);
  expect(comments.repositoryPermission).toHaveBeenCalledTimes(1);
  expect(await pendingChangeRequests(db, "item")).toMatchObject([{ reviewId: 42 }]);
});

test("a failed ownership read leaves no receipt and resolves no comment rules", async () => {
  const { db } = fixture;
  const error = new Error("ownership read failed");
  const store = faultyStore(db, { match: 'join "item_pull_request"', fail: error });
  const comments = filter();
  const input = delivery("issue_comment", {
    action: "created",
    comment,
    issue: { number: 7, pull_request: {} },
  });
  await expect(acceptGitHubDelivery(store, input, 100, comments)).rejects.toThrow(error.message);
  expect(comments.appId).not.toHaveBeenCalled();
  expect(comments.ignoredComments).not.toHaveBeenCalled();
  expect(await githubDeliveryRows(db)).toEqual([]);
});
