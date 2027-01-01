import { deliverGitHub } from "../../test/github-delivery";
import {
  createFakeMergeQueue,
  createFakeReviewThreads,
  leaveGitHubMergeQueue,
  readReviewThreads,
  type FakeReviewThread,
  type GitHubClient,
} from "../../test/github-fixture";
import { afterEach, describe, expect, test } from "bun:test";
import { JOB_KIND } from "../core";
import {
  applyWorkItemEvent,
  beginImplementRun,
  bindWorkItemRepository,
  fixRounds,
  enterMergeQueue,
  getRun,
  getWorkItem,
  insertQueuedItem,
  listJobs,
  PULL_COMMENT_SETTLE_MS,
  recordItemPullRequest,
  unpostedReviewRepliesSteps,
  unreportedReviewReplies,
  type PullFeedbackWait,
  syncSteps,
} from "../db";
import { pullCommentOutcome } from "../../test/pglite-fixtures";
import type { CodeHost, HostThread, Known } from "../plugins";
import { findOpenQuestion } from "../questions";
import { handlePullComments, type PullCommentFilter } from "./pull-comments";
import { handlePullReview, type PullReviewCapabilities } from "./pull-reviews";
import { questionEffects } from "./question-effects";
import {
  REVIEW_REPLY_MARKER,
  checkReviewReplies,
  isPawsComment,
  parseReviewReplies,
  postReviewReplies,
  recordReplyTargets,
  replyTargets,
  type ReviewReplyHost,
} from "./review-replies";
import { worktreeBranch } from "./sources";
import { createFeedbackHost } from "../../test/feedback-host";
import { tempStore } from "../../test/pglite";
import { linkReviewers, reviewer } from "../../test/linked-reviewers";
import { answerOpenSteps } from "../../test/questions";

const THREADS: FakeReviewThread[] = [
  {
    path: "src/rank.ts",
    line: 12,
    comments: [
      {
        author: "pascal",
        body: "This sorts the wrong way round.",
        reviewId: 601,
        databaseId: 9001,
      },
    ],
  },
  {
    path: "src/cache.ts",
    line: 40,
    comments: [
      {
        author: "cursor[bot]",
        body: "Bug: the cache key ignores the tenant.",
        reviewId: 701,
        databaseId: 9101,
      },
    ],
  },
  {
    path: "src/old.ts",
    line: 3,
    comments: [{ author: "rev", body: "From an earlier round.", reviewId: 500, databaseId: 8001 }],
  },
];

type HostThreads = NonNullable<CodeHost["threads"]>;

const hostThread = (
  id: string,
  comments: readonly (readonly [commentId: number, bot: boolean])[],
  resolved = false,
): HostThread => ({
  id,
  path: "src/rank.ts",
  line: null,
  resolved,
  outdated: false,
  comments: comments.map(([commentId, bot]) => ({
    id: String(commentId),
    kind: "inline",
    author: { login: "x", bot },
    body: "Bug",
    url: "https://github.com/acme/one/pull/7",
    createdAt: 1,
  })),
});
const HOST_THREADS = THREADS.map(({ comments }, index) =>
  hostThread(
    `RT_${index}`,
    comments.map(({ databaseId, author }) => [databaseId!, author?.endsWith("[bot]") === true]),
  ),
);

const FILTER: PullCommentFilter = {
  appId: async () => "42",
  appLogin: () => "paws-test[bot]",
  ignoredComments: () => ({ bots: [], markers: [], reviewApps: ["cursor"] }),
  repositoryPermission: async () => "write",
};

const open: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

