import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  applyWorkItemEvent,
  beginImplementRun,
  enterMergeQueue,
  insertQueuedItem,
  recordConfirmedRemoteMerge,
  saveItemHolds,
  startUsagePause,
  type Db,
} from "../../../db";
import { createLiveStatusProvider } from "./provider";
import { seed } from "../../../../test/pglite-fixtures";
import { tempStore } from "../../../../test/pglite";

const T0 = Date.parse("2026-11-01T10:00:00.000Z");
const HEAD = "a".repeat(40);

const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  setSystemTime();
  for (const close of open.splice(0)) await close();
});

function counted(db: Db): { db: Db; calls: () => number } {
  let calls = 0;
  const proxy = new Proxy(db, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      if (key !== "run" && key !== "transaction") return value.bind(target);
      return (...args: unknown[]) => {
        calls += 1;
        return value.apply(target, args);
      };
    },
  });
  return { db: proxy, calls: () => calls };
}

async function item(db: Db, id: string, at: number) {
  await insertQueuedItem(db, {
    id,
    teamName: "PAS",
    title: `Task ${id}`,
    sessionKey: `session-${id}`,
    now: at,
  });
  await seed(db, (q) =>
    q.orm
      .update(q.t.workItem)
      .set({ linearIdentifier: id, linearIssueId: `lin-${id}` })
      .where(eq(q.t.workItem.id, id)),
  );
}

async function reviewed(db: Db, id: string, at: number) {
  const { run } = await beginImplementRun(db, id, at + 1);
  const [itemId, questionId, evidenceId] = [id, `q-${id}`, `shot-${id}`];
  const checkId = "visual-proof";
  await seed(
    db,
    (q) =>
      q.orm.insert(q.t.evidence).values({
        id: evidenceId,
        itemId,
        runId: run.id,
        checkId,
        attempt: 1,
        sizeBytes: 4,
        headCommit: HEAD,
        mediaType: "image/png",
        sha256: "0".repeat(64),
        displayName: "shot.png",
        createdAt: at + 2,
      }),
    (q) =>
      q.orm
        .insert(q.t.visualReview)
        .values({ itemId, checkId, questionId, evidenceIds: [evidenceId], createdAt: at + 3 }),
    (q) =>
      q.orm.insert(q.t.visualReviewMark).values({
        id: `mark-${id}`,
        questionId,
        evidenceId,
        sizeBytes: 4,
        sha256: "1".repeat(64),
        createdAt: at + 4,
      }),
    (q) =>
      q.orm
        .insert(q.t.ciRerun)
        .values({ itemId, headSha: HEAD, runIds: [7], reason: "flaky", at: at + 5 }),
    (q) =>
      q.orm.insert(q.t.candidateRisk).values({
        itemId,
        headSha: HEAD,
        baseSha: "b".repeat(40),
        tier: "normal",
        paths: [],
        classifiedAt: at + 6,
      }),
    (q) =>
      q.orm.insert(q.t.riskFix).values({
        itemId,
        headSha: HEAD,
        approvedHead: "c".repeat(40),
        approvedQuestionId: questionId,
        changed: ["README.md"],
        paths: [],
        recordedAt: at + 7,
      }),
  );
  await startUsagePause(db, {
    runId: run.id,
    itemId,
    agent: "claude",
    runnerId: "agentbox",
    resetsAt: at + 60_000,
    resumeAt: at + 60_000,
    pausedAt: at + 8,
  });
}

