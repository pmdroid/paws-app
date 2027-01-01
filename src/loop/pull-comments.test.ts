import { deliverGitHub } from "../../test/github-delivery";
import {
  createFakeCheckRuns,
  createFakeMergeQueue,
  createFakeReviewThreads,
  readHeadCheckRuns,
  leaveGitHubMergeQueue,
  readReviewThreads,
  type FakeCheckRun,
  type FakeReviewThread,
  type GitHubClient,
} from "../../test/github-fixture";
import { afterEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { StoredReviewFinding } from "../closeout";
import { resolveRepositoryMergeSettings } from "../repository-config";
import { JOB_KIND, type WorkItemState, cachedRepositoryPermission } from "../core";
import {
  beginImplementRun,
  bindWorkItemRepository,
  enterMergeQueue,
  fixRounds,
  getWorkItem,
  insertQueuedItem,
  listJobs,
  listOutbox,
  listReviewEscapes,
  markCloseoutAccepted,
  pendingPullComments,
  recordItemPullRequest,
  PULL_COMMENT_SETTLE_MS,
  syncSteps,
  type Db,
} from "../db";
import { advanceMerge, type MergeCapabilities } from "../merge";
import { findOpenQuestion } from "../questions";
import {
  COMMENT_FIX_INSTRUCTION,
  handlePullComments,
  type PullCommentFilter,
} from "./pull-comments";
import {
  CONTRADICTION_INSTRUCTION,
  handlePullReview,
  type PullReviewCapabilities,
} from "./pull-reviews";
import { readReviewChecks } from "./review-checks";
import { worktreeBranch } from "./sources";
import { pullCommentOutcome, seed } from "../../test/pglite-fixtures";
import { tempStore } from "../../test/pglite";
import {
  linkReviewers,
  startWithReviewers,
  permissionCalls,
  reviewer,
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
      { author: "pascal", body: "This sorts the wrong way round.", reviewId: 601 },
      { author: "rev", body: "Older note on the same line.", reviewId: 500 },
    ],
  },
  {
    path: "src/cache.ts",
    line: 40,
    comments: [
      { author: "cursor[bot]", body: "Bug: the cache key ignores the tenant.", reviewId: 701 },
    ],
  },
  { resolved: true, path: "src/old.ts", comments: [{ author: "rev", body: "Done already." }] },
];

const CLOSEOUT_FINDINGS: StoredReviewFinding[] = [
  {
    reviewId: "independent-review",
    severity: "P3",
    location: "src/rank.ts:30",
    path: "src/rank.ts",
    explanation: "The comparator name is unclear.",
    status: "open",
  },
  {
    reviewId: "independent-review",
    severity: "P1",
    location: "src/cache.ts:41",
    path: "src/cache.ts",
    explanation: "The cache key ignores the tenant, so tenants read each other's entries.",
    status: "fixed",
  },
];

const FILTER: PullCommentFilter = {
  appId: async () => "42",
  appLogin: () => "paws-test[bot]",
  ignoredComments: (repository) => ({
    bots: resolveRepositoryMergeSettings(undefined).ignoreCommentBots,
    markers:
      repository === "acme/one"
        ? ["<!-- add-pr-comment:todo-count -->", "<!-- deploy-security-proof -->"]
        : [],
    reviewApps: ["cursor", "acme-lint", "acme-review", "Linear-Code", "github-actions"],
  }),
  repositoryPermission: async () => "write",
};

function setState(db: Db, state: WorkItemState) {
  return seed(db, (q) =>
    q.orm.update(q.t.workItem).set({ state }).where(eq(q.t.workItem.id, "eng-1")),
  );
}