async function setup() {
  const { db, close } = await tempStore();
  open.push(close);
  await insertQueuedItem(db, { id: "eng-1", now: 1, sessionKey: "s-1" });
  await linkReviewers(db, "eng-1", ["pascal", "rev"]);
  await bindWorkItemRepository(db, "eng-1", {
    owner: "acme",
    repo: "one",
    remoteUrl: "https://github.com/acme/one.git",
  });
  await beginImplementRun(db, "eng-1", 1);
  await enterMergeQueue(db, "eng-1", {
    phase: "merge_queue",
    baseSha: "b",
    wipCommit: "h",
  });
  await recordItemPullRequest(db, {
    itemId: "eng-1",
    pullNumber: 7,
    pullUrl: null,
    openedAt: 1,
  });
  const threads = createFakeReviewThreads(THREADS);
  const queue = createFakeMergeQueue();
  const replies = createFeedbackHost(HOST_THREADS);
  const client: GitHubClient = {
    request: async (request) =>
      threads.respond(request) ?? (await queue.respond(request)) ?? { status: 404, body: null },
  };
  const tokenProvider = { mode: "app" as const, tokenFor: async () => "token" };
  let clock = 1_000;
  const caps: PullReviewCapabilities = {
    now: () => clock,
    busy: async () => false,
    threads: (_, prNumber) =>
      readReviewThreads({ client, owner: "acme", repo: "one", prNumber, tokenProvider }),
    pullHead: async () => null,
    leaveMergeQueue: async (_, prNumber) => {
      const left = await leaveGitHubMergeQueue({
        client,
        owner: "acme",
        repo: "one",
        prNumber,
        tokenProvider,
      });
      return left === "left" ? "removed" : left;
    },
    fixRoundLimit: () => syncSteps(() => 3),
    closeoutFindings: async () => [],
    session: (item) => item.sessionKey,
    flush: async () => {},
  };
  const github: ReviewReplyHost = {
    host: replies.host,
    repository: "acme/one",
    appLogin: "paws-test[bot]",
  };
  let delivery = 0;
  let wait: PullFeedbackWait | undefined;
  const send = (event: string, payload: Record<string, unknown>) =>
    deliverGitHub(
      db,
      {
        deliveryId: `d-${(delivery += 1)}`,
        event,
        payload: JSON.stringify({
          repository: { id: 11, name: "one", owner: { login: "acme" } },
          ...payload,
        }),
      },
      clock,
      wait ? { ...FILTER, commentWait: async () => wait! } : FILTER,
    );
  const pull = async () => ({
    number: 7,
    head: {
      ref: worktreeBranch((await getWorkItem(db, "eng-1"))!),
      sha: "h",
      repo: { id: 11 },
    },
  });
  const review = async (input: { id: number; author: string; state: string; body: string }) =>
    send("pull_request_review", {
      action: "submitted",
      review: {
        id: input.id,
        state: input.state,
        body: input.body,
        commit_id: "h",
        author_association: "MEMBER",
        user: reviewer(input.author),
      },
      pull_request: await pull(),
    });
  const inline = async (input: {
    id: number;
    review: number;
    author: string;
    body: string;
    path: string;
  }) =>
    send("pull_request_review_comment", {
      action: "created",
      comment: {
        id: input.id,
        pull_request_review_id: input.review,
        body: input.body,
        path: input.path,
        line: 12,
        author_association: "MEMBER",
        user: reviewer(input.author),
      },
      pull_request: await pull(),
    });
  const conversation = (input: { id: number; author: string; body: string }) =>
    send("issue_comment", {
      action: "created",
      issue: { number: 7, pull_request: { url: "https://api.github.com/repos/acme/one/pulls/7" } },
      comment: {
        id: input.id,
        body: input.body,
        author_association: "MEMBER",
        user: reviewer(input.author),
      },
    });
  return {
    db,
    caps,
    github,
    replies,
    review,
    inline,
    conversation,
    tick: (ms: number) => (clock += ms),
    setWait: (value: PullFeedbackWait) => (wait = value),
  };
}

const jobs = async (db: Awaited<ReturnType<typeof setup>>["db"], queue: string) =>
  (await listJobs(db)).filter((job) => job.queue === queue);
const report = async (
  db: Awaited<ReturnType<typeof setup>>["db"],
  finalMessage: string,
  sessionId: string | null = "s-1",
) => {
  const item = (await getWorkItem(db, "eng-1"))!;
  return checkReviewReplies(db, {
    item,
    runId: item.currentRunId ?? "",
    sessionId,
    finalMessage,
    now: 2_000,
  });
};
const handoffText = async (db: Awaited<ReturnType<typeof setup>>["db"]) =>
  ((await jobs(db, JOB_KIND.resume))[0]?.payload as { handoff: string } | undefined)?.handoff ?? "";

