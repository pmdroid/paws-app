import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  applyWorkItemEvent,
  recordWaitSteps,
  beginImplementRun,
  claimNextJob,
  completeJob,
  bindWorkItemRepository,
  enqueueJob,
  enterMergeQueue,
  insertQueuedItem,
  joinMergeQueue,
  keepTaskMergeSettings,
  recordConfirmedRemoteMerge,
  type Db,
} from "../../../db";
import { createLiveStatusProvider } from "./provider";
import { tempStore } from "../../../../test/pglite";
import { beginMergeCall } from "../../../../test/merge-calls";

const T0 = Date.parse("2026-11-01T10:00:00.000Z");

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

async function waiting(
  db: Db,
  id: string,
  at: number,
  payload: Record<string, unknown> = {},
  reason: "ci" | "ahead" = "ci",
) {
  await insertQueuedItem(db, {
    id,
    teamName: "PAS",
    title: `Task ${id}`,
    sessionKey: `session-${id}`,
    now: at,
  });
  await beginImplementRun(db, id, at + 1);
  await enterMergeQueue(db, id, { phase: "merge_queue", baseSha: "d".repeat(40) });
  await bindWorkItemRepository(db, id, {
    owner: "acme",
    repo: "app",
    remoteUrl: "https://github.com/acme/app.git",
  });
  await joinMergeQueue(db, { itemId: id, repository: "acme/app", now: at + 2 });
  await keepTaskMergeSettings(
    db,
    id,
    {
      order: "queue",
      mainMoved: "overlap",
      resolved: { sources: { order: "rule" }, rule: { label: "hotfix" } },
    },
    at + 3,
  );
  await db.transaction((q) =>
    recordWaitSteps(q, { itemId: id, reason, line: "CI is running" }, at),
  );
  await enqueueJob(db, {
    queue: "github.merge",
    payload: { ...payload, itemId: id },
    now: at + 4,
  });
}

async function merged(db: Db, id: string, at: number) {
  await insertQueuedItem(db, {
    id,
    teamName: "PAS",
    title: `Task ${id}`,
    sessionKey: `session-${id}`,
    now: at,
  });
  await beginImplementRun(db, id, at + 1);
  await enterMergeQueue(db, id, { phase: "merge_queue", baseSha: "d".repeat(40) });
  await applyWorkItemEvent(db, id, "merge_accepted", { now: at + 2 });
  await recordConfirmedRemoteMerge(db, {
    itemId: id,
    repositoryOwner: "acme",
    repositoryName: "app",
    pullNumber: 1,
    pullUrl: null,
    mergeSha: "f".repeat(40),
    confirmedAt: at + 3,
  });
}

async function backWithAgent(db: Db, id: string, at: number) {
  await insertQueuedItem(db, {
    id,
    teamName: "PAS",
    title: `Task ${id}`,
    sessionKey: `session-${id}`,
    now: at,
  });
  await bindWorkItemRepository(db, id, {
    owner: "acme",
    repo: "app",
    remoteUrl: "https://github.com/acme/app.git",
  });
  await enqueueJob(db, { queue: "github.merge", payload: { itemId: id }, now: at + 1 });
  await enqueueJob(db, {
    queue: "run.resume",
    payload: { itemId: id, reason: "ci-failed" },
    now: at + 2,
  });
}

async function world(count: number): Promise<Db> {
  setSystemTime(new Date(T0));
  const { db, close } = await tempStore();
  open.push(close);
  for (let index = 0; index < count; index += 1) {
    const at = T0 + index * 1_000;
    const kind = [waiting, merged, backWithAgent][index % 3]!;
    await kind(db, `PAS-${100 + index}`, at);
  }
  return db;
}

function stable(value: unknown): string {
  return JSON.stringify(value)
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>")
    .replace(/[0-9A-HJKMNP-TV-Z]{26}/g, "<ulid>");
}

