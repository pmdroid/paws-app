import { deliverGitHub } from "../../test/github-delivery";
import {
  memberGitHubCommit,
  createFakeMergeQueue,
  createFakeReviewThreads,
  leaveGitHubMergeQueue,
  readReviewThreads,
  type FakeReviewThread,
  type GitHubClient,
} from "../../test/github-fixture";
import { afterEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { StoredReviewFinding } from "../closeout";
import { JOB_KIND, type RepositoryPermission } from "../core";
import {
  applyWorkItemEvent,
  beginImplementRun,
  bindWorkItemRepository,
  enterMergeQueue,
  fixRounds,
  getPullReviewSteps,
  getWorkItem,
  insertQueuedItem,
  itemWorkspaceGitHubMembers,
  listReviewEscapes,
  markCloseoutAccepted,
  pendingPullComments,
  recordItemPullRequest,
  listJobs,
  listOutbox,
  syncSteps,
} from "../db";
import { advanceMerge, type MergeCapabilities } from "../merge";
import { findOpenQuestion } from "../questions";
import type { PullCommentFilter } from "./pull-comments";
import {
  CONTRADICTION_INSTRUCTION,
  REVIEW_FIX_INSTRUCTION,
  handlePullReview,
  type PullReviewCapabilities,
} from "./pull-reviews";
import { withoutPawsComments, withoutUntrustedComments } from "./review-replies";
import { knownThreads, THREADS_NOT_AVAILABLE } from "./review-threads";
import { worktreeBranch } from "./sources";
import { seed } from "../../test/pglite-fixtures";
import { tempStore } from "../../test/pglite";
import {
  githubUserId,
  linkReviewers,
  reviewer,
  startWithReviewers,
} from "../../test/linked-reviewers";

const closeStores: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closeStores.splice(0)) await close();
});

const THREADS: FakeReviewThread[] = [
  {
    path: "src/rank.ts",
    line: 12,
    comments: [
      {
        author: "rev",
        authorAssociation: "MEMBER",
        body: "This sorts the wrong way round.",
        reviewId: 501,
      },
      { author: "pascal", authorAssociation: "OWNER", body: "Agreed.", reviewId: 502 },
    ],
  },
  { resolved: true, path: "src/old.ts", comments: [{ author: "rev", body: "Done already." }] },
  {
    path: "README.md",
    line: 3,
    comments: [{ author: "rev", authorAssociation: "MEMBER", body: "Typo here.", reviewId: 777 }],
  },
];

async function setup(
  threads = THREADS,
  options: { commentsPerPage?: number; start?: "dashboard" | "linear" } = {},
) {
  const { db, close } = await tempStore();
  closeStores.push(close);
  if (options.start) await startWithReviewers(db, "eng-1", ["member", "rev"], options.start);
  else {
    await insertQueuedItem(db, { id: "eng-1", now: 1, sessionKey: "s-1" });
    await linkReviewers(db, "eng-1", ["member", "rev"]);
  }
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
  const github = createFakeReviewThreads(threads, options);
  const queue = createFakeMergeQueue();
  const client: GitHubClient = {
    request: async (request) =>
      github.respond(request) ?? (await queue.respond(request)) ?? { status: 404, body: null },
  };
  const tokenProvider = { mode: "app" as const, tokenFor: async () => "token" };
  let busy = false;
  let limit = 3;
  let findings: StoredReviewFinding[] = [];
  const caps: PullReviewCapabilities = {
    now: () => 10,
    busy: async () => busy,
    threads: (_, pullNumber) =>
      readReviewThreads({
        client,
        owner: "acme",
        repo: "one",
        prNumber: pullNumber,
        tokenProvider,
      }),
    pullHead: async () => null,
    leaveMergeQueue: async (_, pullNumber) => {
      const left = await leaveGitHubMergeQueue({
        client,
        owner: "acme",
        repo: "one",
        prNumber: pullNumber,
        tokenProvider,
      });
      return left === "left" ? "removed" : left;
    },
    fixRoundLimit: () => syncSteps(() => limit),
    closeoutFindings: async () => findings,
    session: (item) => item.sessionKey,
    flush: async () => {},
  };
  let delivery = 0;
  const permissionReads: string[] = [];
  const deliver = async (review: {
    id: number;
    state: string;
    body?: string;
    action?: string;
    branch?: string;
    headRepository?: number | null;
    pull?: number;
    association?: string;
    author?: string;
    permission?: RepositoryPermission;
  }) =>
    deliverGitHub(
      db,
      {
        deliveryId: `d-${(delivery += 1)}`,
        event: "pull_request_review",
        payload: JSON.stringify({
          action: review.action ?? "submitted",
          review: {
            id: review.id,
            state: review.state,
            body: review.body ?? "",
            commit_id: "h",
            author_association: review.association ?? "MEMBER",
            user: reviewer(review.author ?? "rev"),
          },
          pull_request: {
            number: review.pull ?? 7,
            head: {
              ref: review.branch ?? worktreeBranch((await getWorkItem(db, "eng-1"))!),
              sha: "h",
              repo: review.headRepository === null ? null : { id: review.headRepository ?? 11 },
            },
          },
          repository: { id: 11, name: "one", owner: { login: "acme" } },
        }),
      },
      5,
      {
        appId: async () => null,
        appLogin: () => null,
        ignoredComments: () => ({ bots: [], markers: [] }),
        repositoryPermission: async (_, login) => {
          permissionReads.push(login);
          if (review.permission === undefined) return "write";
          return review.permission;
        },
      },
    );
  return {
    db,
    github,
    queue,
    caps,
    deliver,
    permissionReads,
    setBusy: (value: boolean) => (busy = value),
    setLimit: (value: number) => (limit = value),
    setFindings: (value: StoredReviewFinding[]) => (findings = value),
  };
}