async function world(extra: number): Promise<Db> {
  setSystemTime(new Date(T0));
  const { db, close } = await tempStore();
  open.push(close);
  await item(db, "PAS-1", T0);
  await reviewed(db, "PAS-1", T0);
  await item(db, "PAS-2", T0 + 1_000);
  await item(db, "PAS-3", T0 + 2_000);
  await beginImplementRun(db, "PAS-3", T0 + 2_001);
  await enterMergeQueue(db, "PAS-3", {
    phase: "merge_queue",
    baseSha: "d".repeat(40),
    wipCommit: "e".repeat(40),
  });
  await applyWorkItemEvent(db, "PAS-3", "merge_accepted", { now: T0 + 3_000 });
  await recordConfirmedRemoteMerge(db, {
    itemId: "PAS-3",
    repositoryOwner: "o",
    repositoryName: "r",
    pullNumber: 3,
    pullUrl: null,
    mergeSha: "f".repeat(40),
    confirmedAt: T0 + 3_000,
  });
  await item(db, "PAS-4", T0 + 4_000);
  await applyWorkItemEvent(db, "PAS-4", "cancel", { now: T0 + 4_500 });
  await seed(
    db,
    (q) =>
      q.orm.insert(q.t.workDependency).values([
        {
          blockerKind: "linear",
          blockerRef: "lin-PAS-1",
          blockedKind: "linear",
          blockedRef: "lin-PAS-2",
        },
        {
          blockerKind: "linear",
          blockerRef: "lin-PAS-3",
          blockedKind: "linear",
          blockedRef: "lin-PAS-2",
        },
      ]),
    (q) => q.orm.insert(q.t.linearConversation).values({ itemId: "PAS-4", blocked: 1 }),
    (q) =>
      q.orm.insert(q.t.inboxEvent).values({
        dedupeKey: "created-PAS-1",
        source: "webhook",
        action: "created",
        sessionId: "session-PAS-1",
        payload: { agentSession: { url: "https://linear.app/kyku/session-1" } },
        updatedAtMs: 1,
        receivedAt: 1,
      }),
  );
  await saveItemHolds(
    db,
    [{ itemId: "PAS-2", reason: "blocked", blockers: ["PAS-1"] }],
    T0 + 4_500,
  );
  for (let index = 0; index < extra; index += 1) {
    const id = `PAS-${100 + index}`;
    const at = T0 - 10_000 - index * 1_000;
    await item(db, id, at);
    if (index % 2 === 0) await reviewed(db, id, at);
    else await beginImplementRun(db, id, at + 1);
  }
  return db;
}

/* Why: The digests hold what stands beside the status. The status has its own tests. */
function stable(value: unknown): string {
  return JSON.stringify(value, (key, entry: unknown) => (key === "status" ? undefined : entry))
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>")
    .replace(/[0-9A-HJKMNP-TV-Z]{26}/g, "<ulid>");
}

async function reads(extra: number) {
  const store = counted(await world(extra));
  const provider = createLiveStatusProvider(store.db, {
    now: () => new Date(T0 + 60_000),
    env: {},
  });
  const issues = stable(await provider.issues());
  const calls = store.calls();
  const response = await provider.overview();
  expect(response.issues.find((issue) => issue.id === "PAS-2")).toMatchObject({
    state: "open",
    turnWaits: true,
    workItemId: "PAS-2",
    version: 0,
  });
  expect(response.issues.find((issue) => issue.id === "PAS-1")).toMatchObject({
    state: "open",
    step: "implement",
    workItemId: "PAS-1",
    version: 1,
  });
  expect(response.issues.find((issue) => issue.id === "PAS-3")).not.toHaveProperty("workItemId");
  const overview = stable(response);
  expect(overview).not.toContain('"linearRequests":');
  return { calls, overviewCalls: store.calls() - calls, json: [issues, overview].map(digest) };
}

const digest = (json: string) => createHash("sha256").update(json).digest("hex");

const LIST_RESPONSE_DIGESTS = [
  [
    "83a8dea0846cc6ae9ced91f88025408c630d13753faefd03f3cedeb9edcc9731",
    "9c155823d75632f6cd2ea87dd9ba726502dc8dd7d5c589dc93437339638cd677",
  ],
  [
    "1c55ecb3aaea4b39761fce68e687dbbd7a6ab464944d2325babe4c11287f085e",
    "2e78949866109e4d2081c8c0353a714974b22d490e1abcc1c5232ff0d8e48731",
  ],
];

describe("the issue list", () => {
  test("reads the same store calls with 2 or 20 other items and returns the slim list response", async () => {
    const small = await reads(2);
    const large = await reads(20);
    expect(large.calls).toBe(small.calls);
    expect(large.calls).toBeLessThanOrEqual(40);
    expect([small.json, large.json]).toEqual(LIST_RESPONSE_DIGESTS);
  });
});

describe("the overview", () => {
  test("reads the same store calls with 2 or 20 other items and returns its JSON from before batching", async () => {
    const small = await reads(2);
    const large = await reads(20);
    expect(large.overviewCalls).toBe(small.overviewCalls);
    expect(large.overviewCalls).toBeLessThanOrEqual(40);
    expect([small.json[1], large.json[1]]).toEqual(LIST_RESPONSE_DIGESTS.map((json) => json[1]));
  });
});
