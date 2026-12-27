import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  JobLoop,
  OutboxDispatcher,
  applyWorkItemEvent,
  getLinearSession,
  blockLinearSessionCleanup,
  enqueueJob,
  failWorkItem,
  getWorkItem,
  insertRun,
  recordLinearInstallation,
  saveConversation,
  type Q,
  type Db,
  type Steps,
} from "../src/db";
import { intakeDelegatedIssue, type IntakeResult } from "../src/intake";
import { acknowledgeNewSession, createFakeTracker } from "../src/linear";
import { systemClock } from "../src/core";
import { attachPlain as attachOrchestrator } from "./scripted-intake";
import { jsonValue, seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

function rows(db: Db, state?: string) {
  return db.run((q) =>
    q.all(
      q.orm
        .select({ id: q.t.workItem.id })
        .from(q.t.workItem)
        .where(state === undefined ? undefined : eq(q.t.workItem.state, state)),
    ),
  );
}

async function fixture() {
  const { db, close } = await tempStore();
  closers.push(close);
  const tracker = createFakeTracker([
    {
      linearIssueId: "issue",
      identifier: "PAS-372",
      title: "Retry me",
      description: null,
      subIssues: [],
    },
  ]);
  for (const sessionId of ["old", "new", "other"])
    await recordLinearInstallation(db, {
      sessionId,
      organizationId: "org",
      oauthClientId: "client",
      appUserId: "app",
      teamId: "team",
      observedAtMs: 1,
    });
  const admit = (
    sessionId: string,
    onAccepted?: (q: Q, result: IntakeResult) => Steps<void>,
    taskKey = sessionId,
  ) =>
    intakeDelegatedIssue(db, tracker, {
      linearIssueId: "issue",
      sessionId,
      taskKey,
      onAccepted,
    });
  return { db, tracker, admit };
}

async function failedAttempt() {
  const { db, tracker, admit } = await fixture();
  const first = await admit("old");
  if (!first.ok) throw new Error("Expected admission");
  const id = first.items[0]!.id;
  await enqueueJob(db, { queue: "item.start", payload: { itemId: id } });
  await applyWorkItemEvent(db, id, "dispatched");
  await failWorkItem(
    db,
    (await getWorkItem(db, id))!,
    "no_repository",
    "No repository accessible",
    10,
  );
  tracker.progress.length = 0;
  return { db, tracker, id, admit };
}

test("a new session replaces an empty failed attempt and preserves its history", async () => {
  const { db, id, admit } = await failedAttempt();
  const replacement = await admit("new");
  expect(replacement.ok).toBe(true);
  if (!replacement.ok) return;
  expect(replacement.items[0]?.id).not.toBe(id);
  expect(replacement.items[0]?.state).toBe("queued");
  expect(await getWorkItem(db, id)).toMatchObject({
    state: "cancelled",
    cancelRequested: true,
  });
  expect(
    await db.run((q) => q.all(q.orm.select({ lastError: q.t.job.lastError }).from(q.t.job))),
  ).toEqual([{ lastError: "no_repository" }]);
  expect(await db.run((q) => q.all(q.orm.select().from(q.t.outbox)))).toHaveLength(1);
  expect(await db.run((q) => q.all(q.orm.select().from(q.t.run)))).toHaveLength(0);
  const replay = await admit("new");
  expect(replay.ok && replay.alreadyExisted).toBe(true);
  expect(replay.ok && replay.items[0]?.id).toBe(replacement.items[0]?.id);
  const oldReplay = await admit("old");
  expect(oldReplay.ok && oldReplay.alreadyExisted).toBe(true);
  expect((await getWorkItem(db, id))?.state).toBe("cancelled");
  expect(await rows(db)).toHaveLength(2);
});

test("replacement and retirement roll back together when admission fails", async () => {
  const { db, id, admit } = await failedAttempt();
  await expect(
    admit("new", function* (q) {
      yield* q.all(q.orm.select().from(q.t.workItem));
      throw new Error("Admission failed");
    }),
  ).rejects.toThrow("Admission failed");
  expect((await getWorkItem(db, id))?.state).toBe("failed");
  expect(await rows(db)).toHaveLength(1);
  expect((await admit("new")).ok).toBe(true);
});

test("two new sessions racing to retry admit exactly one replacement", async () => {
  const { db, admit } = await failedAttempt();
  const results = await Promise.allSettled([admit("new"), admit("other")]);
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
  expect(await rows(db, "queued")).toHaveLength(1);
});

test("the original session keeps its failed attempt for ordinary resume", async () => {
  const { db, id, admit } = await failedAttempt();
  expect((await admit("old")).ok).toBe(true);
  await expect(admit("old", undefined, "another-task")).rejects.toThrow("PAS-372");
  expect((await getWorkItem(db, id))?.state).toBe("failed");
});

test.each(["run", "checkpoint", "job", "conversation", "cleanup", "parent", "sibling"])(
  "a failed attempt with %s ownership cannot be replaced",
  async (held) => {
    const { db, id, admit } = await failedAttempt();
    if (held === "run") await insertRun(db, { itemId: id, now: 1, status: "ended" });
    if (held === "checkpoint")
      await seed(db, (q) =>
        q.orm
          .update(q.t.workItem)
          .set({ checkpoint: jsonValue(q, { phase: "running" }) })
          .where(eq(q.t.workItem.id, id)),
      );
    if (held === "job") await enqueueJob(db, { queue: "item.start", payload: { itemId: id } });
    if (held === "conversation") await saveConversation(db, id, "[]", null, true);
    if (held === "cleanup") await blockLinearSessionCleanup(db, "old");
    if (held === "parent")
      await seed(db, async (q) =>
        q.orm
          .update(q.t.workItem)
          .set({
            brief: jsonValue(q, {
              ...(await getWorkItem(db, id))!.brief,
              epic: { issueId: "parent" },
            }),
          })
          .where(eq(q.t.workItem.id, id)),
      );
    if (held === "sibling")
      await seed(db, async (q) =>
        q.orm.insert(q.t.workItem).values({
          id: "sibling",
          delegationId: (await getWorkItem(db, id))!.delegationId,
          linearIssueId: "sibling",
          linearIdentifier: "PAS-373",
          title: "Sibling",
          state: "queued",
          position: 1,
          version: 0,
          branchName: "paws/pas-373",
          createdAt: 1,
        }),
      );
    await expect(admit("new")).rejects.toThrow("PAS-372");
    expect((await getWorkItem(db, id))?.state).toBe("failed");
  },
);

test.each(["organizationId", "oauthClientId", "appUserId", "teamId"])(
  "a new session from another %s cannot retire an attempt",
  async (column) => {
    const { db, id, admit } = await failedAttempt();
    await seed(db, (q) =>
      q.orm
        .update(q.t.linearSession)
        .set({ [column]: "different" })
        .where(eq(q.t.linearSession.sessionId, "new")),
    );
    await expect(admit("new")).rejects.toThrow("PAS-372");
    expect((await getWorkItem(db, id))?.state).toBe("failed");
  },
);

test.each(["queued", "running", "awaiting_input", "paused"])(
  "%s work still rejects another session",
  async (state) => {
    const { db, id, admit } = await failedAttempt();
    await seed(db, (q) =>
      q.orm.update(q.t.workItem).set({ state, cancelRequested: 0 }).where(eq(q.t.workItem.id, id)),
    );
    await expect(admit("new")).rejects.toThrow("PAS-372");
    expect((await getWorkItem(db, id))?.state).toBe(state);
  },
);

test("session conflicts report one actionable error without suggesting another retry", async () => {
  const { db, id, tracker, admit } = await failedAttempt();
  await insertRun(db, { itemId: id, now: 1, status: "ended" });
  await expect(
    acknowledgeNewSession(
      tracker,
      {
        dedupeKey: "new:created",
        deliveryId: "delivery",
        source: "webhook",
        action: "created",
        sessionId: "new",
        issueId: "issue",
        activityId: null,
        body: null,
        signal: null,
        updatedAtMs: 1,
        payload: "{}",
      },
      async () => {
        await admit("new");
      },
    ),
  ).resolves.toBe(false);
  expect(tracker.progress.filter((update) => update.kind === "error")).toEqual([
    {
      sessionId: "new",
      kind: "error",
      body: "PAS-372 has an unfinished attempt in another Paws session. Reply in that session to continue, or stop it before starting a new one.",
    },
  ]);
});

test("created events replace a failed start, bind the new session and fence replies in the old one", async () => {
  const { db, tracker } = await fixture();
  const orchestrator = attachOrchestrator({
    store: db,
    tracker,
    jobs: new JobLoop(db, systemClock),
    outbox: new OutboxDispatcher(db, systemClock),
    pawsRoot: "/tmp/unused-empty-retry-fixture",
  });
  const created = (sessionId: string) => ({
    dedupeKey: `session:${sessionId}:created`,
    deliveryId: null,
    source: "webhook" as const,
    action: "created" as const,
    sessionId,
    issueId: "issue",
    activityId: null,
    body: null,
    signal: null,
    updatedAtMs: 10,
    payload: JSON.stringify({
      organizationId: "org",
      appUserId: "app",
      agentSession: { creatorId: "human" },
    }),
  });
  try {
    await orchestrator.onLinearEvent(created("old"));
    const originalId = (await getLinearSession(db, "old"))!.activeItemId!;
    await applyWorkItemEvent(db, originalId, "dispatched");
    await failWorkItem(
      db,
      (await getWorkItem(db, originalId))!,
      "no_repository",
      "No repository accessible",
      10,
    );
    await orchestrator.onLinearEvent(created("new"));
    const replacementId = (await getLinearSession(db, "new"))!.activeItemId!;
    expect(replacementId).not.toBe(originalId);
    expect(await getWorkItem(db, replacementId)).toMatchObject({
      state: "queued",
      sessionKey: "new",
    });
    expect((await getWorkItem(db, originalId))?.state).toBe("cancelled");
    await orchestrator.onLinearEvent(created("new"));
    await orchestrator.onLinearEvent(created("old"));
    await expect(
      orchestrator.onLinearEvent({
        ...created("old"),
        dedupeKey: "activity:retry-old",
        action: "prompted",
        activityId: "retry-old",
        body: "retry",
      }),
    ).rejects.toThrow("PAS-372");
    expect((await getWorkItem(db, originalId))?.state).toBe("cancelled");
    expect((await getLinearSession(db, "new"))!.activeItemId).toBe(replacementId);
    expect(await rows(db)).toHaveLength(2);
  } finally {
    await orchestrator.shutdown();
  }
});

test("concurrent deliveries of the same task share admission after session reconciliation", async () => {
  const { db, tracker } = await fixture();
  const ready = Promise.withResolvers<void>();
  let arrivals = 0;
  const admit = () =>
    intakeDelegatedIssue(db, tracker, {
      linearIssueId: "issue",
      sessionId: "new",
      taskKey: "same-task",
      reconcileSessions: async () => {
        if (++arrivals === 2) ready.resolve();
        await ready.promise;
      },
    });
  const results = await Promise.all([admit(), admit()]);
  expect(results.every((result) => result.ok)).toBe(true);
  expect(results.filter((result) => result.alreadyExisted)).toHaveLength(1);
  expect(await rows(db)).toHaveLength(1);
});