describe("a review and the comments after it reach the agent together", () => {
  test("a changes-requested review waits a quiet minute, and a later comment moves both jobs", async () => {
    const { db, review, inline, tick } = await setup();
    await inline({
      id: 9001,
      review: 601,
      author: "pascal",
      body: "This sorts the wrong way round.",
      path: "src/rank.ts",
    });
    await review({
      id: 601,
      author: "pascal",
      state: "changes_requested",
      body: "Please fix the ranking.",
    });
    const reviewJob = async () => (await jobs(db, JOB_KIND.pullReview))[0]!;
    expect((await reviewJob()).runAt).toBe(1_000 + PULL_COMMENT_SETTLE_MS);

    tick(40_000);
    await inline({
      id: 9101,
      review: 701,
      author: "cursor[bot]",
      body: "Bug: the cache key ignores the tenant.",
      path: "src/cache.ts",
    });
    expect((await reviewJob()).runAt).toBe(41_000 + PULL_COMMENT_SETTLE_MS);
    expect((await jobs(db, JOB_KIND.pullComments))[0]!.runAt).toBe(41_000 + PULL_COMMENT_SETTLE_MS);
  });

  test("the wait from paws.yaml replaces the default quiet minute and five-minute cap", async () => {
    const { db, review, inline, tick, setWait } = await setup();
    setWait({ quietMs: 10_000, maxMs: 25_000 });
    await review({
      id: 601,
      author: "pascal",
      state: "changes_requested",
      body: "Please fix the ranking.",
    });
    const reviewJob = async () => (await jobs(db, JOB_KIND.pullReview))[0]!;
    expect((await reviewJob()).runAt).toBe(11_000);
    tick(8_000);
    await inline({
      id: 9101,
      review: 701,
      author: "cursor[bot]",
      body: "Bug: the tenant.",
      path: "src/cache.ts",
    });
    expect((await reviewJob()).runAt).toBe(19_000);
    tick(8_000);
    await inline({
      id: 9102,
      review: 702,
      author: "cursor[bot]",
      body: "Bug: another.",
      path: "src/cache.ts",
    });
    expect((await reviewJob()).runAt).toBe(26_000);
  });

  test("the review restart carries the bot comment, and the comment job then has nothing left", async () => {
    const { db, caps, review, inline } = await setup();
    await inline({
      id: 9001,
      review: 601,
      author: "pascal",
      body: "This sorts the wrong way round.",
      path: "src/rank.ts",
    });
    await review({
      id: 601,
      author: "pascal",
      state: "changes_requested",
      body: "Please fix the ranking.",
    });
    await inline({
      id: 9101,
      review: 701,
      author: "cursor[bot]",
      body: "Bug: the cache key ignores the tenant.",
      path: "src/cache.ts",
    });
    expect(await handlePullComments(db, "eng-1", caps)).toBe("wait");
    expect(await handlePullReview(db, 601, caps)).toBe("restarted");
    const text = await handoffText(db);
    expect(text).toContain("@pascal requested changes on pull request #7.");
    expect(text).toContain("Bug: the cache key ignores the tenant.");
    expect(await jobs(db, JOB_KIND.resume)).toHaveLength(1);
    expect(await pullCommentOutcome(db, "inline", 9101)).toBe("covered");
    expect(await handlePullComments(db, "eng-1", caps)).toBe("done");
  });
});