async function reads(count: number) {
  const store = counted(await world(count));
  const provider = createLiveStatusProvider(store.db, {
    now: () => new Date(T0 + 60_000),
    env: {},
  });
  const json = stable(await provider.mergeQueue());
  return { calls: store.calls(), json: createHash("sha256").update(json).digest("hex") };
}

const RESPONSE_DIGESTS = [
  "99cb4a775baaec492dbbf42019fc419b9526efa0d2f642b44c755592c3644505",
  "38676f733566c34ccaa77aa51aefce0c0d132794d8814e5a513c29588e605fa2",
];

describe("the merge queue", () => {
  test("reads the same store calls with 2 or 20 queued items and preserves the response shape", async () => {
    const small = await reads(2);
    const large = await reads(20);
    expect([small.json, large.json]).toEqual(RESPONSE_DIGESTS);
    expect(large.calls).toBe(small.calls);
    expect(large.calls).toBeLessThanOrEqual(25);
  });
});

test("reports the merge phase and current CI checks across dashboard reads", async () => {
  const { db, close } = await tempStore();
  open.push(close);
  const head = "e".repeat(40);
  const checks = Array.from({ length: 7 }, (_, index) => ({
    name: `check-${index}`,
    state: index < 4 ? "passed" : index < 6 ? "running" : "queued",
    required: index < 6,
    url: "https://github.com/acme/app/actions/runs/1",
    startedAt: new Date(T0).toISOString(),
    completedAt: null,
  }));
  const payload = {
    ciWaitHead: head,
    ciWaitChecks: checks,
  };
  await waiting(db, "PAS-1", T0, payload);
  await completeJob(db, (await claimNextJob(db, { now: T0 + 4 }))!, T0 + 5);
  await waiting(db, "PAS-2", T0, payload);
  await beginMergeCall(db, "PAS-2", head, T0 + 5);
  await waiting(db, "PAS-3", T0, payload, "ahead");
  await waiting(db, "PAS-4", T0, payload);
  await waiting(db, "PAS-5", T0, {});
  await waiting(db, "PAS-6", T0, { ...payload, ciWaitChecks: [...checks, null] });
  await waiting(db, "PAS-7", T0, { ...payload, ciWaitChecks: [{ ...checks[0], required: false }] });
  const provider = createLiveStatusProvider(db, { now: () => new Date(T0 + 60_000), env: {} });
  const queue = await provider.mergeQueue();
  const overview = await provider.overview();
  const entry = (id: string) => queue.entries.find((row) => row.itemId === id)!;
  const phases = ["merging", "merging", "queued", "ci", "ci", "ci", "ci"] as const;
  for (const [index, phase] of phases.entries()) {
    const id = `PAS-${index + 1}`;
    expect(queue.issues.find((issue) => issue.id === id)?.mergePhase).toBe(phase);
    expect(overview.issues.find((issue) => issue.id === id)).toMatchObject({ mergePhase: phase });
    if (phase !== "ci") expect(entry(id).ciWait).toBeUndefined();
  }
  const ciWait = entry("PAS-4").ciWait!;
  expect(ciWait).toMatchObject({
    head,
    startedAt: new Date(T0).toISOString(),
    passed: 4,
    total: 6,
  });
  expect(ciWait.checks).toHaveLength(7);
  expect(ciWait.checks[6]).toEqual({
    ...checks[6]!,
    state: "running",
    startedAt: null,
    logTail: null,
    logSource: null,
  });
  const detail = await provider.issue("PAS-4");
  expect(detail?.issue).toMatchObject({ state: "open", step: "pull_request", mergePhase: "ci" });
  expect(detail?.mergeQueue[0]?.ciWait).toEqual(ciWait);
  expect(overview.issues.find((issue) => issue.id === "PAS-4")?.ciWait).toEqual(ciWait);
  expect(entry("PAS-5").ciWait).toMatchObject({ checks: [], passed: 0, total: 0 });
  expect(entry("PAS-6").ciWait?.checks).toEqual([]);
  expect(entry("PAS-7").ciWait).toMatchObject({ passed: 1, total: 1 });
});