async function setup(threads = THREADS, start?: "dashboard" | "linear") {
  const { db, close } = await tempStore();
  closeStores.push(close);
  if (start) await startWithReviewers(db, "eng-1", ["member", "rev"], start);
  else {
    await insertQueuedItem(db, { id: "eng-1", now: 1, sessionKey: "s-1" });
    await linkReviewers(db, "eng-1", ["pascal", "rev", "status-service", "reviewer"]);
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
  await recordItemPullRequest(db, {
    itemId: "eng-1",
    pullNumber: 7,
    pullUrl: null,
    openedAt: 1,
  });
  const github = createFakeReviewThreads(threads);
  const queue = createFakeMergeQueue();
  const checkRuns = createFakeCheckRuns();
  const client: GitHubClient = {
    request: async (request) =>
      github.respond(request) ??
      checkRuns.respond(request) ??
      (await queue.respond(request)) ?? { status: 404, body: null },
  };
  let reviewApps: string[] = [];
  const reviewWaits: unknown[] = [];
  const tokenProvider = { mode: "app" as const, tokenFor: async () => "token" };
  let busy = false;
  let limit = 3;
  let clock = 1_000;
  let findings: StoredReviewFinding[] = [];
  const caps: PullReviewCapabilities = {
    now: () => clock,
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
    reviewChecks: (_item, _pull, since) =>
      readReviewChecks(db, {
        owner: "acme",
        repo: "one",
        head: "h",
        configured: reviewApps,
        maxMs: 900_000,
        since,
        checkRuns: (head) =>
          readHeadCheckRuns({ client, owner: "acme", repo: "one", head, tokenProvider }),
      }),
    noteReviewWait: (wait) => reviewWaits.push(wait),
  };
  let delivery = 0;
  const send = (event: string, payload: Record<string, unknown>, filter = FILTER) =>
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
      filter,
    );
  const pull = async (headRepository = 11) => ({
    number: 7,
    head: {
      ref: worktreeBranch((await getWorkItem(db, "eng-1"))!),
      sha: "h",
      repo: { id: headRepository },
    },
  });
  const inline = async (input: {
    id: number;
    review: number;
    author: string;
    body: string;
    path?: string;
    action?: string;
    headRepository?: number;
  }) => {
    await send("pull_request_review_comment", {
      action: input.action ?? "created",
      comment: {
        id: input.id,
        pull_request_review_id: input.review,
        body: input.body,
        path: input.path ?? "src/rank.ts",
        line: 12,
        author_association: input.author.endsWith("[bot]") ? "NONE" : "MEMBER",
        user: reviewer(input.author),
      },
      pull_request: await pull(input.headRepository),
    });
    await send("pull_request_review", {
      action: input.action === "edited" ? "edited" : "submitted",
      review: {
        id: input.review,
        state: "commented",
        body: null,
        author_association: input.author.endsWith("[bot]") ? "NONE" : "MEMBER",
        user: reviewer(input.author),
      },
      pull_request: await pull(input.headRepository),
    });
  };
  const conversation = (input: {
    id: number;
    author: string;
    body: string;
    action?: string;
    app?: number;
  }) =>
    send("issue_comment", {
      action: input.action ?? "created",
      issue: { number: 7, pull_request: { url: "https://api.github.com/repos/acme/one/pulls/7" } },
      comment: {
        id: input.id,
        body: input.body,
        author_association: input.author.endsWith("[bot]") ? "NONE" : "MEMBER",
        user: reviewer(input.author),
        ...(input.app === undefined ? {} : { performed_via_github_app: { id: input.app } }),
      },
    });
  return {
    db,
    caps,
    queue,
    send,
    pull,
    inline,
    conversation,
    setBusy: (value: boolean) => (busy = value),
    setLimit: (value: number) => (limit = value),
    setFindings: (value: StoredReviewFinding[]) => (findings = value),
    tick: (ms: number) => (clock += ms),
    checkRuns,
    setReviewApps: (value: string[]) => (reviewApps = value),
    reviewWaits,
  };
}

const commentJobs = async (db: Awaited<ReturnType<typeof setup>>["db"]) =>
  (await listJobs(db)).filter((job) => job.queue === JOB_KIND.pullComments);
const resumeJobs = async (db: Awaited<ReturnType<typeof setup>>["db"]) =>
  (await listJobs(db)).filter((job) => job.queue === JOB_KIND.resume);
const handoff = async (db: Awaited<ReturnType<typeof setup>>["db"]) =>
  ((await resumeJobs(db))[0]?.payload as { handoff: string; reason: string } | undefined) ?? null;
const feedbackThoughts = async (db: Awaited<ReturnType<typeof setup>>["db"]) =>
  (await listOutbox(db))
    .filter((row) => row.op === "activity" && row.idempotencyKey.startsWith("pull-feedback:"))
    .map((row) => (row.payload as { kind: string; body: string }).body);

