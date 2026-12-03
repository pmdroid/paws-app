import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { LinearSessionDetail } from "../src/config";
import {
  enqueueOutboxOnceSteps,
  ensureLinearSessionSteps,
  listOutboxSteps,
  putWorkspaceUserSteps,
  setMemberLinearSessionDetailSteps,
  syncWorkspaceMemberSteps,
  type Db,
} from "../src/db";
import { createFakeTracker } from "../src/linear";
import { activityDetail, deliverLinearOutbox } from "../src/loop";
import { insertWorkItemSteps } from "./pglite-fixtures";
import { tempStore } from "./pglite";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

test("activityDetail gives the least detailed level at which each activity posts", () => {
  expect(activityDetail("elicitation", "question:q1")).toBe("quiet");
  expect(activityDetail("error", "error:item:1")).toBe("quiet");
  for (const key of ["pull-request-ready:i:0", "merged:i:0", "closed:i:0", "command:stop:1"])
    expect(activityDetail("response", key)).toBe("quiet");
  expect(activityDetail("response", "paws-answer:q1")).toBe("quiet");
  expect(activityDetail("response", "reply:i:1")).toBe("quiet");
  expect(activityDetail("response", "pull-review:9")).toBe("quiet");
  expect(activityDetail("thought", "turn:ack:a1")).toBe("quiet");
  expect(activityDetail("thought", "understood:i")).toBe("quiet");
  expect(activityDetail("thought", "fresh-budget:i:2")).toBe("quiet");
  expect(activityDetail("thought", "item:wait:81:keep:1")).toBe("quiet");
  expect(activityDetail("thought", "run:keep:1")).toBe("quiet");
  expect(activityDetail("thought", "update:i:r:1:1")).toBe("detailed");
  expect(activityDetail("thought", "closeout-fault:i:1")).toBe("standard");
  expect(activityDetail("thought", "queued:i")).toBe("standard");
  expect(activityDetail("thought", "pull-request-opened:i")).toBe("standard");
  expect(activityDetail("action", "run:acp:1")).toBe("standard");
});

async function session(level: LinearSessionDetail | null, workspaceDefault: LinearSessionDetail) {
  const { db, close } = await tempStore();
  closers.push(close);
  await db.transaction(function* (q) {
    yield* q.exec(
      q.orm
        .insert(q.t.workspace)
        .values({ id: "W1", linearOrganizationId: "ORG1", name: "acme", createdAt: 0 }),
    );
    const user = { id: "u1", linearUserId: "lin-u1", name: "Ana", email: "ana@example.com" };
    yield* putWorkspaceUserSteps(q, user);
    const member = { workspaceId: "W1", userId: "u1", role: "member", active: true } as const;
    yield* syncWorkspaceMemberSteps(q, { ...member, teamIds: [], now: 1 });
    yield* setMemberLinearSessionDetailSteps(q, "W1", "u1", level);
    yield* ensureLinearSessionSteps(q, { sessionId: "S1", issueId: "I1", organizationId: "ORG1" });
    yield* insertWorkItemSteps(q, "item-1");
    const set = { sessionKey: "S1", delegatedBy: "lin-u1" };
    yield* q.exec(q.orm.update(q.t.workItem).set(set).where(eq(q.t.workItem.id, "item-1")));
  });
  const tracker = createFakeTracker();
  const send = async (op: string, key: string, kind?: string) => {
    const payload = { sessionId: "S1", itemId: "item-1", body: key, ...(kind ? { kind } : {}) };
    const row = { target: "linear" as const, op, orderingKey: "S1", idempotencyKey: key };
    await db.transaction((q) => enqueueOutboxOnceSteps(q, { ...row, payload, now: 1 }));
    const stored = (await db.run((q) => listOutboxSteps(q, "S1"))).at(-1)!;
    await deliverLinearOutbox(
      stored,
      tracker,
      async () => {},
      undefined,
      db,
      undefined,
      () => workspaceDefault,
    );
  };
  const posted = () => [
    ...tracker.progress.map((update) => update.body),
    ...tracker.questions.map((question) => question.body),
  ];
  return { db: db as Db, send, posted };
}

test("a member on quiet gets questions, answers and keepalives but no Closeout retries", async () => {
  const { send, posted } = await session("quiet", "detailed");
  await send("activity", "closeout-fault:item-1:1", "thought");
  await send("activity", "update:item-1:r:1:1", "thought");
  await send("activity", "turn:ack:a1", "thought");
  await send("activity", "item-1:wait:3:keep:1", "thought");
  await send("elicitation", "question:q1");
  await send("activity", "merged:item-1:0", "response");
  expect(posted()).toEqual([
    "turn:ack:a1",
    "item-1:wait:3:keep:1",
    "merged:item-1:0",
    "question:q1",
  ]);
});

test("standard drops the agent's progress notes and keeps Closeout retries", async () => {
  const { send, posted } = await session("standard", "quiet");
  await send("activity", "update:item-1:r:1:1", "thought");
  await send("activity", "closeout-fault:item-1:1", "thought");
  expect(posted()).toEqual(["closeout-fault:item-1:1"]);
});

test("detailed posts progress notes and Closeout retries", async () => {
  const { send, posted } = await session("detailed", "quiet");
  await send("activity", "update:item-1:r:1:1", "thought");
  await send("activity", "closeout-fault:item-1:1", "thought");
  expect(posted()).toEqual(["update:item-1:r:1:1", "closeout-fault:item-1:1"]);
});

test("a member with no level follows the workspace default", async () => {
  const { send, posted } = await session(null, "quiet");
  await send("activity", "closeout-fault:item-1:1", "thought");
  await send("activity", "turn:ack:a1", "thought");
  expect(posted()).toEqual(["turn:ack:a1"]);
});
