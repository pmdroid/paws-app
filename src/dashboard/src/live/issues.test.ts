import { afterEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { matrixTable } from "../../../../test/workflow-matrix";
import { WORK_ITEM_STATES } from "../../../core";
import {
  applyWorkItemEvent,
  beginImplementRun,
  enterMergeQueue,
  insertQueuedItem,
  type Db,
} from "../../../db";
import { parseIssueDetailResponse, parseIssueListResponse } from "../contract";
import {
  createLiveStatusProvider,
  itemState,
  STATUS_RECENT_LIMIT,
  STATUS_RECENT_MS,
} from "./provider";
import { seed } from "../../../../test/pglite-fixtures";
import { tempStore } from "../../../../test/pglite";

const NOW = 1_700_000_000_000;

const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

async function database() {
  const { db, close } = await tempStore();
  open.push(close);
  return db;
}

async function finish(db: Db, id: string, at: number): Promise<void> {
  await insertQueuedItem(db, { id, title: id, now: at - 1_000 });
  await applyWorkItemEvent(db, id, "cancel", { now: at });
}

function provider(db: Db, sessionIds?: readonly string[]) {
  return createLiveStatusProvider(db, {
    now: () => new Date(NOW),
    env: {},
    ...(sessionIds === undefined ? {} : { sessionIds }),
  });
}

describe("issue resources", () => {
  test("every stored state has the dashboard label in the workflow matrix", () => {
    const labels = matrixTable("Stored");
    expect(labels).toHaveLength(WORK_ITEM_STATES.length);
    for (const state of WORK_ITEM_STATES) {
      const row = labels.find(([name]) => name === state);
      expect(row?.[1]).toBe(itemState(state));
    }
  });

  test("the list keeps every open issue and the 50 latest finished in a day; older issues open directly", async () => {
    const db = await database();
    await insertQueuedItem(db, { id: "ENG-OPEN", title: "Open", now: NOW - 7 * STATUS_RECENT_MS });
    await finish(db, "ENG-OLD", NOW - STATUS_RECENT_MS - 60_000);
    for (let index = 0; index < STATUS_RECENT_LIMIT + 5; index += 1)
      await finish(db, `ENG-${100 + index}`, NOW - 120_000 - index * 1_000);
    const live = provider(db);
    const parsed = parseIssueListResponse(JSON.parse(JSON.stringify(await live.issues())));
    if (!parsed.ok) throw new Error(parsed.error);
    const ids = parsed.response.issues.map((issue) => issue.id);
    expect(ids).toContain("ENG-OPEN");
    expect(ids.filter((id) => id !== "ENG-OPEN")).toHaveLength(STATUS_RECENT_LIMIT);
    expect(ids).toContain("ENG-100");
    expect(ids).not.toContain(`ENG-${100 + STATUS_RECENT_LIMIT + 4}`);
    expect(ids).not.toContain("ENG-OLD");
    expect((await live.issue("ENG-OLD"))?.issue).toMatchObject({ id: "ENG-OLD", state: "stopped" });
  });

  test("the address in a commit opens the issue by the item's id, and not for a reader without its session", async () => {
    const db = await database();
    const id = "01KDEXAMPLE0000000000000";
    await insertQueuedItem(db, { id, title: "Secret plan", sessionKey: "s1", now: NOW });
    await seed(db, (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ linearIdentifier: "PAS-367", linearIssueId: "lin" })
        .where(eq(q.t.workItem.id, id)),
    );
    expect((await provider(db, ["s1"]).issue(id))?.issue.id).toBe("PAS-367");
    expect((await provider(db, ["s1"]).issue("PAS-367"))?.issue.id).toBe("PAS-367");
    expect(await provider(db, ["other"]).issue(id)).toBeNull();
  });

  test("the address in a commit of an earlier delegation opens that item, not the newer one", async () => {
    const db = await database();
    for (const [id, title, now] of [
      ["01KDEXAMPLE000000000OLDER", "First try", NOW - 5_000],
      ["01KDEXAMPLE000000000NEWER", "Second try", NOW],
    ] as const) {
      await insertQueuedItem(db, { id, title, sessionKey: id, now });
      await seed(db, (q) =>
        q.orm
          .update(q.t.workItem)
          .set({ linearIdentifier: "PAS-367", linearIssueId: "lin" })
          .where(eq(q.t.workItem.id, id)),
      );
      if (title === "First try") await applyWorkItemEvent(db, id, "cancel", { now });
    }
    const shown = async (id: string) => (await provider(db).issue(id))?.issue;
    expect(await shown("01KDEXAMPLE000000000OLDER")).toMatchObject({
      id: "PAS-367",
      workItemId: "01KDEXAMPLE000000000OLDER",
      title: "First try",
    });
    expect(await shown("PAS-367")).toMatchObject({ title: "Second try" });
  });

  test("the list carries the snapshot's issue rows and nothing else", async () => {
    const db = await database();
    await insertQueuedItem(db, {
      id: "ENG-1",
      title: "Running",
      sessionKey: "s1",
      now: NOW - 9_000,
    });
    await beginImplementRun(db, "ENG-1", NOW - 8_000);
    await insertQueuedItem(db, {
      id: "ENG-2",
      title: "Merging",
      sessionKey: "s1",
      now: NOW - 7_000,
    });
    await beginImplementRun(db, "ENG-2", NOW - 6_000);
    await enterMergeQueue(db, "ENG-2", {
      phase: "merge_queue",
      baseSha: "b".repeat(40),
      wipCommit: "c".repeat(40),
    });
    await finish(db, "ENG-3", NOW - 5_000);
    const live = provider(db);
    const list = await live.issues();
    expect(Object.keys(list).sort()).toEqual(["generatedAt", "issues", "project", "source"]);
    expect(list.issues.find((issue) => issue.id === "ENG-1")?.doing).toBeDefined();
  });

  test("the detail names the current session and keeps the earlier one with when it ended", async () => {
    const db = await database();
    const identify = (id: string) =>
      seed(db, (q) =>
        q.orm
          .update(q.t.workItem)
          .set({ linearIdentifier: "PAS-367", linearIssueId: "lin" })
          .where(eq(q.t.workItem.id, id)),
      );
    await insertQueuedItem(db, { id: "OLD", title: "Keep runs", sessionKey: "earlier", now: 0 });
    await identify("OLD");
    await beginImplementRun(db, "OLD", NOW - 7_200_000);
    await seed(
      db,
      (q) =>
        q.orm.update(q.t.workItem).set({ state: "cancelled" }).where(eq(q.t.workItem.id, "OLD")),
      (q) =>
        q.orm
          .update(q.t.run)
          .set({ status: "ended", updatedAt: NOW - 3_600_000 })
          .where(eq(q.t.run.itemId, "OLD")),
    );
    await insertQueuedItem(db, {
      id: "NEW",
      title: "Keep runs",
      sessionKey: "current",
      now: NOW - 1,
    });
    await identify("NEW");
    const live = provider(db);
    const parsed = parseIssueDetailResponse(
      JSON.parse(JSON.stringify(await live.issue("PAS-367"))),
    );
    if (!parsed.ok) throw new Error(parsed.error);
    const detail = parsed.response;
    expect(detail.issue.session?.id).toBe("current");
    expect(detail.issue.endedAt).toBeUndefined();
    expect(detail.earlierSessions.map((session) => [session.session?.id, session.endedAt])).toEqual(
      [["earlier", new Date(NOW - 3_600_000).toISOString()]],
    );
    expect(detail.blocks).toEqual([]);
  });

  test("the detail carries the 20 newest untrusted feedback rows and omits the field without any", async () => {
    const db = await database();
    await insertQueuedItem(db, { id: "ENG-9", title: "Feedback", now: NOW - 100_000 });
    const live = provider(db);
    expect(await live.issue("ENG-9")).not.toHaveProperty("untrustedFeedback");
    const row = (index: number) => ({
      id: `F${String(index).padStart(3, "0")}`,
      itemId: "ENG-9",
      repository: "acme/one",
      pullNumber: 7,
      kind: "review",
      githubId: index,
      authorLogin: "outsider",
      linked: index % 2 === 0,
      permission: index % 2 === 0 ? "read" : null,
      url: `https://github.com/acme/one/pull/7#review-${index}`,
      body: "x".repeat(1_500),
      createdAt: NOW - 50_000 + index * 1_000,
    });
    await seed(db, (q) =>
      q.orm.insert(q.t.untrustedPullFeedback).values(Array.from({ length: 22 }, (_, i) => row(i))),
    );
    const parsed = parseIssueDetailResponse(JSON.parse(JSON.stringify(await live.issue("ENG-9"))));
    if (!parsed.ok) throw new Error(parsed.error);
    const feedback = parsed.response.untrustedFeedback!;
    expect(feedback).toHaveLength(20);
    expect(feedback[0]).toEqual({
      kind: "review",
      authorLogin: "outsider",
      linked: false,
      permission: null,
      url: "https://github.com/acme/one/pull/7#review-21",
      body: "x".repeat(1_000),
      createdAt: new Date(NOW - 50_000 + 21_000).toISOString(),
    });
    expect(feedback.at(-1)?.url).toEndWith("#review-2");
  });
});