const reviewJobs = async (db: Awaited<ReturnType<typeof setup>>["db"]) =>
  (await listJobs(db)).filter((job) => job.queue === JOB_KIND.pullReview);
const resumeJobs = async (db: Awaited<ReturnType<typeof setup>>["db"]) =>
  (await listJobs(db)).filter((job) => job.queue === JOB_KIND.resume);
const feedbackActivities = async (db: Awaited<ReturnType<typeof setup>>["db"]) =>
  (await listOutbox(db))
    .filter((row) => row.op === "activity" && row.idempotencyKey.startsWith("pull-feedback:"))
    .map((row) => {
      const payload = row.payload as { kind: string; body: string };
      return { key: row.idempotencyKey, kind: payload.kind, body: payload.body };
    });

describe("changes-requested reviews", () => {
  for (const start of ["dashboard", "linear"] as const) {
    test(`a GitHub member with push access requests changes on work from ${start}`, async () => {
      const { db, deliver, caps, permissionReads } = await setup([], { start });
      await deliver({ id: 1, author: "visitor", state: "changes_requested" });
      await deliver({ id: 2, author: "rev", state: "changes_requested", permission: "read" });
      await deliver({
        id: 3,
        author: "rev",
        state: "changes_requested",
        body: "Keep the original order.",
      });
      expect(permissionReads).toEqual(["rev", "rev"]);
      expect((await reviewJobs(db)).map((job) => job.jobKey)).toEqual(["pull-review:3"]);
      expect(await handlePullReview(db, 3, caps)).toBe("restarted");
      expect((await resumeJobs(db))[0]?.payload).toMatchObject({
        handoff: expect.stringContaining("Keep the original order."),
      });
    });

    test(`a member’s own commit is recognized on work from ${start}`, async () => {
      const { db } = await setup([], { start });
      const members = await itemWorkspaceGitHubMembers(db, "eng-1");
      const rev = reviewer("rev");
      expect(memberGitHubCommit(members, rev, rev, false)).toBe(true);
    });

    test(`credit links override sign-in and revocation or removal excludes feedback on work from ${start}`, async () => {
      const { db, deliver, permissionReads } = await setup([], { start });
      await seed(db, (q) =>
        q.orm.insert(q.t.verifiedGithubAttribution).values({
          workspaceId: "workspace",
          userId: "rev",
          githubId: githubUserId("work"),
          login: "work",
          name: "Work",
          consentedAt: 1,
          revision: 1,
        }),
      );
      await deliver({ id: 1, author: "rev", state: "changes_requested" });
      await deliver({ id: 2, author: "work", state: "changes_requested" });
      await seed(
        db,
        (q) =>
          q.orm
            .update(q.t.verifiedGithubAttribution)
            .set({ revokedAt: 2, consentedAt: null })
            .where(eq(q.t.verifiedGithubAttribution.userId, "rev")),
        (q) =>
          q.orm
            .update(q.t.workspaceMember)
            .set({ revokedAt: 2 })
            .where(eq(q.t.workspaceMember.userId, "member")),
      );
      for (const [i, author] of ["rev", "work", "member"].entries())
        await deliver({ id: i + 3, author, state: "changes_requested" });
      expect(permissionReads).toEqual(["work"]);
      expect((await reviewJobs(db)).map((job) => job.jobKey)).toEqual(["pull-review:2"]);
    });
  }
  test("reads author ids and keeps only linked members who can push and listed review apps", async () => {
    const owner = { author: "owner", authorId: 1, body: "Owner comment", bot: false };
    const member = { author: "member", authorId: githubUserId("member"), body: "Member reply" };
    const bot = { author: "checks[bot]", body: "Bot reply", bot: true };
    const other = { author: "other[bot]", body: "Unlisted bot", bot: true };
    const visitor = { author: "visitor", body: "Visitor comment", bot: false };
    const { db, caps } = await setup(
      [{ comments: [owner, visitor] }, { comments: [visitor, member, bot, other] }],
      { commentsPerPage: 2 },
    );
    const item = (await getWorkItem(db, "eng-1"))!;
    const threads = knownThreads(await caps.threads(item, 7));
    const parsed = (comment: FakeReviewThread["comments"][number]) => ({
      ...comment,
      author: comment.author ?? null,
      reviewId: null,
    });
    expect(threads.map((thread) => thread.comments)).toEqual([
      [parsed(owner), parsed(visitor)],
      [parsed(visitor), parsed(member), parsed(bot), parsed(other)],
    ]);
    const reads: string[] = [];
    const filter: PullCommentFilter = {
      appId: async () => null,
      appLogin: () => null,
      ignoredComments: () => ({ bots: ["other[bot]"], markers: [], reviewApps: ["Checks"] }),
      repositoryPermission: async (_, login) => (reads.push(login), "write"),
    };
    const at = { itemId: item.id, pullNumber: 7 };
    const linked = await itemWorkspaceGitHubMembers(db, item.id);
    expect(await withoutUntrustedComments(threads, "acme/one", filter, linked, at)).toEqual([
      { ...threads[1]!, comments: [parsed(member), parsed(bot)], openerBot: false },
    ]);
    expect(reads).toEqual(["member"]);
  });

  test("hand the agent the review without a thread only Paws wrote in", async () => {
    const { db, caps, deliver } = await setup([
      {
        path: "src/rank.ts",
        line: 12,
        comments: [{ author: "rev", body: "This sorts the wrong way round.", reviewId: 501 }],
      },
      {
        path: "src/paws.ts",
        line: 4,
        comments: [{ author: "paws-test[bot]", body: "Paws noted this.", reviewId: 900 }],
      },
    ]);
    const threads = caps.threads;
    caps.threads = async (item, pullNumber) =>
      withoutPawsComments(knownThreads(await threads(item, pullNumber)), "paws-test[bot]");
    await deliver({ id: 501, state: "changes_requested", body: "Please fix the ranking." });
    expect(await handlePullReview(db, 501, caps)).toBe("restarted");
    const [resume] = await resumeJobs(db);
    const payload = resume?.payload as { handoff: string };
    expect(payload.handoff).toContain("Please fix the ranking.");
    expect(payload.handoff).toContain("This sorts the wrong way round.");
    expect(payload.handoff).not.toContain("Paws noted this.");
    expect(payload.handoff).not.toContain("src/paws.ts");
  });

  test("say that review threads are not available on a host without them", async () => {
    const { db, caps, deliver } = await setup();
    caps.threads = async () => "not_available";
    await deliver({ id: 501, state: "changes_requested", body: "Please fix the ranking." });
    expect(await handlePullReview(db, 501, caps)).toBe("restarted");
    const [resume] = await resumeJobs(db);
    const payload = resume?.payload as { handoff: string };
    expect(payload.handoff).toContain("Please fix the ranking.");
    expect(payload.handoff).toContain(THREADS_NOT_AVAILABLE);
    expect(payload.handoff).not.toContain("Unresolved review threads");
  });

  test("restart the item once per review id with the review and its unresolved threads", async () => {
    const { db, caps, deliver, github } = await setup();
    await deliver({ id: 501, state: "changes_requested", body: "Please fix the ranking." });
    await deliver({ id: 501, state: "changes_requested", body: "Please fix the ranking." });
    expect((await reviewJobs(db)).map((job) => [job.jobKey, job.payload])).toEqual([
      ["pull-review:501", { reviewId: 501 }],
    ]);

    expect(await handlePullReview(db, 501, caps)).toBe("restarted");
    expect((await getWorkItem(db, "eng-1"))?.state).toBe("queued");
    expect(await fixRounds(db, "eng-1")).toBe(1);
    const [resume] = await resumeJobs(db);
    expect(resume?.jobKey).toBe("review:eng-1:501");
    const payload = resume?.payload as { reason: string; handoff: string };
    expect(payload.reason).toBe("review");
    expect(payload.handoff).toContain("@rev requested changes on pull request #7.");
    expect(payload.handoff).toContain("Please fix the ranking.");
    expect(payload.handoff).toContain("`src/rank.ts:12`");
    expect(payload.handoff).toContain("@rev: This sorts the wrong way round.");
    expect(payload.handoff).toContain("@pascal: Agreed.");
    expect(payload.handoff).toContain("Typo here.");
    expect(payload.handoff).not.toContain("Done already.");
    expect(payload.handoff).toContain(`${REVIEW_FIX_INSTRUCTION}\n\nReply list.`);
    expect((await db.run((q) => getPullReviewSteps(q, 501)))?.outcome).toBe("restarted");
    expect(await feedbackActivities(db)).toEqual([
      {
        key: "pull-feedback:review:eng-1:501",
        kind: "thought",
        body: "@rev requested changes on pull request #7. The agent is working on them.",
      },
    ]);

    expect(await deliver({ id: 501, state: "changes_requested" })).toBe(true);
    expect(await handlePullReview(db, 501, caps)).toBe("done");
    expect(await reviewJobs(db)).toHaveLength(1);
    expect(await resumeJobs(db)).toHaveLength(1);
    expect(await feedbackActivities(db)).toHaveLength(1);
    expect(github.reads).toBe(1);
  });

  test("a review thread on a file an open Closeout finding names is quoted beside it", async () => {
    const { db, caps, deliver, setFindings } = await setup();
    setFindings([
      {
        reviewId: "independent-review",
        severity: "P2",
        location: "src/rank.ts:14",
        path: "src/rank.ts",
        explanation: "Ties must keep insertion order.",
        status: "open",
      },
    ]);
    await deliver({ id: 501, state: "changes_requested", body: "Please fix the ranking." });
    expect(await handlePullReview(db, 501, caps)).toBe("restarted");
    const { handoff } = (await resumeJobs(db))[0]!.payload as { handoff: string };
    expect(handoff).toContain("- open, P2 at `src/rank.ts:14`: Ties must keep insertion order.");
    expect(handoff).toContain(
      '- @rev at `src/rank.ts:12`: "This sorts the wrong way round."\n  Closeout (open) at `src/rank.ts:14`: "Ties must keep insertion order."',
    );
    expect(handoff).not.toContain('Typo here."');
    expect(handoff).toContain(CONTRADICTION_INSTRUCTION);
    expect(handoff).toContain(`${REVIEW_FIX_INSTRUCTION}\n\nReply list.`);
  });

  test("a review fix on an accepted head is one candidate review escape, even redelivered", async () => {
    const { db, caps, deliver } = await setup();
    await markCloseoutAccepted(db, "eng-1", "h");
    await deliver({ id: 501, state: "changes_requested", body: "The ranking is reversed." });
    await deliver({ id: 501, state: "changes_requested", body: "The ranking is reversed." });
    expect(await handlePullReview(db, 501, caps)).toBe("restarted");
    expect(await handlePullReview(db, 501, caps)).toBe("done");
    await deliver({ id: 501, state: "changes_requested", body: "The ranking is reversed." });
    expect(await handlePullReview(db, 501, caps)).toBe("done");
    expect(await listReviewEscapes(db)).toEqual([
      expect.objectContaining({
        triggerKey: "review:eng-1:501",
        trigger: "review",
        acceptedHead: "h",
        pullNumber: 7,
        detail: { comments: [{ id: 501, author: "rev", body: "The ranking is reversed." }] },
      }),
    ]);
  });

  test("wait for a running turn or evaluation, and hold the merge until the restart", async () => {
    const { db, caps, deliver, setBusy } = await setup();
    await seed(db, (q) =>
      q.orm.update(q.t.workItem).set({ state: "verifying" }).where(eq(q.t.workItem.id, "eng-1")),
    );
    await deliver({ id: 501, state: "changes_requested" });
    expect(await handlePullReview(db, 501, caps)).toBe("wait");

    await applyWorkItemEvent(db, "eng-1", "closeout_accepted");
    expect((await getWorkItem(db, "eng-1"))?.state).toBe("merge_queue");
    setBusy(true);
    expect(await handlePullReview(db, 501, caps)).toBe("wait");
    const step = await advanceMerge(
      db,
      { itemId: "eng-1", payload: {}, jobId: 1 },
      laneCapabilities(),
    );
    expect(step).toMatchObject({ kind: "wait", reason: "review", queued: true });

    setBusy(false);
    expect(await handlePullReview(db, 501, caps)).toBe("restarted");
    expect(await resumeJobs(db)).toHaveLength(1);
  });

  test("take the pull request out of GitHub's merge queue before anything else", async () => {
    const { db, caps, deliver, queue, setBusy } = await setup();
    queue.move(7, 1, "AWAITING_CHECKS");
    queue.calls.length = 0;
    setBusy(true);
    await deliver({ id: 501, state: "changes_requested" });
    expect(await handlePullReview(db, 501, caps)).toBe("wait");
    expect(queue.calls).toEqual(["entry", "dequeue"]);
    expect(queue.isQueued(7)).toBe(false);

    const step = await advanceMerge(
      db,
      { itemId: "eng-1", payload: {}, jobId: 1 },
      laneCapabilities(),
    );
    expect(step).toMatchObject({ kind: "wait", reason: "review" });

    setBusy(false);
    expect(await handlePullReview(db, 501, caps)).toBe("restarted");
    expect(queue.calls).toEqual(["entry", "dequeue", "entry"]);
  });

  test("wait while GitHub's merge queue still has the pull request", async () => {
    const { db, caps, deliver } = await setup();
    await deliver({ id: 501, state: "changes_requested" });
    const still = { ...caps, leaveMergeQueue: async () => "queued" as const };
    expect(await handlePullReview(db, 501, still)).toBe("wait");
    expect(await resumeJobs(db)).toHaveLength(0);
    expect((await getWorkItem(db, "eng-1"))?.state).toBe("merge_queue");
    expect(await handlePullReview(db, 501, caps)).toBe("restarted");
  });

  test("a pull request GitHub already merged drops the review", async () => {
    const { db, caps, deliver, queue } = await setup();
    queue.merge(7);
    await deliver({ id: 501, state: "changes_requested" });
    expect(await handlePullReview(db, 501, caps)).toBe("dropped");
    expect(await resumeJobs(db)).toHaveLength(0);
  });

  test("a spent fix budget asks the team instead of restarting", async () => {
    const { db, caps, deliver, setLimit } = await setup();
    setLimit(0);
    await deliver({ id: 501, state: "changes_requested", body: "Rename it." });
    expect(await handlePullReview(db, 501, caps)).toBe("asked");
    expect(await feedbackActivities(db)).toEqual([]);
    expect((await getWorkItem(db, "eng-1"))?.state).toBe("awaiting_input");
    expect(await resumeJobs(db)).toHaveLength(0);
    const question = await findOpenQuestion(db, "s-1");
    expect(question?.kind).toBe("ci-help");
    expect(question?.body).toContain("all 0 fix rounds are spent");
    expect(question?.body).toContain("Rename it.");
    expect((await db.run((q) => getPullReviewSteps(q, 501)))?.outcome).toBe("asked");
  });

  test("a review of an ended item is dropped", async () => {
    const { db, caps, deliver } = await setup();
    await deliver({ id: 501, state: "changes_requested" });
    await seed(db, (q) =>
      q.orm.update(q.t.workItem).set({ state: "cancelled" }).where(eq(q.t.workItem.id, "eng-1")),
    );
    expect(await handlePullReview(db, 501, caps)).toBe("dropped");
    expect(await resumeJobs(db)).toHaveLength(0);
  });
});