describe("pull request comments restart the item", () => {
  for (const start of ["dashboard", "linear"] as const)
    test(`only a workspace member’s GitHub comment reaches the agent on work from ${start}`, async () => {
      const { db, caps, conversation } = await setup([], start);
      await conversation({ id: 1, author: "visitor", body: "Outsider message" });
      await conversation({ id: 2, author: "rev", body: "Keep the original order." });
      const still = { ...caps, leaveMergeQueue: async () => "queued" as const };
      expect(await handlePullComments(db, "eng-1", still)).toBe("wait");
      expect((await getWorkItem(db, "eng-1"))?.state).toBe("merge_queue");
      expect(await handlePullComments(db, "eng-1", caps)).toBe("restarted");
      const text = (await handoff(db))?.handoff;
      expect(text).toContain("Keep the original order.");
      expect(text).not.toContain("Outsider message");
    });

  test("an inline comment from a person restarts once with the comment and its thread", async () => {
    const { db, caps, inline } = await setup();
    await inline({
      id: 9001,
      review: 601,
      author: "pascal",
      body: "This sorts the wrong way round.",
    });
    await inline({
      id: 9001,
      review: 601,
      author: "pascal",
      body: "This sorts the wrong way round.",
    });
    expect(await pendingPullComments(db, "eng-1")).toHaveLength(2);
    expect(await commentJobs(db)).toHaveLength(1);
    expect((await commentJobs(db))[0]?.payload).toEqual({ pullCommentsFor: "eng-1" });

    expect(await handlePullComments(db, "eng-1", caps)).toBe("restarted");
    expect((await getWorkItem(db, "eng-1"))?.state).toBe("queued");
    expect(await fixRounds(db, "eng-1")).toBe(1);
    expect(await resumeJobs(db)).toHaveLength(1);
    const { handoff: text, reason } = (await handoff(db))!;
    expect(reason).toBe("review");
    expect(text).toContain("New comments on pull request #7.");
    expect(text).toContain("@pascal reviewed:");
    expect(text).toContain("`src/rank.ts:12`");
    expect(text).toContain("@pascal: This sorts the wrong way round.");
    expect(text).toContain("@rev: Older note on the same line.");
    expect(text).not.toContain("cache key");
    expect(text).not.toContain("Done already.");
    expect(text).toContain(`${COMMENT_FIX_INSTRUCTION}\n\nReply list.`);
    expect(await pullCommentOutcome(db, "inline", 9001)).toBe("restarted");
    expect(await pullCommentOutcome(db, "review", 601)).toBe("restarted");
    expect(await feedbackThoughts(db)).toEqual([
      "@pascal commented on pull request #7. The agent is working on the comments.",
    ]);

    await inline({
      id: 9001,
      review: 601,
      author: "pascal",
      body: "This sorts the wrong way round.",
    });
    expect(await pendingPullComments(db, "eng-1")).toHaveLength(0);
    expect(await handlePullComments(db, "eng-1", caps)).toBe("done");
    expect(await resumeJobs(db)).toHaveLength(1);
    expect(await feedbackThoughts(db)).toHaveLength(1);
  });

  test("a Bugbot inline finding restarts once with the finding", async () => {
    const { db, caps, inline } = await setup();
    await inline({
      id: 9101,
      review: 701,
      author: "cursor[bot]",
      body: "Bug: the cache key ignores the tenant.",
      path: "src/cache.ts",
    });
    expect(await handlePullComments(db, "eng-1", caps)).toBe("restarted");
    expect(await resumeJobs(db)).toHaveLength(1);
    expect((await handoff(db))?.handoff).toContain(
      "@cursor[bot]: Bug: the cache key ignores the tenant.",
    );
    expect((await handoff(db))?.handoff).toContain("`src/cache.ts:40`");
  });

  test("a Bugbot comment against a fixed Closeout finding quotes both and asks the team", async () => {
    const { db, caps, inline, setFindings } = await setup();
    setFindings(CLOSEOUT_FINDINGS);
    await inline({
      id: 9102,
      review: 702,
      author: "cursor[bot]",
      body: "Drop the tenant from the cache key; it splits the cache for no reason.",
      path: "src/cache.ts",
    });
    expect(await handlePullComments(db, "eng-1", caps)).toBe("restarted");
    expect(await findOpenQuestion(db, "eng-1")).toBeNull();
    const text = (await handoff(db))!.handoff;
    expect(text).toContain("Closeout's independent review reported these findings");
    expect(text).toContain(
      "- fixed, P1 at `src/cache.ts:41`: The cache key ignores the tenant, so tenants read each other's entries.",
    );
    expect(text).toContain("- open, P3 at `src/rank.ts:30`: The comparator name is unclear.");
    expect(text).toContain("These comments are on a file a Closeout finding names.");
    expect(text).toContain(
      '- @cursor[bot] at `src/cache.ts:12`: "Drop the tenant from the cache key; it splits the cache for no reason."',
    );
    expect(text).toContain(
      '  Closeout (fixed) at `src/cache.ts:41`: "The cache key ignores the tenant, so tenants read each other\'s entries."',
    );
    expect(text).not.toContain("Closeout (open)");
    expect(text).toContain(CONTRADICTION_INSTRUCTION);
    expect(CONTRADICTION_INSTRUCTION).toContain("do not change the code");
    expect(CONTRADICTION_INSTRUCTION).toContain("ask_team");
    expect(text).toContain(`${COMMENT_FIX_INSTRUCTION}\n\nReply list.`);
  });

  test("an unrelated Bugbot comment gets Closeout's findings as context only", async () => {
    const { db, caps, inline, setFindings } = await setup();
    setFindings(CLOSEOUT_FINDINGS);
    await inline({
      id: 9103,
      review: 703,
      author: "cursor[bot]",
      body: "Bug: the README example uses the old flag.",
      path: "README.md",
    });
    expect(await handlePullComments(db, "eng-1", caps)).toBe("restarted");
    expect(await findOpenQuestion(db, "eng-1")).toBeNull();
    const text = (await handoff(db))!.handoff;
    expect(text).toContain("Bug: the README example uses the old flag.");
    expect(text).toContain("- fixed, P1 at `src/cache.ts:41`");
    expect(text).not.toContain("These comments are on a file a Closeout finding names.");
    expect(text).toContain("Comments that do not touch a finding are handled as usual.");
    expect(text).toContain(`${COMMENT_FIX_INSTRUCTION}\n\nReply list.`);
  });

  test("without stored Closeout findings the handoff has no findings note", async () => {
    const { db, caps, conversation } = await setup();
    await conversation({ id: 3002, author: "pascal", body: "Please also fix the README." });
    expect(await handlePullComments(db, "eng-1", caps)).toBe("restarted");
    expect((await handoff(db))!.handoff).not.toContain("Closeout's independent review");
    expect((await handoff(db))!.handoff).not.toContain(CONTRADICTION_INSTRUCTION);
  });

  test("a conversation comment from a person restarts once with its text", async () => {
    const { db, caps, conversation } = await setup();
    expect(
      await conversation({ id: 3001, author: "pascal", body: "Please also fix the README." }),
    ).toBe(true);
    await conversation({ id: 3001, author: "pascal", body: "Please also fix the README." });
    expect(await pendingPullComments(db, "eng-1")).toHaveLength(1);
    expect(await handlePullComments(db, "eng-1", caps)).toBe("restarted");
    expect(await resumeJobs(db)).toHaveLength(1);
    expect((await handoff(db))?.handoff).toContain("@pascal in the conversation:");
    expect((await handoff(db))?.handoff).toContain("Please also fix the README.");
  });

  test("a person's quote-reply with an ignored marker restarts with their feedback", async () => {
    const { db, caps, conversation } = await setup();
    const body =
      "> <!-- deploy-security-proof -->\n> Result: **PASS**\n\nPlease confirm the scope.";
    await conversation({ id: 11, author: "pascal", body });
    expect(await handlePullComments(db, "eng-1", caps)).toBe("restarted");
    expect(await resumeJobs(db)).toHaveLength(1);
    expect((await handoff(db))?.handoff).toContain("Please confirm the scope.");
  });

  test("a comment fix on an accepted head is one candidate review escape, even redelivered", async () => {
    const { db, caps, conversation, inline } = await setup();
    await markCloseoutAccepted(db, "eng-1", "h");
    await conversation({ id: 3001, author: "pascal", body: "This drops the last page." });
    await conversation({ id: 3001, author: "pascal", body: "This drops the last page." });
    await inline({ id: 9001, review: 601, author: "cursor[bot]", body: "Bug: off by one." });
    expect(await handlePullComments(db, "eng-1", caps)).toBe("restarted");
    await conversation({ id: 3001, author: "pascal", body: "This drops the last page." });
    expect(await handlePullComments(db, "eng-1", caps)).toBe("done");
    expect(await listReviewEscapes(db)).toEqual([
      expect.objectContaining({
        itemId: "eng-1",
        trigger: "comment",
        acceptedHead: "h",
        pullNumber: 7,
        detail: {
          comments: [
            { id: 3001, author: "pascal", body: "This drops the last page." },
            { id: 9001, author: "cursor[bot]", body: "Bug: off by one." },
          ],
        },
        escape: null,
      }),
    ]);
  });

  test("an inline comment without a readable thread still carries its text", async () => {
    const { db, caps, inline } = await setup([]);
    await inline({
      id: 9201,
      review: 801,
      author: "pascal",
      body: "Rename this.",
      path: "src/a.ts",
    });
    expect(await handlePullComments(db, "eng-1", caps)).toBe("restarted");
    expect((await handoff(db))?.handoff).toContain("`src/a.ts:12`: Rename this.");
  });
});

