import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { insertQueuedItem, syncWorkspaceMember, type Db } from "../src/db";
import {
  NEEDS_INPUT_PATH,
  answerQuestionSteps,
  askSteps,
  handleNeedsInput,
  openLinkAskSteps,
  type NeedsInputList,
} from "../src/questions";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import type { WorkItemState } from "../src/core";

const NOW = 1_700_000_000_000;

async function workspace(db: Db) {
  await seed(
    db,
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "ws", linearOrganizationId: "org", name: "Kyku", createdAt: NOW }),
    (q) =>
      q.orm
        .insert(q.t.workspaceUser)
        .values({ id: "user-1", linearUserId: "linear-1", name: "Sam", email: "sam@example.com" }),
    (q) =>
      q.orm
        .insert(q.t.workspaceUser)
        .values({ id: "user-2", linearUserId: "linear-2", name: "Pat", email: "pat@example.com" }),
  );
  for (const userId of ["user-1", "user-2"]) await member(db, userId, true);
}

const member = (db: Db, userId: string, active: boolean) =>
  syncWorkspaceMember(db, {
    workspaceId: "ws",
    userId,
    role: "member",
    active,
    teamIds: [],
    now: NOW,
  });

async function item(db: Db, id: string, owner: string, sessionKey: string | null) {
  await insertQueuedItem(db, { id, title: `Work ${id}`, sessionKey: sessionKey ?? `ses-${id}` });
  await seed(db, (q) =>
    q.orm
      .update(q.t.workItem)
      .set({
        ownerUserId: owner,
        ...(sessionKey === null
          ? { linearIssueId: null, linearIdentifier: null, sessionKey: null }
          : {}),
      })
      .where(eq(q.t.workItem.id, id)),
  );
  const row = await db.run((q) =>
    q.one(
      q.orm
        .select({ sessionId: q.t.workItem.sessionId })
        .from(q.t.workItem)
        .where(eq(q.t.workItem.id, id)),
    ),
  );
  return { itemId: id, runId: null, sessionId: row!.sessionId };
}

const list = async (
  db: Db,
  userId: string | null,
  sessionIds: readonly string[] = [],
): Promise<{ status: number; body: NeedsInputList | null }> => {
  const response = (await handleNeedsInput(new Request(`https://paws.example${NEEDS_INPUT_PATH}`), {
    store: db,
    principal: userId === null ? undefined : { workspaceId: "ws", userId },
    sessionIds: userId === null ? undefined : sessionIds,
  }))!;
  return {
    status: response.status,
    body: response.status === 200 ? ((await response.json()) as NeedsInputList) : null,
  };
};

test("Needs your input lists the actionable waits on work the person started, once each", async () => {
  const { db, close } = await tempStore();
  try {
    await workspace(db);
    const native = await item(db, "native-1", "user-2", null);
    const linear = await item(db, "linear-1", "user-2", "ses-linear");
    const bypass = await item(db, "native-2", "user-2", null);
    const other = await item(db, "native-3", "user-1", null);

    const help = await db.transaction((q) =>
      askSteps(q, native, "closeout-help", "Closeout recovery is spent.", {
        options: ["Try again", "Stop"],
        now: NOW,
      }),
    );
    await db.transaction((q) =>
      askSteps(q, native, "agent", "Which colour?", { options: ["Red", "Blue"], now: NOW + 1 }),
    );
    const asked = await db.transaction((q) =>
      askSteps(q, linear, "agent", "Which API?", { options: ["REST", "GraphQL"], now: NOW + 2 }),
    );
    const link = (asker: typeof native, kind: "rounds" | "bypass") =>
      db.transaction((q) =>
        openLinkAskSteps(q, {
          asker,
          kind,
          head: "4b317d5aa",
          link: "https://paws.example/dashboard/issues/x",
          detail: "Decide in Paws.",
          answerers: [],
          now: NOW + 3,
        }),
      );
    await link(bypass, "bypass");
    const rounds = await link(other, "rounds");

    await seed(db, (q) =>
      q.orm.insert(q.t.sessionMirrorEvent).values({
        eventId: `question:${asked.question.id}:opened`,
        provider: "tracker",
        itemId: linear.itemId,
        sessionId: linear.sessionId,
        issueExternalId: "external",
        issueKey: "issue",
        kind: "question_opened",
        payload: JSON.stringify({ questionId: asked.question.id }),
        occurredAt: NOW + 2,
        attempts: 10,
        deliveredAt: NOW + 5,
        outcome: "failed",
        lastError: "Offline",
      }),
    );
    const pat = await list(db, "user-2");
    expect(pat.body).toEqual({
      count: 1,
      items: [
        {
          questionId: help.question.id,
          itemId: "native-1",
          itemKey: "native-1",
          title: "Work native-1",
          wait: "closeout",
          askedAt: NOW,
        },
      ],
    });
    const withLinear = await list(db, "user-2", ["ses-linear"]);
    expect(withLinear.body?.count).toBe(2);
    expect(withLinear.body?.items[1]?.undeliveredTo).toBe("tracker");
    expect(JSON.stringify(withLinear.body)).not.toContain("Offline");
    expect(withLinear.body?.items.map((entry) => [entry.questionId, entry.wait])).toEqual([
      [help.question.id, "closeout"],
      [asked.question.id, "question"],
    ]);
    expect((await list(db, "user-1", ["ses-linear"])).body?.items).toMatchObject([
      { questionId: rounds.question.id, wait: "rounds", itemId: "native-3" },
    ]);

    await db.transaction((q) =>
      answerQuestionSteps(q, help.question.id, {
        answer: "Stop",
        answeredBy: "paws:user-2",
        now: NOW + 10,
      }),
    );
    const next = await list(db, "user-2");
    expect(next.body?.count).toBe(1);
    expect(next.body?.items[0]).toMatchObject({ itemId: "native-1", wait: "question" });

    await member(db, "user-2", false);
    expect((await list(db, "user-2", ["ses-linear"])).body).toEqual({ count: 0, items: [] });
  } finally {
    await close();
  }
});

