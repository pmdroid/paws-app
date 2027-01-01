import { acceptCodeHostDelivery } from "./merge-jobs";
import type { CodeHostDelivery } from "../plugins";
import { deliverGitHub, verifiedFixture } from "../../test/github-delivery";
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
  expect(await deliverGitHub(store, check, 100, comments)).toBe(true);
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

  expect(await deliverGitHub(db, makeDelivery(false), 100, comments)).toBe(true);
  expect(comments.appId).not.toHaveBeenCalled();
  expect(comments.ignoredComments).not.toHaveBeenCalled();
  expect(comments.repositoryPermission).not.toHaveBeenCalled();
  expect(await pendingPullComments(db, "item")).toEqual([]);
  expect(comments.commentWait).toHaveBeenCalledTimes(source === "review" ? 1 : 0);

  comments.commentWait.mockClear();
  expect(await deliverGitHub(db, makeDelivery(true), 101, comments)).toBe(true);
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
  expect(await deliverGitHub(db, review, 100, comments)).toBe(true);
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
  await expect(deliverGitHub(store, input, 100, comments)).rejects.toThrow(error.message);
  expect(comments.appId).not.toHaveBeenCalled();
  expect(comments.ignoredComments).not.toHaveBeenCalled();
  expect(await githubDeliveryRows(db)).toEqual([]);
});

test("typed feedback uses the same ownership and trust checks on a second host", async () => {
  const { db } = fixture;
  await ownPull();
  const actor = reviewer("rev");
  const comments = filter();
  const base = {
    deliveryId: "first",
    connection: "second",
    event: "review-posted",
    repository: "acme/one",
    pullNumber: 7,
    detail: {
      kind: "feedback",
      source: "review",
      action: "published",
      branch: "paws-branch",
      head: "exact",
      repositoryId: 4,
      headRepositoryId: 4,
      feedback: {
        id: 91,
        actor: { id: actor.id, login: actor.login, bot: false },
        state: "changes_requested",
        viaApp: null,
        reviewId: null,
        replyTo: null,
        commit: "exact",
        body: "Please fix this",
        path: null,
        line: null,
        url: null,
      },
    },
  } as const satisfies CodeHostDelivery;
  const { detail } = base;
  for (const [index, changes] of [
    { repository: "other/one" },
    { pullNumber: 8 },
    { detail: { ...detail, headRepositoryId: 5 } },
    { detail: { ...detail, headRepositoryId: null } },
    {
      detail: {
        ...detail,
        feedback: { ...detail.feedback, actor: { id: null, login: "rev", bot: false } },
      },
    },
  ].entries()) {
    await acceptCodeHostDelivery(
      db,
      { ...base, ...changes, deliveryId: "wrong-" + index },
      100,
      comments,
    );
  }
  expect(await pendingChangeRequests(db, "item")).toEqual([]);
  await acceptCodeHostDelivery(db, base, 101, comments);
  await acceptCodeHostDelivery(db, { ...base, deliveryId: "second" }, 102, comments);
  expect(await pendingChangeRequests(db, "item")).toMatchObject([
    { reviewId: 91, head: "exact", reviewer: "rev", body: "Please fix this" },
  ]);
});

test("the signed delivery and subsequent read keep the same thread, actor, line and review", async () => {
  const raw = delivery("pull_request_review_comment", {
    action: "created",
    pull_request: { number: 7, head: { ref: "paws-branch", sha: "head", repo: { id: 1 } } },
    comment: {
      ...comment,
      in_reply_to_id: 13,
      pull_request_review_id: 23,
      original_line: 42,
      path: "src/a.ts",
      commit_id: "comment-head",
    },
  });
  const { detail } = await verifiedFixture(raw);
  expect(detail).toMatchObject({
    kind: "feedback",
    action: "published",
    head: "head",
    feedback: {
      actor: { id: comment.user.id, login: "rev", bot: false },
      replyTo: 13,
      reviewId: 23,
      line: 42,
      path: "src/a.ts",
      commit: "comment-head",
    },
  });
  const { db } = fixture;
  await ownPull();
  await deliverGitHub(db, raw, 101, filter());
  expect(await pendingPullComments(db, "item")).toMatchObject([
    { commentId: 42, author: "rev", line: 42, path: "src/a.ts", reviewId: 23 },
  ]);
});

test("ordinary issues and conflicting repository identities cannot feed an owned change", async () => {
  const { db } = fixture;
  await ownPull();
  const comments = filter();
  const send = (id: string, fields: object) =>
    deliverGitHub(
      db,
      delivery("issue_comment", { action: "created", comment, ...fields }, id),
      100,
      comments,
    );
  await send("normal", { issue: { number: 7 } });
  await send("invalid", { issue: { number: 7, pull_request: false } });
  await send("conflict", {
    issue: { number: 7, pull_request: {} },
    repository: { ...repository, full_name: "another/one" },
  });
  expect(await pendingPullComments(db, "item")).toEqual([]);
  expect(comments.repositoryPermission).not.toHaveBeenCalled();
});