describe("comments that do not restart", () => {
  test("strangers, unlinked owners and members, read-only members and unlisted bots record nothing", async () => {
    const { db, send, pull, conversation } = await setup();
    const jobs = await listJobs(db);
    const outbox = await listOutbox(db);
    const permission = permissionCalls();
    for (const [index, author_association] of ["OWNER", "MEMBER", "NONE"].entries())
      await send(
        "issue_comment",
        {
          action: "created",
          issue: { number: 7, pull_request: {} },
          comment: { id: index + 1, body: "Fix.", user: reviewer("visitor"), author_association },
        },
        { ...FILTER, ...permission },
      );
    expect(permission.calls).toEqual([]);
    const readOnly = permissionCalls("read");
    await send(
      "pull_request_review_comment",
      {
        action: "created",
        pull_request: await pull(),
        comment: { id: 10, body: "Fix.", user: reviewer("rev") },
      },
      { ...FILTER, ...readOnly },
    );
    expect(readOnly.calls).toEqual([{ repository: "acme/one", login: "rev" }]);
    await send(
      "issue_comment",
      {
        action: "created",
        issue: { number: 7, pull_request: {} },
        comment: { id: 11, body: "Fix.", user: reviewer("pascal") },
      },
      { ...FILTER, repositoryPermission: async () => "unknown" },
    );
    await conversation({ id: 12, author: "stranger[bot]", body: "Bug: off by one." });
    expect(await pendingPullComments(db, "eng-1")).toEqual([]);
    expect(await listJobs(db)).toEqual(jobs);
    expect(
      (await listOutbox(db)).filter((row) => !row.idempotencyKey.startsWith("untrusted-feedback:")),
    ).toEqual(outbox);
  });

  test("linked members who can push and listed review apps leave feedback, one permission read per login", async () => {
    const { db, send, conversation } = await setup();
    const reads: string[] = [];
    const cache = cachedRepositoryPermission();
    const filter: PullCommentFilter = {
      ...FILTER,
      repositoryPermission: (repository, login) =>
        cache(repository, login, async () => {
          reads.push(login);
          return "write";
        }),
    };
    for (const [index, login] of ["reviewer", "reviewer", "Reviewer-Renamed"].entries())
      await send(
        "issue_comment",
        {
          action: "created",
          issue: { number: 7, pull_request: {} },
          comment: {
            id: index + 1,
            body: "Please fix this.",
            user: { ...reviewer("reviewer"), login },
            author_association: ["CONTRIBUTOR", "NONE", "MEMBER"][index],
          },
        },
        filter,
      );
    await conversation({ id: 4, author: "cursor[bot]", body: "Bug: off by one." });
    expect((await pendingPullComments(db, "eng-1")).map(({ commentId }) => commentId)).toEqual([
      1, 2, 3, 4,
    ]);
    expect(reads).toEqual(["reviewer", "Reviewer-Renamed"]);
  });

  test("the Paws App's own comments, edits, deletions and ignored bots record nothing", async () => {
    const { db, conversation, inline } = await setup();
    await conversation({ id: 1, author: "someone[bot]", body: "Opened by Paws.", app: 42 });
    await conversation({ id: 2, author: "paws-test[bot]", body: "Paws again." });
    await conversation({ id: 3, author: "pascal", body: "Edited.", action: "edited" });
    await conversation({ id: 4, author: "pascal", body: "Gone.", action: "deleted" });
    await conversation({ id: 5, author: "cloudflare-workers-and-pages[bot]", body: "Deploying…" });
    await conversation({ id: 6, author: "Linear-Code[bot]", body: "PAS-1" });
    await inline({ id: 7, review: 70, author: "pascal", body: "Edited inline.", action: "edited" });
    expect(await pendingPullComments(db, "eng-1")).toHaveLength(0);
    expect(await commentJobs(db)).toHaveLength(0);
  });

  test("a status comment with an ignored marker records nothing; the same bot's failure restarts", async () => {
    const { db, caps, conversation } = await setup();
    expect(
      await conversation({
        id: 11,
        author: "github-actions[bot]",
        body: "<!-- deploy-security-proof -->\n## Deploy security proof\nResult: **PASS**",
      }),
    ).toBe(true);
    expect(await pullCommentOutcome(db, "conversation", 11)).toBeUndefined();
    expect(await commentJobs(db)).toHaveLength(0);
    expect(await handlePullComments(db, "eng-1", caps)).toBe("done");
    expect(await resumeJobs(db)).toHaveLength(0);

    await conversation({
      id: 12,
      author: "github-actions[bot]",
      body: "## Deploy security proof\nResult: **FAIL**: the staging token is readable.",
    });
    expect((await pendingPullComments(db, "eng-1")).map((comment) => comment.commentId)).toEqual([
      12,
    ]);
    expect(await handlePullComments(db, "eng-1", caps)).toBe("restarted");
    expect((await handoff(db))?.handoff).toContain("the staging token is readable");
  });

  test("a marked comment posted via another GitHub App queues no feedback", async () => {
    const { db, conversation } = await setup();
    await conversation({
      id: 11,
      author: "status-service",
      body: "<!-- deploy-security-proof -->\nResult: **PASS**",
      app: 55,
    });
    expect(await pullCommentOutcome(db, "conversation", 11)).toBeUndefined();
    expect(await commentJobs(db)).toHaveLength(0);
  });

  test("an inline comment from a review bot without a marker still restarts", async () => {
    const { db, caps, inline } = await setup();
    await inline({
      id: 13,
      review: 130,
      author: "cursor[bot]",
      body: "Bug: the retry never stops.",
    });
    expect(await handlePullComments(db, "eng-1", caps)).toBe("restarted");
    expect((await handoff(db))?.handoff).toContain("Bug: the retry never stops.");
  });

  test("an edited sticky comment does not restart the item, with or without a marker", async () => {
    const { db, caps, conversation } = await setup();
    await conversation({
      id: 14,
      author: "github-actions[bot]",
      body: "<!-- add-pr-comment:todo-count -->\nTODO count changed from 235 to 234 (-1)",
    });
    await conversation({
      id: 14,
      author: "github-actions[bot]",
      body: "<!-- add-pr-comment:todo-count -->\nTODO count changed from 234 to 233 (-1)",
      action: "edited",
    });
    await conversation({
      id: 15,
      author: "github-actions[bot]",
      body: "Bundle size changed by +2 KB",
      action: "edited",
    });
    expect(await pendingPullComments(db, "eng-1")).toHaveLength(0);
    expect(await commentJobs(db)).toHaveLength(0);
    expect(await handlePullComments(db, "eng-1", caps)).toBe("done");
    expect(await resumeJobs(db)).toHaveLength(0);
  });

  test("a fork's pull request, another pull request and an ended item record nothing", async () => {
    const { db, inline, send, conversation } = await setup();
    await inline({ id: 1, review: 10, author: "pascal", body: "Fork.", headRepository: 99 });
    await send("issue_comment", {
      action: "created",
      issue: { number: 8, pull_request: {} },
      comment: {
        id: 2,
        body: "Other pull request.",
        author_association: "MEMBER",
        user: reviewer("pascal"),
      },
    });
    await send("issue_comment", {
      action: "created",
      issue: { number: 7 },
      comment: {
        id: 3,
        body: "Plain issue.",
        author_association: "MEMBER",
        user: reviewer("pascal"),
      },
    });
    await setState(db, "merged");
    await conversation({ id: 4, author: "pascal", body: "Too late." });
    expect(await pendingPullComments(db, "eng-1")).toHaveLength(0);
  });

  test("a comment on an item that ended before its turn is dropped", async () => {
    const { db, caps, conversation } = await setup();
    await conversation({ id: 1, author: "pascal", body: "Fix this." });
    await setState(db, "cancelled");
    expect(await handlePullComments(db, "eng-1", caps)).toBe("dropped");
    expect(await resumeJobs(db)).toHaveLength(0);
  });

  test("the inline comments of a changes-requested review go with that review", async () => {
    const { db, caps, send, pull } = await setup();
    await send("pull_request_review_comment", {
      action: "created",
      comment: {
        id: 5001,
        pull_request_review_id: 601,
        body: "This sorts the wrong way round.",
        path: "src/rank.ts",
        line: 12,
        author_association: "MEMBER",
        user: reviewer("pascal"),
      },
      pull_request: await pull(),
    });
    await send("pull_request_review", {
      action: "submitted",
      review: {
        id: 601,
        state: "changes_requested",
        body: "Fix.",
        author_association: "MEMBER",
        user: reviewer("pascal"),
      },
      pull_request: await pull(),
    });
    expect(await handlePullComments(db, "eng-1", caps)).toBe("done");
    expect(await pullCommentOutcome(db, "inline", 5001)).toBe("covered");
    expect(await handlePullReview(db, 601, caps)).toBe("restarted");
    expect(await resumeJobs(db)).toHaveLength(1);
  });
});