describe("Paws replies to every handed-off comment", () => {
  test("the handoff lists each thread, review body and conversation comment to reply to", async () => {
    const { db, caps, review, inline, conversation } = await setup();
    await inline({
      id: 9001,
      review: 601,
      author: "pascal",
      body: "This sorts the wrong way round.",
      path: "src/rank.ts",
    });
    await review({
      id: 601,
      author: "pascal",
      state: "changes_requested",
      body: "Please fix the ranking.",
    });
    await conversation({ id: 3001, author: "pascal", body: "Why does this skip the cache?" });
    expect(await handlePullReview(db, 601, caps)).toBe("restarted");
    const text = await handoffText(db);
    expect(text).toContain("End your final message with a `Review replies` section");
    expect(text).toContain(
      "R1. Thread by @pascal: src/rank.ts:12: This sorts the wrong way round.",
    );
    expect(text).toContain("R2. Review by @pascal: Please fix the ranking.");
    expect(text).toContain("R3. Comment by @pascal: Why does this skip the cache?");
    expect(text).not.toContain("R4.");
    expect(
      (await unreportedReviewReplies(db, "eng-1")).map((reply) => [reply.number, reply.target]),
    ).toEqual([
      [1, "thread"],
      [2, "review"],
      [3, "conversation"],
    ]);
  });

  test("replies are posted once after the fix is published; only fixed threads are resolved", async () => {
    const { db, caps, github, replies, review, inline, conversation } = await setup();
    await inline({
      id: 9001,
      review: 601,
      author: "pascal",
      body: "This sorts the wrong way round.",
      path: "src/rank.ts",
    });
    await inline({
      id: 9101,
      review: 601,
      author: "pascal",
      body: "And the cache key ignores the tenant.",
      path: "src/cache.ts",
    });
    await review({ id: 601, author: "pascal", state: "changes_requested", body: "" });
    await conversation({ id: 3001, author: "pascal", body: "Why does this skip the cache?" });
    expect(await handlePullReview(db, 601, caps)).toBe("restarted");

    const final = [
      "I fixed the sort order and left the cache key alone.",
      "",
      "## Review replies",
      "R1 fixed: Sort descending by score, with a test.",
      "R2 not changed: The tenant is already part of the key prefix.",
      "R3 not changed: The cache is bypassed for a fresh read.",
    ].join("\n");
    expect(await report(db, final)).toBe("complete");

    const head = "abcdef1234567890";
    expect(
      await postReviewReplies(
        db,
        { itemId: "eng-1", pullNumber: 7, head, now: () => 3_000 },
        github,
      ),
    ).toBe(3);
    expect(replies.replies).toEqual([
      {
        threadId: "RT_0",
        body: `**Fixed** in abcdef1. Sort descending by score, with a test.\n\n<!-- paws-review-reply:1 -->\n${REVIEW_REPLY_MARKER}`,
      },
      {
        threadId: "RT_1",
        body: `**Not changed.** The tenant is already part of the key prefix.\n\n<!-- paws-review-reply:2 -->\n${REVIEW_REPLY_MARKER}`,
      },
    ]);
    expect(replies.resolved).toEqual(["RT_0"]);
    expect(replies.comments).toHaveLength(1);
    expect(replies.comments[0]!.body).toStartWith("> @pascal: Why does this skip the cache?");
    expect(replies.comments[0]!.body).toContain(
      "**Not changed.** The cache is bypassed for a fresh read.",
    );

    expect(await db.run((q) => unpostedReviewRepliesSteps(q, "eng-1", 7))).toEqual([]);
    expect(
      await postReviewReplies(
        db,
        { itemId: "eng-1", pullNumber: 7, head, now: () => 4_000 },
        github,
      ),
    ).toBe(0);
  });

  test("answered and unreported threads stay open", async () => {
    const { db, github, replies } = await setup();
    await recordReplyTargets(
      db,
      "eng-1",
      "restart-answers",
      [1, 2].map((number) => ({
        number,
        pullNumber: 7,
        target: "thread" as const,
        commentId: 9000 + number,
        threadId: `RT_${number}`,
        author: "pascal",
        excerpt: "Why bypass the cache?",
      })),
      1_000,
    );
    expect(await report(db, "R1 answered: A fresh read is required.", null)).toBe("complete");
    await postReviewReplies(
      db,
      {
        itemId: "eng-1",
        pullNumber: 7,
        head: "abcdef1234567890",
        now: () => 3_000,
      },
      github,
    );
    expect(replies.replies[0]!.body).toContain("**Answered.** A fresh read is required.");
    expect(replies.replies[1]!.body).toContain("did not report on it");
    expect(replies.resolved).toEqual([]);
    expect(await db.run((q) => unpostedReviewRepliesSteps(q, "eng-1", 7))).toEqual([]);
  });

  test("a bot's thread answered without a change is resolved; a person's stays open", async () => {
    const { db, github, replies } = await setup();
    const row = (number: number, threadId: string | null, authorBot = threadId !== "RT_3") => ({
      number,
      pullNumber: 7,
      target: "thread" as const,
      commentId: (threadId ? 9000 : 9100) + number,
      threadId,
      author: null,
      authorBot: threadId !== null && authorBot,
      excerpt: "Stopped pods keep counting.",
    });
    const rows = ["RT_1", "RT_2", "RT_3", "RT_4", null, null].map((id, index) =>
      row(index + 1, id),
    );
    await recordReplyTargets(db, "eng-1", "restart-bots", rows, 1_000);
    await report(
      db,
      "R1 not changed: A.\nR2 answered: B.\nR3 not changed: C.\nR4 not changed: D.\nR5 answered: E.\nR6 not changed: F.",
    );
    const reads: number[] = [];
    const { threads } = replies.host;
    const fake: ReviewReplyHost = {
      ...github,
      host: {
        ...replies.host,
        threads: {
          ...threads,
          resolve: async (change, threadId) =>
            threadId === "RT_4"
              ? { state: "unavailable", message: "The host didn't answer." }
              : threads.resolve(change, threadId),
          list: async ({ number }) => {
            reads.push(number);
            return {
              known: true,
              value: [
                hostThread("RT_5", [
                  [9005, true],
                  [9105, false],
                ]),
                hostThread("RT_6", [[9106, false]]),
              ],
            };
          },
        },
      },
    };
    const input = { itemId: "eng-1", pullNumber: 7, head: "abcdef1234567890", now: () => 3_000 };
    await expect(postReviewReplies(db, input, fake)).rejects.toThrow(
      "Posting the review replies failed",
    );
    expect(replies.replies.map((reply) => reply.threadId)).toEqual([
      "RT_1",
      "RT_2",
      "RT_3",
      "RT_4",
      "RT_5",
      "RT_6",
    ]);
    expect(replies.resolved).toEqual(["RT_1", "RT_2", "RT_5"]);
    expect(reads).toEqual([7]);
    expect(await db.run((q) => unpostedReviewRepliesSteps(q, "eng-1", 7))).toEqual([]);
  });

  test.each(["reply", "resolve", "comment"] as const)(
    "Paws that dies in its %s call posts nothing twice and still resolves the thread",
    async (dies) => {
      const { db, github, replies } = await setup();
      const row = { pullNumber: 7, author: "pascal", excerpt: "Fix the sorting." };
      await recordReplyTargets(
        db,
        "eng-1",
        "restart-dies",
        [
          { ...row, number: 1, target: "thread", commentId: 9001, threadId: "RT_0" },
          { ...row, number: 2, target: "conversation", commentId: 9003, threadId: null },
        ],
        1_000,
      );
      await report(db, "R1 fixed: Sort descending.\nR2 not changed: A fresh read is required.");
      const { changes, threads } = replies.host;
      const list: HostThreads["list"] = async () => {
        const thread = hostThread("RT_0", [[9001, false]]);
        const written = replies.replies.map(({ body }) => ({ ...thread.comments[0]!, body }));
        return { known: true, value: [{ ...thread, comments: [...thread.comments, ...written] }] };
      };
      const died = Promise.withResolvers<"died">();
      const dead = () => {
        died.resolve("died");
        return new Promise<never>(() => {});
      };
      const fake: ReviewReplyHost["host"] = {
        changes: {
          ...changes,
          comment: async (change, body) => {
            const answer = await changes.comment(change, body);
            return dies === "comment" ? dead() : answer;
          },
        },
        threads: {
          list,
          reply: async (change, threadId, body) => {
            const answer = await threads.reply(change, threadId, body);
            return dies === "reply" ? dead() : answer;
          },
          resolve: async (change, threadId) =>
            dies === "resolve" ? dead() : threads.resolve(change, threadId),
        },
      };
      const input = { itemId: "eng-1", pullNumber: 7, now: () => 3_000 };
      expect(
        await Promise.race([
          postReviewReplies(db, { ...input, head: "abcdef1234567890" }, { ...github, host: fake }),
          died.promise,
        ]),
      ).toBe("died");

      expect(
        await postReviewReplies(
          db,
          { ...input, head: "9999999234567890" },
          { ...github, host: { changes, threads: { ...threads, list } } },
        ),
      ).toBe(dies === "comment" ? 0 : 1);
      expect(replies.replies).toHaveLength(1);
      expect(replies.comments).toHaveLength(1);
      expect(replies.resolved).toEqual(["RT_0"]);
      expect(await db.run((q) => unpostedReviewRepliesSteps(q, "eng-1", 7))).toEqual([]);
    },
  );

  const listing =
    (answer: Known<readonly HostThread[]>): HostThreads["list"] =>
    async () =>
      answer;
  const cases: [string, HostThreads["list"] | null, string[]][] = [
    ["the host has no review threads", null, []],
    ["the threads can't be read", listing({ known: false, reason: "No answer." }), []],
    [
      "the thread is already resolved",
      listing({ known: true, value: [hostThread("RT_0", [[9001, false]], true)] }),
      ["RT_0"],
    ],
  ];
  test.each(cases)("no thread is resolved when %s", async (_, list, answered) => {
    const { db, github, replies } = await setup();
    await recordReplyTargets(
      db,
      "eng-1",
      "restart-parts",
      [
        {
          number: 1,
          pullNumber: 7,
          target: "thread",
          commentId: 9001,
          threadId: null,
          author: "pascal",
          excerpt: "Fix the sorting.",
        },
      ],
      1_000,
    );
    await report(db, "R1 fixed: Sort descending.");
    const { changes, threads } = replies.host;
    const host = list ? { changes, threads: { ...threads, list } } : { changes };
    await postReviewReplies(
      db,
      { itemId: "eng-1", pullNumber: 7, head: "abcdef1234567890", now: () => 3_000 },
      { ...github, host },
    ).catch((error: unknown) => expect(String(error)).toContain("review replies failed"));
    expect(replies.replies.map(({ threadId }) => threadId)).toEqual(answered);
    expect(replies.comments.map(({ body }) => body.split("\n")[0])).toEqual(
      answered.length ? [] : ["> @pascal: Fix the sorting."],
    );
    expect(replies.resolved).toEqual([]);
    expect(await db.run((q) => unpostedReviewRepliesSteps(q, "eng-1", 7))).toEqual([]);
  });

  test("a permanently failed resolution leaves later replies and resolutions independent", async () => {
    const { db, github, replies } = await setup();
    await recordReplyTargets(
      db,
      "eng-1",
      "restart-fix",
      [
        {
          number: 1,
          pullNumber: 7,
          target: "thread",
          commentId: 9001,
          threadId: "RT_0",
          author: "pascal",
          excerpt: "Fix the sorting.",
        },
        {
          number: 2,
          pullNumber: 7,
          target: "thread",
          commentId: 9002,
          threadId: "RT_1",
          author: "pascal",
          excerpt: "Fix the cache.",
        },
        {
          number: 3,
          pullNumber: 7,
          target: "conversation",
          commentId: 9003,
          threadId: null,
          author: "pascal",
          excerpt: "Why bypass the cache?",
        },
      ],
      1_000,
    );
    await report(
      db,
      "R1 fixed: Sort descending.\nR2 fixed: Include the tenant.\nR3 not changed: A fresh read is required.",
    );
    const input = { itemId: "eng-1", pullNumber: 7, head: "abcdef1234567890", now: () => 3_000 };
    const attempts: string[] = [];
    const { threads } = replies.host;
    const failing: ReviewReplyHost = {
      ...github,
      host: {
        ...replies.host,
        threads: {
          ...threads,
          resolve: async (change, threadId) => {
            attempts.push(threadId);
            return threadId === "RT_0"
              ? { state: "refused", message: "The host refused." }
              : threads.resolve(change, threadId);
          },
        },
      },
    };
    await expect(postReviewReplies(db, input, failing)).rejects.toThrow(
      "Posting the review replies failed",
    );
    expect(replies.replies).toHaveLength(2);
    expect(replies.comments).toHaveLength(1);
    expect(replies.resolved).toEqual(["RT_1"]);
    expect(attempts).toEqual(["RT_0", "RT_1"]);
    expect(await db.run((q) => unpostedReviewRepliesSteps(q, "eng-1", 7))).toEqual([]);
    expect(await postReviewReplies(db, input, failing)).toBe(0);
    expect(replies.replies).toHaveLength(2);
    expect(replies.comments).toHaveLength(1);
    expect(attempts).toEqual(["RT_0", "RT_1"]);
  });

  test.each([
    ["paws-test[bot]", "A reply without a marker."],
    ["pascal", `**Fixed** in abcdef1.\n\n${REVIEW_REPLY_MARKER}`],
  ])("Paws replies from %s never come back as new comments", async (author, body) => {
    const { db, conversation } = await setup();
    await conversation({ id: 3002, author, body });
    expect(await pullCommentOutcome(db, "conversation", 3002)).toBeUndefined();
  });
});