test("Needs your input needs a signed-in person and only answers GET", async () => {
  const { db, close } = await tempStore();
  try {
    expect((await list(db, null)).status).toBe(401);
    const posted = await handleNeedsInput(
      new Request(`https://paws.example${NEEDS_INPUT_PATH}`, { method: "POST" }),
      { store: db, principal: { workspaceId: "ws", userId: "user-1" }, sessionIds: [] },
    );
    expect(posted?.status).toBe(405);
    expect(
      await handleNeedsInput(new Request("https://paws.example/api/other"), {
        store: db,
        principal: undefined,
        sessionIds: undefined,
      }),
    ).toBeNull();
  } finally {
    await close();
  }
});

test("recent results follow the requester, current state, visibility and latest ending", async () => {
  const { db, close } = await tempStore();
  try {
    await workspace(db);
    const at = Date.now() - 10000;
    async function end(id: string, state: WorkItemState, version = 1) {
      await seed(
        db,
        (q) => q.orm.update(q.t.workItem).set({ state, version }).where(eq(q.t.workItem.id, id)),
        (q) =>
          q.orm.insert(q.t.workItemEvent).values({
            itemId: id,
            version,
            at: id === "old" ? at - 14 * 86400000 : at + version,
            fromState: "running",
            toState: state,
            event: "work_failed",
          }),
      );
    }
    for (const id of ["failed", "completed", "merged", "cancelled", "old", "hidden"] as const) {
      await item(db, id, "user-1", id === "hidden" ? "ses-private" : null);
      await end(id, id === "old" || id === "hidden" ? "failed" : id);
    }
    const results = async (user = "user-1", sessions: string[] = []) =>
      (await list(db, user, sessions)).body?.results?.map((row) => row.itemId) ?? [];
    expect(await results()).toEqual(["completed", "failed", "merged"]);
    expect(await results("user-2")).toEqual([]);
    expect(await results("user-1", ["ses-private"])).toContain("hidden");
    const see = async (userId: string) =>
      handleNeedsInput(
        new Request(`https://paws.example/api/needs-input/seen?itemId=failed&endedAt=${at + 1}`, {
          method: "POST",
        }),
        { store: db, principal: { workspaceId: "ws", userId }, sessionIds: [] },
      );
    await see("user-2");
    expect(await results()).toContain("failed");
    await Promise.all([see("user-1"), see("user-1")]);
    expect(await results()).toEqual(["completed", "merged"]);
    await end("failed", "failed", 2);
    await see("user-1");
    expect(await results()).toContain("failed");
    await seed(db, (q) =>
      q.orm.update(q.t.workItem).set({ state: "queued" }).where(eq(q.t.workItem.id, "failed")),
    );
    expect(await results()).toEqual(["completed", "merged"]);
    await member(db, "user-1", false);
    expect(await results()).toEqual([]);
  } finally {
    await close();
  }
});

test("a starter losing access to a private origin stops seeing its follow-up questions", async () => {
  const { db, close } = await tempStore();
  try {
    await workspace(db);
    const parent = await item(db, "parent", "user-1", "private");
    const child = await item(db, "child", "user-2", null);
    await seed(db, (q) =>
      q.orm.insert(q.t.itemFiledIssue).values({
        itemId: parent.itemId,
        sourceKind: "item",
        sourceRef: child.itemId,
        identifier: "child",
        title: "Private step",
        started: true,
        filedAt: NOW,
      }),
    );
    await db.transaction((q) =>
      askSteps(q, child, "agent", "Which colour?", { options: ["Red", "Blue"], now: NOW + 1 }),
    );
    expect((await list(db, "user-2", ["private", "item:child"])).body?.items).toHaveLength(1);
    expect((await list(db, "user-2", ["unrelated"])).body?.items).toEqual([]);
  } finally {
    await close();
  }
});