describe("other reviews", () => {
  test("an outsider's comment-only and changes-requested reviews leave the merge queue alone", async () => {
    const { db, caps, deliver, permissionReads } = await setup();
    const outbox = await listOutbox(db);
    const jobs = await listJobs(db);
    await deliver({ id: 1, state: "commented", author: "visitor", body: "A review note." });
    for (const association of ["OWNER", "MEMBER"])
      await deliver({ id: 2, state: "changes_requested", author: "visitor", association });
    await deliver({ id: 2, state: "changes_requested", permission: "read" });
    await deliver({ id: 2, state: "changes_requested", author: "member", permission: "unknown" });
    expect(permissionReads).toEqual(["rev", "member"]);
    expect(await pendingPullComments(db, "eng-1")).toEqual([]);
    expect(await db.run((q) => getPullReviewSteps(q, 2))).toBeNull();
    expect(await handlePullReview(db, 2, caps)).toBe("done");
    expect(await listJobs(db)).toEqual(jobs);
    expect(
      (await listOutbox(db)).filter((row) => !row.idempotencyKey.startsWith("untrusted-feedback:")),
    ).toEqual(outbox);
    expect((await getWorkItem(db, "eng-1"))?.state).toBe("merge_queue");
    expect(await fixRounds(db, "eng-1")).toBe(0);
  });

  test("a linked member who can push requests changes whatever GitHub's association says", async () => {
    const { db, deliver } = await setup();
    for (const [index, association] of ["CONTRIBUTOR", "NONE", "MEMBER"].entries())
      await deliver({ id: 900 + index, state: "changes_requested", association, body: "Fix." });
    expect((await reviewJobs(db)).map((job) => job.jobKey)).toEqual([
      "pull-review:900",
      "pull-review:901",
      "pull-review:902",
    ]);
  });

  test("a comment-only review is a comment, not a change request", async () => {
    const { db, deliver } = await setup();
    await deliver({ id: 777, state: "commented" });
    expect(await db.run((q) => getPullReviewSteps(q, 777))).toBeNull();
    expect(await reviewJobs(db)).toHaveLength(0);
    expect((await pendingPullComments(db, "eng-1")).map((comment) => comment.commentId)).toEqual([
      777,
    ]);
  });

  test("approvals, edits and other branches record nothing", async () => {
    const { db, deliver } = await setup();
    await deliver({ id: 1, state: "approved" });
    await deliver({ id: 2, state: "changes_requested", action: "edited" });
    await deliver({ id: 3, state: "changes_requested", branch: "someone/else" });
    expect(await reviewJobs(db)).toHaveLength(0);
  });

  test("a fork's pull request with the same branch name, or another pull request, is ignored", async () => {
    const { db, deliver } = await setup();
    await deliver({ id: 4, state: "changes_requested", headRepository: 99 });
    await deliver({ id: 5, state: "changes_requested", headRepository: null });
    await recordItemPullRequest(db, {
      itemId: "eng-1",
      pullNumber: 7,
      pullUrl: null,
      openedAt: 1,
    });
    await deliver({ id: 6, state: "changes_requested", pull: 8 });
    expect(await reviewJobs(db)).toHaveLength(0);
    await deliver({ id: 7, state: "changes_requested" });
    expect(await db.run((q) => getPullReviewSteps(q, 7))).toMatchObject({
      itemId: "eng-1",
      pullNumber: 7,
    });
  });
});

function laneCapabilities(): MergeCapabilities {
  const caps: Partial<MergeCapabilities> = {
    now: () => 10,
    stopped: async () => false,
    mergedOutsideLane: async () => null,
    feedbackWait: async () => ({ quietMs: 60_000, maxMs: 300_000 }),
    readPullCi: async () => ({ state: "unknown", message: "not read" }),
  };
  return caps as MergeCapabilities;
}