describe("a fix turn cannot end until every comment has its own reply", () => {
  async function handedOff() {
    const context = await setup();
    const { db, caps, review, inline, conversation } = context;
    await inline({
      id: 9001,
      review: 601,
      author: "pascal",
      body: "Wrong order.",
      path: "src/rank.ts",
    });
    await review({
      id: 601,
      author: "pascal",
      state: "changes_requested",
      body: "Fix the ranking.",
    });
    await conversation({ id: 3001, author: "pascal", body: "Why skip the cache?" });
    expect(await handlePullReview(db, 601, caps)).toBe("restarted");
    return context;
  }
  async function turnEnds(
    db: Awaited<ReturnType<typeof setup>>["db"],
    finalMessage: string,
    now = 5_000,
  ) {
    await applyWorkItemEvent(db, "eng-1", "dispatched");
    const item = (await getWorkItem(db, "eng-1"))!;
    return checkReviewReplies(db, {
      item,
      runId: item.currentRunId!,
      sessionId: "s-1",
      finalMessage,
      now,
    });
  }
  const latestHandoff = async (db: Awaited<ReturnType<typeof setup>>["db"]) =>
    (await jobs(db, JOB_KIND.resume)).at(-1)!.payload as { handoff: string; reason: string };

  test("a missing entry sends the turn straight back with that entry, spending no fix round", async () => {
    const { db } = await handedOff();
    const rounds = await fixRounds(db, "eng-1");
    const final = "## Review replies\nR1 fixed: Sorted descending.\nR3 not changed: A fresh read.";
    const runId = (await getWorkItem(db, "eng-1"))!.currentRunId!;
    expect(await turnEnds(db, final)).toBe("sent_back");
    expect((await getRun(db, runId))!.status).toBe("ended");
    const sentBack = await latestHandoff(db);
    expect(sentBack.reason).toBe("follow_up");
    expect(sentBack.handoff).toContain("R2. Review by @pascal: Fix the ranking.");
    expect(sentBack.handoff).not.toContain("R1.");
    expect(sentBack.handoff).not.toContain("R3.");
    expect(sentBack.handoff).toContain("A summary saying you fixed everything is not a reply");
    expect(await fixRounds(db, "eng-1")).toBe(rounds);
    expect((await getWorkItem(db, "eng-1"))!.state).toBe("queued");
    expect((await unreportedReviewReplies(db, "eng-1")).map((reply) => reply.number)).toEqual([2]);
  });

  test("the third incomplete end in the same round asks the team", async () => {
    const { db } = await handedOff();
    expect(await turnEnds(db, "R1 fixed: Sorted.\nR3 not changed: Fresh read.")).toBe("sent_back");
    expect(await turnEnds(db, "I fixed everything.")).toBe("sent_back");
    expect(await turnEnds(db, "All comments are addressed.")).toBe("asked");
    expect((await getWorkItem(db, "eng-1"))!.state).toBe("awaiting_input");
    expect((await getRun(db, (await getWorkItem(db, "eng-1"))!.currentRunId!))!.status).toBe(
      "ended",
    );
    const question = (await findOpenQuestion(db, "s-1"))!;
    expect(question.body).toContain("R2. Review by @pascal: Fix the ranking.");
    expect(question.body).not.toContain("R1.");
    expect((await unreportedReviewReplies(db, "eng-1")).map((reply) => reply.number)).toEqual([2]);
  });

  test("an entry without text is missing", async () => {
    const { db } = await handedOff();
    const final = "R1 fixed: Sorted.\nR2 fixed: **\nR3 not changed: Fresh read.";
    expect(await turnEnds(db, final)).toBe("sent_back");
    expect((await latestHandoff(db)).handoff).toContain("R2. Review by @pascal");
    expect((await unreportedReviewReplies(db, "eng-1")).map((reply) => reply.number)).toEqual([2]);
  });

  test("an emoji is a reply", async () => {
    const { db } = await handedOff();
    expect(
      await turnEnds(db, "R1 fixed: ✅\nR2 not changed: 👍\nR3 not changed: Fresh read."),
    ).toBe("complete");
  });

  test("a turn end another writer overtook keeps nothing and sends nothing", async () => {
    const { db } = await handedOff();
    await applyWorkItemEvent(db, "eng-1", "dispatched");
    const item = (await getWorkItem(db, "eng-1"))!;
    const resumes = (await jobs(db, JOB_KIND.resume)).length;
    await applyWorkItemEvent(db, "eng-1", "turn_ended");
    const final = "R1 fixed: Sorted.";
    expect(
      await checkReviewReplies(db, {
        item,
        runId: item.currentRunId!,
        sessionId: "s-1",
        finalMessage: final,
        now: 5_000,
      }),
    ).toBe("stale");
    expect(await jobs(db, JOB_KIND.resume)).toHaveLength(resumes);
    expect((await unreportedReviewReplies(db, "eng-1")).map((reply) => reply.number)).toEqual([
      1, 2, 3,
    ]);
  });

  test("a complete section goes on to Closeout", async () => {
    const { db } = await handedOff();
    const resumes = (await jobs(db, JOB_KIND.resume)).length;
    const final = "R1 fixed: Sorted.\nR2 fixed: Ranked.\nR3 not changed: Fresh read.";
    expect(await turnEnds(db, final)).toBe("complete");
    expect(await jobs(db, JOB_KIND.resume)).toHaveLength(resumes);
    expect((await getWorkItem(db, "eng-1"))!.state).toBe("running");
    expect(await unreportedReviewReplies(db, "eng-1")).toEqual([]);
  });
});

