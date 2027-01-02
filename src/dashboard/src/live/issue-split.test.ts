import { afterEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { renderSubIssue } from "../../../core";
import {
  closeMergedSplitSteps,
  decideIssueSplitSteps,
  insertIssueSplitSteps,
  insertQueuedItem,
  recordSplitFiledSteps,
  type Db,
} from "../../../db";
import { parseIssueDetailResponse, type IssueDetailResponse } from "../contract";
import { openedView } from "../../test/fixtures";
import { splitRail } from "../client/issue-split-progress";
import { render } from "../client/render";
import { parseRoute } from "../client/route";
import { createLiveStatusProvider } from "./provider";
import { tempStore } from "../../../../test/pglite";
import { seed } from "../../../../test/pglite-fixtures";

const NOW = 1_700_000_000_000;

const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

const sections = (title: string) => ({
  title,
  problem: `${title} is too big.`,
  evidence: "900 changed lines.",
  change: ["decided: Move the reader into its own file."],
  hardCases: "n/a, because nothing else reads it.",
  acceptance: [`${title} has a test.`],
  leaveAlone: "The writer.",
  sizeBudget: 400,
});

const draft = (title: string, blockedBy: number[] = []) => {
  const parts = sections(title);
  return {
    title,
    description: renderSubIssue(parts),
    acceptanceCriteria: parts.acceptance,
    blockedBy,
  };
};

async function proposed(): Promise<Db> {
  const { db, close } = await tempStore();
  open.push(close);
  await insertQueuedItem(db, {
    id: "ENG-1",
    title: "Rework the cache",
    sessionKey: "s1",
    now: NOW,
  });
  await insertQueuedItem(db, {
    id: "ENG-2",
    title: "Split the reader",
    sessionKey: "s2",
    now: NOW,
  });
  await db.run(function* (q) {
    yield* q.exec(
      q.orm
        .update(q.t.workItem)
        .set({ state: "awaiting_input" })
        .where(eq(q.t.workItem.id, "ENG-1")),
    );
    yield* q.exec(
      q.orm.insert(q.t.question).values({
        id: "q-split",
        itemId: "ENG-1",
        sessionId: "s1",
        kind: "split",
        body: "The agent proposes splitting ENG-1",
        options: ["Split into 2 sub-issues", "Keep as one issue"],
        status: "open",
        reason: "split",
        createdAt: NOW + 1,
      }),
    );
    yield* insertIssueSplitSteps(q, {
      id: "split-1",
      itemId: "ENG-1",
      workspaceId: null,
      parentIssueId: "lin-item-ENG-1",
      parentIdentifier: "ENG-1",
      repository: "acme/app",
      drafts: [draft("Move the reader"), draft("Move the writer", [0])],
      questionId: "q-split",
      status: "asked",
      createdAt: NOW + 1,
    });
  });
  return db;
}

async function detail(
  db: Db,
  id: string,
  sessionIds?: readonly string[],
): Promise<IssueDetailResponse> {
  const provider = createLiveStatusProvider(db, {
    now: () => new Date(NOW + 10),
    env: {},
    ...(sessionIds === undefined ? {} : { sessionIds }),
  });
  const parsed = parseIssueDetailResponse(JSON.parse(JSON.stringify(await provider.issue(id))));
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.response;
}

function page(issue: IssueDetailResponse): string {
  return render({
    route: parseRoute(`/issues/${issue.issue.id}`),
    phase: "ready",
    issue,
    error: null,
    engineUrl: null,
    closeout: openedView(),
  }).content.replace(/\s+/g, " ");
}

describe("the split proposal on the parent issue", () => {
  test("a pending proposal reads every stored section and its question is answerable in Paws", async () => {
    const db = await proposed();
    const issue = await detail(db, "ENG-1");
    const { split } = issue;
    expect(issue.questions.find((entry) => entry.id === "q-split")?.answerable).toBe(true);
    expect(split).toMatchObject({
      id: "split-1",
      status: "asked",
      questionId: "q-split",
      stale: false,
      revision: 1,
      filedAt: null,
      children: [],
    });
    expect(split!.drafts[1]).toEqual({
      title: "Move the writer",
      problem: "Move the writer is too big.",
      evidence: "900 changed lines.",
      change: ["decided: Move the reader into its own file."],
      hardCases: "n/a, because nothing else reads it.",
      leaveAlone: "The writer.",
      sizeBudget: 400,
      acceptance: ["Move the writer has a test."],
      waitsFor: [0],
    });
  });

  test("an answered question leaves the proposal stale", async () => {
    const db = await proposed();
    await db.run((q) =>
      q.exec(
        q.orm
          .update(q.t.question)
          .set({ status: "answered", answer: "Keep as one issue", answeredAt: NOW + 2 })
          .where(eq(q.t.question.id, "q-split")),
      ),
    );
    const issue = await detail(db, "ENG-1");
    expect(issue.split).toMatchObject({ status: "asked", stale: true });
    expect(page(issue)).toContain("no longer waits for this decision");
  });

  test("filed children link to their own items", async () => {
    const db = await proposed();
    await db.run(function* (q) {
      yield* decideIssueSplitSteps(q, "split-1", "approved", "ann");
      yield* recordSplitFiledSteps(
        q,
        "split-1",
        [{ id: "lin-item-ENG-2", identifier: "ENG-2", url: "https://linear.app/acme/issue/ENG-2" }],
        NOW + 3,
      );
    });
    const issue = await detail(db, "ENG-1");
    expect(issue.split).toMatchObject({ status: "approved", stale: false });
    expect(issue.split!.children).toEqual([
      {
        position: 0,
        identifier: "ENG-2",
        url: "https://linear.app/acme/issue/ENG-2",
        merged: false,
        path: "/dashboard/issues/ENG-2",
        state: "queued",
        status: expect.objectContaining({ means: "waiting" }),
        questions: [],
      },
    ]);
    const html = page(issue);
    expect(splitRail(issue)).toContain("Only 1 of 2 sub-issues were filed.");
    expect(html).toContain('data-split-child="0"');
    expect(html).not.toContain("issue-split-decision");
  });

  test("a split issue waits for its sub-issues until all are merged", async () => {
    const db = await proposed();
    const drafts = (await detail(db, "ENG-1")).split!.drafts;
    const parts = drafts.map((_, index) => ({
      ...{ id: `lin-item-ENG-${index + 2}`, identifier: `ENG-${index + 2}`, url: null },
    }));
    await db.run(function* (q) {
      yield* decideIssueSplitSteps(q, "split-1", "approved", "ann");
      yield* recordSplitFiledSteps(q, "split-1", parts, NOW + 3);
      yield* q.exec(
        q.orm.update(q.t.workItem).set({ state: "completed" }).where(eq(q.t.workItem.id, "ENG-1")),
      );
    });
    const status = async () => (await detail(db, "ENG-1")).issue.status;
    expect(await status()).toMatchObject({
      ...{ means: "waiting", code: "sub_issues", line: "Waiting for its sub-issues" },
      outcome: null,
    });
    await db.run((q) =>
      q.exec(
        q.orm
          .update(q.t.workflowRun)
          .set({ state: "done", endedAt: NOW + 4 })
          .where(eq(q.t.workflowRun.itemId, "ENG-1")),
      ),
    );
    for (const { id } of parts) await db.transaction((q) => closeMergedSplitSteps(q, id, NOW + 4));
    expect(await status()).toMatchObject({ means: "done", outcome: "completed" });
  });

  test("a child's open question reaches the parent only when the viewer can see the child", async () => {
    const db = await proposed();
    await db.run(function* (q) {
      yield* decideIssueSplitSteps(q, "split-1", "approved", "ann");
      yield* recordSplitFiledSteps(
        q,
        "split-1",
        [{ id: "lin-item-ENG-2", identifier: "ENG-2", url: null }],
        NOW + 3,
      );
      yield* q.exec(
        q.orm
          .update(q.t.workItem)
          .set({ state: "awaiting_input" })
          .where(eq(q.t.workItem.id, "ENG-2")),
      );
      yield* q.exec(
        q.orm.insert(q.t.question).values({
          id: "q-child",
          itemId: "ENG-2",
          sessionId: "s2",
          kind: "clarification",
          body: "Which reader stays?",
          options: ["The old one", "The new one"],
          status: "open",
          reason: "clarification",
          createdAt: NOW + 4,
        }),
      );
    });
    const issue = await detail(db, "ENG-1");
    const [filedChild] = issue.split!.children;
    expect(filedChild).toMatchObject({ identifier: "ENG-2", state: "awaiting_input" });
    expect(filedChild!.questions!.map((entry) => [entry.id, entry.itemId])).toEqual([
      ["q-child", "ENG-2"],
    ]);
    expect(issue.questions.map((entry) => entry.id)).not.toContain("q-child");
    const html = page(issue);
    expect(html).toContain('data-split-question="q-child" data-split-question-child="ENG-2"');
    expect(html).toContain('data-question-answer="q-child"');

    // Invariant: A viewer of the parent's session alone cannot see the child, so nothing of it shows.
    const hidden = await detail(db, "ENG-1", ["s1"]);
    expect(hidden.split!.children).toEqual([
      { position: 0, identifier: "ENG-2", url: null, merged: false },
    ]);
    expect(page(hidden)).not.toContain("q-child");
  });

  test("a filed sub-issue names its parent and reads its own draft", async () => {
    const db = await proposed();
    await db.run(function* (q) {
      yield* decideIssueSplitSteps(q, "split-1", "approved", "ann");
      yield* recordSplitFiledSteps(
        q,
        "split-1",
        [{ id: "lin-item-ENG-2", identifier: "ENG-2", url: null }],
        NOW + 3,
      );
    });
    const issue = await detail(db, "ENG-2");
    expect(issue.splitParent).toMatchObject({
      identifier: "ENG-1",
      path: "/dashboard/issues/ENG-1",
      position: 0,
      split: { id: "split-1", status: "approved" },
    });
    expect(issue.splitParent!.split!.drafts[0]!.problem).toBe("Move the reader is too big.");

    // Invariant: A viewer of the child's session alone cannot open the parent: only its identifier.
    const hidden = await detail(db, "ENG-2", ["s2"]);
    expect(hidden.splitParent).toEqual({ identifier: "ENG-1", position: 0 });
    expect((await detail(db, "ENG-1")).splitParent).toBeUndefined();
  });

  test("Paws and imported Linear parts link to their own split without exposing a private parent", async () => {
    const db = await proposed();
    await insertQueuedItem(db, { id: "W-1", sessionKey: "s3", now: NOW + 2 });
    await seed(
      db,
      (q) =>
        q.orm.insert(q.t.workspace).values(
          ["ws", "other"].map((id) => ({
            id,
            linearOrganizationId: id,
            name: id,
            createdAt: NOW,
          })),
        ),
      (q) =>
        q.orm.insert(q.t.workspaceUser).values({
          id: "ada",
          linearUserId: "linear-ada",
          name: "Ada",
          email: "ada@example.test",
        }),
      (q) =>
        q.orm
          .update(q.t.issueSplit)
          .set({ workspaceId: "ws" })
          .where(eq(q.t.issueSplit.id, "split-1")),
      (q) =>
        q.orm
          .update(q.t.workItem)
          .set({
            sessionKey: null,
            linearIssueId: null,
            linearIdentifier: null,
            pawsKey: "W-1",
          })
          .where(eq(q.t.workItem.id, "W-1")),
      (q) =>
        q.orm
          .update(q.t.workItem)
          .set({
            sessionKey: null,
            linearIssueId: null,
            linearIdentifier: null,
            issueProvider: "linear",
            issueInstance: "linear",
            issueExternalId: "lin-item-ENG-2",
            issueKey: "ENG-2",
          })
          .where(eq(q.t.workItem.id, "ENG-2")),
      (q) =>
        q.orm.insert(q.t.workStart).values(
          ["ENG-2", "W-1"].map((itemId) => ({
            itemId,
            workspaceId: "ws",
            idempotencyKey: itemId,
            mode: "code",
            proposedBy: "ada",
            proposedAt: NOW,
          })),
        ),
    );
    await db.run(function* (q) {
      yield* decideIssueSplitSteps(q, "split-1", "approved", "ann");
      yield* recordSplitFiledSteps(
        q,
        "split-1",
        [
          { id: "lin-item-ENG-2", identifier: "ENG-2", url: null },
          { id: "W-1", identifier: "W-1", url: "/dashboard/issues/W-1" },
        ],
        NOW + 3,
      );
    });
    expect((await detail(db, "ENG-1")).split?.children[0]?.path).toBe("/dashboard/issues/ENG-2");
    for (const [position, id] of ["ENG-2", "W-1"].entries()) {
      expect((await detail(db, id)).splitParent).toMatchObject({
        identifier: "ENG-1",
        path: "/dashboard/issues/ENG-1",
        position,
        split: { id: "split-1" },
      });
      expect((await detail(db, id, ["item:" + id])).splitParent).toEqual({
        identifier: "ENG-1",
        position,
      });
    }
    await db.run((q) =>
      q.exec(
        q.orm
          .update(q.t.workStart)
          .set({ workspaceId: "other" })
          .where(eq(q.t.workStart.itemId, "ENG-2")),
      ),
    );
    expect((await detail(db, "ENG-2")).splitParent).toBeUndefined();
    expect((await detail(db, "ENG-1")).split?.children[0]?.path).toBeUndefined();
  });

  test("an item without a split has no split", async () => {
    const { db, close } = await tempStore();
    open.push(close);
    await insertQueuedItem(db, { id: "ENG-3", title: "Plain", sessionKey: "s3", now: NOW });
    expect((await detail(db, "ENG-3")).split).toBeUndefined();
  });
});