describe("timing", () => {
  test("three comments within a minute make one restart", async () => {
    const { db, caps, conversation, inline, tick } = await setup();
    await conversation({ id: 1, author: "pascal", body: "First." });
    const [job] = await commentJobs(db);
    expect(job?.runAt).toBe(1_000 + PULL_COMMENT_SETTLE_MS);
    tick(25_000);
    await inline({ id: 2, review: 601, author: "pascal", body: "This sorts the wrong way round." });
    tick(30_000);
    await conversation({ id: 3, author: "rev", body: "Third." });
    expect(await commentJobs(db)).toHaveLength(1);
    expect((await commentJobs(db))[0]?.runAt).toBe(1_000 + 55_000 + PULL_COMMENT_SETTLE_MS);

    expect(await handlePullComments(db, "eng-1", caps)).toBe("restarted");
    expect(await resumeJobs(db)).toHaveLength(1);
    const text = (await handoff(db))!.handoff;
    expect(text).toContain("1. @pascal in the conversation:");
    expect(text).toContain("2. @pascal reviewed:");
    expect(text).toContain("3. @rev in the conversation:");
    expect(await fixRounds(db, "eng-1")).toBe(1);
  });

  test("a comment during a turn or evaluation waits, and holds the merge", async () => {
    const { db, caps, conversation, setBusy } = await setup();
    await setState(db, "verifying");
    await conversation({ id: 1, author: "pascal", body: "Also this." });
    expect(await handlePullComments(db, "eng-1", caps)).toBe("wait");
    await setState(db, "merge_queue");
    setBusy(true);
    expect(await handlePullComments(db, "eng-1", caps)).toBe("wait");
    const step = await advanceMerge(
      db,
      { itemId: "eng-1", payload: {}, jobId: 1 },
      laneCapabilities(),
    );
    expect(step).toMatchObject({ kind: "wait", reason: "review" });
    setBusy(false);
    expect(await handlePullComments(db, "eng-1", caps)).toBe("restarted");
  });

  test("with the fix rounds spent, the next comment asks and does not restart", async () => {
    const { db, caps, conversation, setLimit } = await setup();
    setLimit(0);
    await conversation({ id: 1, author: "pascal", body: "Rename it." });
    expect(await handlePullComments(db, "eng-1", caps)).toBe("asked");
    expect((await getWorkItem(db, "eng-1"))?.state).toBe("awaiting_input");
    expect(await resumeJobs(db)).toHaveLength(0);
    const question = await findOpenQuestion(db, "s-1");
    expect(question?.body).toContain("@pascal commented on pull request #7");
    expect(question?.body).toContain("all 0 fix rounds are spent");
    expect(question?.body).toContain("Rename it.");
    expect(await pullCommentOutcome(db, "conversation", 1)).toBe("asked");
  });
});