describe("comments after the fix rounds are spent get replies once the team answers", () => {
  async function asked(via: "comments" | "review") {
    const context = await setup();
    const { db, caps, review, inline } = context;
    const spent = { ...caps, fixRoundLimit: () => syncSteps(() => 0) };
    await inline({
      id: 9001,
      review: 601,
      author: "pascal",
      body: "This sorts the wrong way round.",
      path: "src/rank.ts",
    });
    if (via === "review") {
      await review({ id: 601, author: "pascal", state: "changes_requested", body: "Fix it." });
      expect(await handlePullReview(db, 601, spent)).toBe("asked");
    } else {
      await inline({
        id: 9101,
        review: 701,
        author: "cursor[bot]",
        body: "Bug: the cache key ignores the tenant.",
        path: "src/cache.ts",
      });
      expect(await handlePullComments(db, "eng-1", spent)).toBe("asked");
    }
    expect((await findOpenQuestion(db, "s-1"))?.kind).toBe("ci-help");
    expect(await jobs(db, JOB_KIND.resume)).toHaveLength(0);
    return context;
  }
  const answer = (db: Awaited<ReturnType<typeof setup>>["db"], body: string) =>
    db.transaction((q) =>
      answerOpenSteps(
        q,
        { sessionId: "s-1", deliveryId: "a-1", body, answeredBy: "lead", now: 1_500 },
        questionEffects(db, { now: 1_500 }),
      ),
    );
  async function turnEnds(db: Awaited<ReturnType<typeof setup>>["db"], finalMessage: string) {
    await applyWorkItemEvent(db, "eng-1", "dispatched");
    const item = (await getWorkItem(db, "eng-1"))!;
    return checkReviewReplies(db, {
      item,
      runId: item.currentRunId!,
      sessionId: "s-1",
      finalMessage,
      now: 5_000,
    });
  }

  test("continue fixing hands over the reply list; replies post and only the fixed thread resolves", async () => {
    const { db, github, replies } = await asked("comments");
    await answer(db, "continue fixing");
    const text = await handoffText(db);
    expect(text).toContain("continue fixing");
    expect(text).toContain("A summary saying you fixed everything is not a reply");
    expect(text).toContain(
      "R1. Thread by @pascal: src/rank.ts:12: This sorts the wrong way round.",
    );
    expect(text).toContain("R2. Thread by @cursor[bot]: src/cache.ts:40: Bug: the cache key");
    expect(await turnEnds(db, "R1 fixed: Sorted descending.\nR2 not changed: Out of scope.")).toBe(
      "complete",
    );
    const input = { itemId: "eng-1", pullNumber: 7, head: "abcdef1234567890", now: () => 6_000 };
    expect(await postReviewReplies(db, input, github)).toBe(2);
    expect(replies.replies.map((reply) => [reply.threadId, reply.body.split("\n")[0]])).toEqual([
      ["RT_0", "**Fixed** in abcdef1. Sorted descending."],
      ["RT_1", "**Not changed.** Out of scope."],
    ]);
    expect(replies.resolved).toEqual(["RT_0"]);
  });

  test("a changes-requested review lists its thread and body, and a turn without them goes back", async () => {
    const { db } = await asked("review");
    await answer(db, "continue fixing");
    const text = await handoffText(db);
    expect(text).toContain(
      "R1. Thread by @pascal: src/rank.ts:12: This sorts the wrong way round.",
    );
    expect(text).toContain("R2. Review by @pascal: Fix it.");
    expect(await turnEnds(db, "I fixed everything.")).toBe("sent_back");
    expect((await jobs(db, JOB_KIND.resume)).at(-1)!.payload).toMatchObject({
      reason: "follow_up",
    });
    expect((await unreportedReviewReplies(db, "eng-1")).map((reply) => reply.number)).toEqual([
      1, 2,
    ]);
  });

  test("an answered Stop ends the item and keeps no reply rows", async () => {
    const { db, github, replies } = await asked("comments");
    expect(await unreportedReviewReplies(db, "eng-1")).toHaveLength(2);
    await answer(db, "Stop");
    expect((await getWorkItem(db, "eng-1"))!.state).toBe("failed");
    expect(await jobs(db, JOB_KIND.resume)).toHaveLength(0);
    expect(await unreportedReviewReplies(db, "eng-1")).toEqual([]);
    const input = { itemId: "eng-1", pullNumber: 7, head: "abcdef1234567890", now: () => 6_000 };
    expect(await postReviewReplies(db, input, github)).toBe(0);
    expect(replies.replies).toEqual([]);
  });
});

