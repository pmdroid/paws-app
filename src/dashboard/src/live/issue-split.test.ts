import { afterEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { renderSubIssue } from "../../../core";
import {
  decideIssueSplitSteps,
  insertIssueSplitSteps,
  insertQueuedItem,
  recordSplitFiledSteps,
  type Db,
} from "../../../db";
import { parseIssueDetailResponse, type IssueDetailResponse } from "../contract";
import { openedView } from "../../test/fixtures";
import { render } from "../client/render";
import { parseRoute } from "../client/route";
import { createLiveStatusProvider } from "./provider";
import { tempStore } from "../../../../test/pglite";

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

async function detail(db: Db, id: string): Promise<IssueDetailResponse> {
  const provider = createLiveStatusProvider(db, { now: () => new Date(NOW + 10), env: {} });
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
      },
    ]);
    const html = page(issue);
    expect(html).toContain("Only 1 of 2 sub-issues were filed.");
    expect(html).toContain('data-split-child="0"');
    expect(html).not.toContain("issue-split-decision");
  });

  test("an item without a split has no split", async () => {
    const { db, close } = await tempStore();
    open.push(close);
    await insertQueuedItem(db, { id: "ENG-3", title: "Plain", sessionKey: "s3", now: NOW });
    expect((await detail(db, "ENG-3")).split).toBeUndefined();
  });
});