describe("review apps still checking the head", () => {
  const run = (name: string, app: string, status: FakeCheckRun["status"]): FakeCheckRun => ({
    name,
    app,
    status,
  });

  test("comments wait for every review app's check, then restart once with all of them", async () => {
    const f = await setup();
    f.setReviewApps(["acme-lint"]);
    f.checkRuns.runs.h = [
      run("Acme Review", "acme-review", "completed"),
      run("Acme Lint", "acme-lint", "in_progress"),
      run("ci", "github-actions", "in_progress"),
    ];
    await f.conversation({
      id: 1,
      author: "acme-review[bot]",
      body: "Bug: the key ignores the tenant.",
    });
    f.tick(PULL_COMMENT_SETTLE_MS);
    expect(await handlePullComments(f.db, "eng-1", f.caps)).toBe("wait");
    expect(await resumeJobs(f.db)).toHaveLength(0);
    expect(f.reviewWaits.at(-1)).toEqual({ head: "h", names: ["Acme Lint"] });

    for (const job of await listJobs(f.db))
      if (job.queue === JOB_KIND.pullComments)
        await seed(f.db, (q) =>
          q.orm
            .update(q.t.job)
            .set({ payload: { ...(job.payload as object), reviewChecks: f.reviewWaits.at(-1) } })
            .where(eq(q.t.job.id, job.id)),
        );
    expect(
      await advanceMerge(f.db, { itemId: "eng-1", payload: {}, jobId: 1 }, laneCapabilities()),
    ).toMatchObject({ kind: "wait", message: "Waiting for review checks on h: Acme Lint." });

    f.tick(120_000);
    f.checkRuns.runs.h = f.checkRuns.runs.h.map((check) => ({ ...check, status: "completed" }));
    await f.conversation({ id: 2, author: "acme-lint[bot]", body: "Nit: rename the helper." });
    f.tick(PULL_COMMENT_SETTLE_MS);
    expect(await handlePullComments(f.db, "eng-1", f.caps)).toBe("restarted");
    expect(await resumeJobs(f.db)).toHaveLength(1);
    const text = (await handoff(f.db))!.handoff;
    expect(text).toContain("@acme-review[bot] in the conversation");
    expect(text).toContain("@acme-lint[bot] in the conversation");
    expect(f.reviewWaits.at(-1)).toBeNull();
  });

  test("an app detected only from its earlier comments is waited for but not followed", async () => {
    const f = await setup();
    await f.conversation({ id: 1, author: "acme-lint[bot]", body: "Earlier note." });
    const unlisted = {
      ...FILTER,
      ignoredComments: () => ({ bots: [], markers: [], reviewApps: [] }),
    };
    await f.send(
      "issue_comment",
      {
        action: "created",
        issue: { number: 7, pull_request: {} },
        comment: { id: 2, body: "Nit.", user: reviewer("acme-lint[bot]") },
      },
      unlisted,
    );
    await f.conversation({ id: 3, author: "pascal", body: "Rename it." });
    f.checkRuns.runs.h = [run("Acme Lint", "acme-lint", "in_progress")];
    f.tick(PULL_COMMENT_SETTLE_MS);
    expect(await handlePullComments(f.db, "eng-1", f.caps)).toBe("wait");
    expect(f.reviewWaits.at(-1)).toEqual({ head: "h", names: ["Acme Lint"] });
    expect((await pendingPullComments(f.db, "eng-1")).map((c) => c.commentId)).toEqual([1, 3]);
  });

  test("a review check still running past the longest wait restarts with what arrived", async () => {
    const f = await setup();
    f.checkRuns.runs.h = [run("Acme Lint", "acme-lint", "in_progress")];
    f.setReviewApps(["acme-lint"]);
    await f.conversation({ id: 1, author: "pascal", body: "Rename it." });
    f.tick(PULL_COMMENT_SETTLE_MS);
    expect(await handlePullComments(f.db, "eng-1", f.caps)).toBe("wait");
    f.tick(900_000);
    expect(await handlePullComments(f.db, "eng-1", f.caps)).toBe("restarted");
    expect((await handoff(f.db))!.handoff).toContain("Rename it.");
  });

  test("a changes-requested review waits for another review app's check too", async () => {
    const f = await setup();
    f.setReviewApps(["acme-lint"]);
    f.checkRuns.runs.h = [run("Acme Lint", "acme-lint", "in_progress")];
    await f.send("pull_request_review", {
      action: "submitted",
      review: {
        id: 602,
        state: "changes_requested",
        body: "Fix the key.",
        author_association: "NONE",
        user: reviewer("acme-review[bot]"),
      },
      pull_request: await f.pull(),
    });
    expect(await handlePullReview(f.db, 602, f.caps)).toBe("wait");
    expect(await resumeJobs(f.db)).toHaveLength(0);
    expect(f.reviewWaits.at(-1)).toEqual({ head: "h", names: ["Acme Lint"] });

    f.checkRuns.runs.h = [run("Acme Lint", "acme-lint", "completed")];
    await f.conversation({ id: 3, author: "acme-lint[bot]", body: "Nit: rename the helper." });
    f.tick(PULL_COMMENT_SETTLE_MS);
    expect(await handlePullReview(f.db, 602, f.caps)).toBe("restarted");
    expect(await resumeJobs(f.db)).toHaveLength(1);
    const text = (await handoff(f.db))!.handoff;
    expect(text).toContain("Fix the key.");
    expect(text).toContain("Nit: rename the helper.");
  });

  test("a check read that fails keeps the wait until the longest wait", async () => {
    const f = await setup();
    f.setReviewApps(["acme-lint"]);
    f.checkRuns.runs.h = [run("Acme Lint", "acme-lint", "in_progress")];
    await f.conversation({ id: 1, author: "pascal", body: "Rename it." });
    f.tick(PULL_COMMENT_SETTLE_MS);
    expect(await handlePullComments(f.db, "eng-1", f.caps)).toBe("wait");
    f.checkRuns.failing = true;
    f.tick(60_000);
    expect(await handlePullComments(f.db, "eng-1", f.caps)).toBe("wait");
    expect(await resumeJobs(f.db)).toHaveLength(0);
    f.tick(900_000);
    expect(await handlePullComments(f.db, "eng-1", f.caps)).toBe("restarted");
  });

  test("the longest wait counts from the head's push, not from when its checks start", async () => {
    const f = await setup();
    f.setReviewApps(["acme-lint"]);
    f.checkRuns.pushedAt.h = f.caps.now();
    f.checkRuns.runs.h = [run("Acme Lint", "acme-lint", "queued")];
    f.tick(600_000);
    await f.conversation({ id: 1, author: "pascal", body: "Rename it." });
    f.tick(PULL_COMMENT_SETTLE_MS);
    expect(await handlePullComments(f.db, "eng-1", f.caps)).toBe("wait");
    f.checkRuns.runs.h = [run("Acme Lint", "acme-lint", "in_progress")];
    f.tick(300_000);
    expect(await handlePullComments(f.db, "eng-1", f.caps)).toBe("restarted");
  });

  test("with no review check pending, the quiet window alone decides", async () => {
    const f = await setup();
    f.setReviewApps(["acme-lint"]);
    f.checkRuns.runs.h = [
      run("Acme Lint", "acme-lint", "completed"),
      run("ci", "github-actions", "queued"),
    ];
    await f.conversation({ id: 1, author: "pascal", body: "Rename it." });
    expect(await handlePullComments(f.db, "eng-1", f.caps)).toBe("restarted");
    expect(f.checkRuns.reads).toBe(1);
    expect(await resumeJobs(f.db)).toHaveLength(1);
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