describe("parseReviewReplies", () => {
  test("reads the outcome and reply of each numbered line, in the forms agents write them", () => {
    const reports = parseReviewReplies(
      [
        "Review replies:",
        "- R1 fixed: Sorted descending.",
        "**R2** answered — It runs on every push.",
        "R3. Not changed: Out of scope here.",
        "R4 declined: Would break the cache.",
        "R5 fixed:",
        "Some other line R6 fixed: not at the start",
      ].join("\n"),
    );
    expect([...reports.entries()]).toEqual([
      [1, { outcome: "fixed", reply: "Sorted descending." }],
      [2, { outcome: "answered", reply: "It runs on every push." }],
      [3, { outcome: "not_changed", reply: "Out of scope here." }],
      [4, { outcome: "not_changed", reply: "Would break the cache." }],
    ]);
  });
});

describe("Paws's own comments", () => {
  test("isPawsComment matches the App's bot login or the marker", () => {
    const app = "paws-arcade[bot]";
    expect(isPawsComment({ author: "paws-arcade[bot]", body: "x" }, app)).toBe(true);
    expect(isPawsComment({ author: "Paws-Arcade", body: "x" }, app)).toBe(true);
    expect(isPawsComment({ author: "rev", body: `ok\n\n${REVIEW_REPLY_MARKER}` }, null)).toBe(true);
    expect(isPawsComment({ author: "rev", body: "please fix" }, app)).toBe(false);
    expect(isPawsComment({ author: "paws-arcade[bot]", body: "x" }, null)).toBe(false);
  });

  test("replyTargets skips a thread Paws started and keeps a person's thread without Paws's reply", () => {
    const targets = replyTargets({
      pullNumber: 7,
      appLogin: "paws-arcade[bot]",
      threads: [
        {
          id: "RT_1",
          path: "src/a.ts",
          line: 1,
          outdated: false,
          comments: [{ author: "paws-arcade[bot]", body: "Paws note", reviewId: 601 }],
        },
        {
          id: "RT_3",
          path: "src/c.ts",
          line: 3,
          outdated: false,
          comments: [{ author: "cursor", bot: true, body: "Bug", reviewId: 601, databaseId: 3 }],
        },
        {
          id: "RT_4",
          path: "src/d.ts",
          line: 4,
          outdated: false,
          comments: [
            { author: "visitor", body: "Question", reviewId: 601, databaseId: 4 },
            { author: "cursor", bot: true, body: "Agreed", reviewId: 601, databaseId: 5 },
          ],
        },
        {
          id: "RT_6",
          path: "src/f.ts",
          line: 6,
          outdated: false,
          comments: [
            { author: "cursor", bot: true, body: "Bug", reviewId: 601, databaseId: 7 },
            { author: "rev", body: "Agreed", reviewId: 601, databaseId: 8 },
          ],
        },
        {
          id: "RT_2",
          path: "src/b.ts",
          line: 2,
          outdated: false,
          comments: [
            { author: "rev", body: "Fix this", reviewId: 601, databaseId: 1 },
            { author: "paws-arcade[bot]", body: "Fixed", reviewId: 602, databaseId: 2 },
          ],
        },
      ],
      reviews: [
        { reviewId: 601, reviewer: "rev", body: "" },
        { reviewId: 602, reviewer: "paws-arcade[bot]", body: "Paws review" },
      ],
      comments: [],
    });
    expect(targets.map((target) => [target.threadId, target.author, target.authorBot])).toEqual([
      ["RT_3", "cursor", true],
      ["RT_4", "visitor", false],
      ["RT_6", "cursor", true],
      ["RT_2", "rev", false],
    ]);
  });
});
