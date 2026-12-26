import { afterEach, expect, test } from "bun:test";
import { parsePullRequest } from "../src/acp";
import { JOB_KIND } from "../src/core";
import {
  beginImplementRun,
  completeMergedItem,
  enqueueJob,
  ensureLinearSession,
  enterMergeQueue,
  getWorkItem,
  itemFiledIssuesSteps,
  recordLinearInstallation,
  getPullRequestDraft,
  insertQueuedItem,
  listOutbox,
  recordConfirmedRemoteMerge,
  savePullRequestDraft,
  type Db,
  type PullRequestDraft,
} from "../src/db";
import { createFakeTracker } from "../src/linear";
import { deliverLinearOutbox, keepLeftForLaterSteps } from "../src/loop";
import { followUpMember } from "./follow-up-member";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";

const closes: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closes.splice(0)) await close();
});

const PULL_URL = "https://github.com/acme/app/pull/7";

async function itemWithDraft(draft: PullRequestDraft) {
  const { db, close } = await tempStore();
  closes.push(close);
  const { item } = await beginImplementRun(
    db,
    (await insertQueuedItem(db, { id: "ACME-1" })).id,
    1,
  );
  await enqueueJob(db, { queue: JOB_KIND.resume, payload: { itemId: item.id }, now: 1 });
  await enterMergeQueue(db, item.id, { phase: "merge_queue" });
  await savePullRequestDraft(db, item.id, draft, 2);
  const tracker = createFakeTracker([
    {
      linearIssueId: item.linearIssueId!,
      identifier: "ACME-1",
      title: "Move acme queries to Steps",
      description: "",
      subIssues: [],
    },
  ]);
  return { db, item, tracker };
}

async function merge(db: Db, itemId: string) {
  await recordConfirmedRemoteMerge(db, {
    itemId,
    repositoryOwner: "acme",
    repositoryName: "app",
    pullNumber: 7,
    pullUrl: PULL_URL,
    mergeSha: "abc",
    confirmedAt: 3,
  });
  expect(
    (
      await completeMergedItem(db, {
        itemId,
        now: 4,
        keepLeftForLater: keepLeftForLaterSteps(() => 4),
      })
    )?.state,
  ).toBe("merged");
}

async function deliverAll(db: Db, tracker: ReturnType<typeof createFakeTracker>) {
  for (const row of (await listOutbox(db)).filter((message) => message.target === "linear"))
    await deliverLinearOutbox(row, tracker, async () => {}, undefined, db);
}

test("two legacy stored parts stay in Paws after the merge, not before", async () => {
  const { db, item, tracker } = await itemWithDraft({
    title: "Move acme pull queries to Steps, part 1",
    body: "Moved `pull-drafts.ts`.",
    remaining: [
      { title: "Move pull-ci.ts to Steps", scope: "`src/db/pull-ci.ts`: every query." },
      { title: "Move pull-reviews.ts to Steps", scope: "`src/db/pull-reviews.ts`: the reads." },
    ],
  });
  expect((await getPullRequestDraft(db, item.id))?.remaining).toHaveLength(2);

  await deliverAll(db, tracker);
  expect((await listOutbox(db)).filter((row) => row.op === "linear.remaining_issues")).toEqual([]);
  expect(tracker).not.toHaveProperty("createSubIssues");

  await ensureLinearSession(db, { sessionId: item.sessionKey!, creatorId: "delegator" });
  await recordLinearInstallation(db, {
    organizationId: "org",
    oauthClientId: "client",
    appUserId: "app",
    sessionId: item.sessionKey!,
    teamId: "team",
    observedAtMs: 1,
  });
  await seed(db, (q) =>
    q.orm
      .insert(q.t.workspace)
      .values({ id: "workspace", linearOrganizationId: "org", name: "Acme", createdAt: 1 }),
  );
  await followUpMember(db, "delegator");
  await merge(db, item.id);
  await deliverAll(db, tracker);
  await deliverAll(db, tracker);

  expect(tracker).not.toHaveProperty("createSubIssues");
  expect(tracker.issueSessions).toEqual([]);
  const links = await db.run((q) => itemFiledIssuesSteps(q, item.id));
  expect(links.map((l) => l.title)).toEqual([
    "Move pull-ci.ts to Steps",
    "Move pull-reviews.ts to Steps",
  ]);
  for (const link of links) {
    const child = await getWorkItem(db, link.sourceRef);
    expect(child?.state).toBe("proposed");
    expect(child?.brief?.issue.description).toContain(PULL_URL);
    expect(child?.brief?.issue.description).toContain("Continues ACME-1");
    expect(tracker.progress.some((p) => p.body.includes("/dashboard/issues/" + child!.key))).toBe(
      true,
    );
  }
  const first = await getWorkItem(db, links[0]!.sourceRef);
  expect(first?.brief?.issue.description).toStartWith("`src/db/pull-ci.ts`: every query.");
});

test("a report without remaining files nothing after the merge", async () => {
  const { db, item, tracker } = await itemWithDraft({ title: "Fix acme", body: "Fixed it." });
  expect(await getPullRequestDraft(db, item.id)).toEqual({
    title: "Fix acme",
    body: "Fixed it.",
  });
  await merge(db, item.id);
  await deliverAll(db, tracker);
  expect((await listOutbox(db)).filter((row) => row.op === "linear.remaining_issues")).toEqual([]);
  expect(tracker).not.toHaveProperty("createSubIssues");
});

const part = (n: number) => ({
  title: `Move query ${n} to Steps`,
  problem: "The query bypasses Steps.",
  evidence: `src/acme-${n}.ts contains the query.`,
  change: ["decided: Move the query to Steps."],
  hardCases: "Keep callers that use a transaction working.",
  acceptance: ["The query works inside a transaction."],
  leaveAlone: "Other queries.",
  sizeBudget: 100,
});

test("a fourth part is refused and tells the agent to ask a person", () => {
  expect(() =>
    parsePullRequest({ title: "Acme", body: "Body", remaining: [1, 2, 3, 4].map(part) }),
  ).toThrow(
    "remaining lists at most 3 parts, and this lists 4. Ship this pull request with 3 parts or fewer and call ask_team about the rest.",
  );
  expect(
    parsePullRequest({ title: "Acme", body: "Body", remaining: [1, 2, 3].map(part) }).remaining,
  ).toHaveLength(3);
});

test("remaining titles must satisfy the sub-issue title rule and the 120-character limit", () => {
  const parseTitle = (title: string) =>
    parsePullRequest({ title: "Acme", body: "Body", remaining: [{ ...part(1), title }] });
  expect(() => parseTitle("Task for later")).toThrow("Sub-issue 1: title");
  const title = `Move ${"x".repeat(115)}`;
  expect(parseTitle(title).remaining?.[0]?.title).toBe(title);
  expect(() => parseTitle(`${title}x`)).toThrow("remaining part 1 needs a one-line title");
});
