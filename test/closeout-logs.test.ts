import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { handleStatusRequest } from "../src/dashboard";
import {
  beginImplementRun,
  enterMergeQueue,
  getEvidenceObject,
  listAgentCloseout,
  recordAgentCloseout,
  insertQueuedItem,
  saveCloseoutLogRetentionDays,
  type CloseoutStepWrite,
  type Db,
} from "../src/db";
import {
  closeoutLogStorage,
  removeEvidenceFile,
  withCloseoutOutput,
  uploadLocalCloseoutLogs,
  storeCloseoutOutput,
  type EvidenceStorage,
} from "../src/evidence";
import { createDbCloseoutProgress } from "../src/loop/closeout-progress";
import { createFakeRunFileObjects } from "../src/run-files";
import { pruneCloseoutLogs } from "../src/runner-work";
import { insertWorkItem } from "./pglite-fixtures";
import { tempStore } from "./pglite";

const DAY = 86_400_000;
const NOW = 1_700_000_000_000;
const HEAD = "c".repeat(40);
const cleanup: (() => unknown)[] = [];

afterEach(async () => {
  for (const undo of cleanup.splice(0).reverse()) await undo();
});

async function setup() {
  const { db, close } = await tempStore();
  const home = mkdtempSync(join(tmpdir(), "paws-closeout-logs-"));
  cleanup.push(close, () => rmSync(home, { recursive: true, force: true }));
  const objects = createFakeRunFileObjects();
  return { db, objects, storage: closeoutLogStorage(home, () => objects) };
}

const identity = (taskId: string) => ({
  taskId,
  base: "d".repeat(40),
  head: HEAD,
  policyDigest: "sha256:policy",
  policyPath: null,
});

function step(state: CloseoutStepWrite["state"]): CloseoutStepWrite {
  return {
    id: "unit",
    kind: "command",
    state,
    command: "bun test",
    detail: null,
    attempt: 1,
    timeoutSeconds: null,
    startedAt: NOW,
    finishedAt: state === "running" ? null : NOW,
    exitCode: state === "running" ? null : 1,
    timedOut: false,
    timeoutReason: null,
    truncated: false,
    logPath: null,
    evidencePath: null,
    findings: null,
    ordinal: 0,
  };
}

function stepRows(db: Db) {
  return db.run((q) =>
    q.all(
      q.orm
        .select({
          stdout: q.t.closeoutStep.stdout,
          stderr: q.t.closeoutStep.stderr,
          key: q.t.closeoutStep.outputKey,
        })
        .from(q.t.closeoutStep),
    ),
  );
}

async function seedFailedCheck(db: Db, id: string) {
  const item = await insertQueuedItem(db, { id, sessionKey: "ses_1", now: NOW });
  await beginImplementRun(db, item.id, NOW);
  await enterMergeQueue(db, item.id, {
    phase: "merge_queue",
    baseSha: "d".repeat(40),
    wipCommit: HEAD,
  });
  return item;
}

test("a new Closeout run's log reads back through the check-log route from the store", async () => {
  const { db, objects, storage } = await setup();
  const item = await seedFailedCheck(db, "ENG-1");
  const progress = createDbCloseoutProgress(db, item.id, () => NOW, storage);
  await progress.begin(identity(item.id));
  await progress.step(identity(item.id), step("running"));
  await progress.output(identity(item.id), "unit", "stdout", "1 pass\n", false);
  await progress.output(identity(item.id), "unit", "stderr", "1 fail ✗\n", false);
  await progress.step(identity(item.id), step("failed"));
  await progress.finish(identity(item.id), "rejected");

  const [row] = await stepRows(db);
  expect(row).toMatchObject({ stdout: "", stderr: "" });
  expect(row!.key).not.toBeNull();
  expect(objects.writes).toHaveLength(1);

  const response = await handleStatusRequest(
    new Request("http://127.0.0.1/api/issues/ENG-1/attempts/1/checks/unit/log"),
    {
      store: db,
      sessionIds: ["ses_1"],
      closeoutOutput: (record) => withCloseoutOutput(db, storage, record),
    },
  );
  expect(response?.status).toBe(200);
  expect(await response!.json()).toMatchObject({
    stdout: "1 pass\n",
    stderr: "1 fail ✗\n",
    truncated: false,
  });
  let hydrated = 0;
  const detail = await handleStatusRequest(new Request("http://127.0.0.1/api/issues/ENG-1"), {
    store: db,
    sessionIds: ["ses_1"],
    closeoutOutput: async (record) => {
      const output = await withCloseoutOutput(db, storage, record);
      if (output.stderr === "1 fail ✗\n") hydrated++;
      return output;
    },
  });
  expect(detail?.status).toBe(200);
  expect(hydrated).toBeGreaterThan(0);
});

test("the issue resource carries a check's failed tests and test selection", async () => {
  const { db, storage } = await setup();
  const item = await seedFailedCheck(db, "ENG-1");
  const progress = createDbCloseoutProgress(db, item.id, () => NOW, storage);
  const failedTests = {
    total: 1,
    shown: [
      { file: "a.test.ts", name: "adds", message: "z".repeat(3_000), kind: "failed" as const },
    ],
  };
  const testSelection = {
    mode: "graph" as const,
    reasons: ["a.test.ts reaches a changed path"],
    files: 1,
    base: "d".repeat(40),
    head: "e".repeat(40),
  };
  await progress.begin(identity(item.id));
  await progress.step(identity(item.id), { ...step("failed"), failedTests, testSelection });
  await progress.finish(identity(item.id), "rejected");
  const response = await handleStatusRequest(new Request("http://127.0.0.1/api/issues/ENG-1"), {
    store: db,
    sessionIds: ["ses_1"],
  });
  const body = (await response!.json()) as { verdicts: { checks: unknown[] }[] };
  expect(body.verdicts[0]?.checks).toEqual([
    expect.objectContaining({
      id: "unit",
      failedTests,
      testSelection: {
        mode: "selected",
        reasons: testSelection.reasons,
        selected: 1,
        base: testSelection.base,
      },
    }),
  ]);
});

async function endedItem(
  db: Db,
  storage: EvidenceStorage,
  id: string,
  state: string,
  endedAt: number,
) {
  await insertWorkItem(db, id);
  await db.run(function* (q) {
    yield* q.exec(q.orm.update(q.t.workItem).set({ state }).where(eq(q.t.workItem.id, id)));
    yield* q.exec(
      q.orm.insert(q.t.workItemEvent).values({
        itemId: id,
        version: 1,
        at: endedAt,
        fromState: "merge_queue",
        toState: state,
        event: "merged",
      }),
    );
  });
  const progress = createDbCloseoutProgress(db, id, () => endedAt, storage);
  await progress.step(identity(id), step("running"));
  await progress.output(identity(id), "unit", "stdout", `${id} out`, false);
  await progress.step(identity(id), step("failed"));
}

test("retention deletes the output of items that ended more than the setting's days ago", async () => {
  const { db, objects, storage } = await setup();
  await endedItem(db, storage, "old", "merged", NOW - 15 * DAY);
  await endedItem(db, storage, "recent", "merged", NOW - 13 * DAY);
  await endedItem(db, storage, "open", "running", NOW - 30 * DAY);
  expect(objects.objects.size).toBe(3);
  const remove = (key: string) => removeEvidenceFile(db, storage, key);
  const keys = async () => (await stepRows(db)).map((row) => row.key);

  await saveCloseoutLogRetentionDays(db, 0, NOW);
  expect(await pruneCloseoutLogs({ store: db, storage, now: NOW + 365 * DAY, remove })).toBe(0);
  expect((await keys()).filter((key) => key !== null)).toHaveLength(3);

  await saveCloseoutLogRetentionDays(db, 14, NOW);
  expect(await pruneCloseoutLogs({ store: db, storage, now: NOW, remove })).toBe(1);
  expect(objects.objects.size).toBe(2);
  const rows = await db.run((q) =>
    q.all(
      q.orm
        .select({ itemId: q.t.closeoutProgress.itemId, key: q.t.closeoutStep.outputKey })
        .from(q.t.closeoutStep)
        .innerJoin(q.t.closeoutProgress, eq(q.t.closeoutProgress.id, q.t.closeoutStep.progressId)),
    ),
  );
  expect(rows.filter((row) => row.key === null).map((row) => row.itemId)).toEqual(["old"]);
  expect(await pruneCloseoutLogs({ store: db, storage, now: NOW, remove })).toBe(0);
});

test("retention preserves both pointers after failed deletion and retries", async () => {
  const { db, objects, storage } = await setup();
  await endedItem(db, storage, "old", "merged", NOW - 15 * DAY);
  const key = (await stepRows(db))[0]!.key!;
  const metadata = await getEvidenceObject(db, key);
  const remove = (id: string) => removeEvidenceFile(db, storage, id);
  const deleting = objects.delete;
  objects.delete = async () => {
    throw new Error("S3 unavailable");
  };
  await expect(pruneCloseoutLogs({ store: db, storage, now: NOW, remove })).rejects.toThrow(
    "S3 unavailable",
  );
  expect((await stepRows(db))[0]!.key).toBe(key);
  expect(await getEvidenceObject(db, key)).toEqual(metadata);
  objects.delete = deleting;
  expect(await pruneCloseoutLogs({ store: db, storage, now: NOW, remove })).toBe(1);
  expect(await getEvidenceObject(db, key)).toBeNull();
  expect((await stepRows(db))[0]!.key).toBeNull();
  expect(objects.objects.size).toBe(0);
});

test("local step and agent logs upload when object storage is enabled", async () => {
  const { db, objects, storage } = await setup();
  const local = { root: storage.root };
  await endedItem(db, local, "old", "merged", NOW - 15 * DAY);
  const location = { itemId: "old", headCommit: HEAD, checkId: "unit" };
  const output = await storeCloseoutOutput(
    db,
    local,
    location,
    { stdout: "agent output", stderr: "" },
    NOW,
  );
  await recordAgentCloseout(
    db,
    "run",
    "old",
    {
      type: "finished",
      head: HEAD,
      id: "unit",
      kind: "command",
      command: "bun test",
      attempt: 1,
      maxAttempts: null,
      state: "failed",
      exitCode: 1,
      timedOut: false,
      durationMs: 1,
      stdout: "",
      stderr: "",
      truncated: false,
      output,
    },
    NOW,
  );
  expect(await uploadLocalCloseoutLogs(db, storage)).toBe(2);
  expect(await uploadLocalCloseoutLogs(db, storage)).toBe(0);
  const event = (await listAgentCloseout(db, ["run"]))[0]!;
  if (event.progress.type !== "finished") throw new Error("Expected finished event");
  expect(await withCloseoutOutput(db, storage, event.progress)).toMatchObject({
    stdout: "agent output",
  });
  const key = (await stepRows(db))[0]!.key!;
  const metadata = await getEvidenceObject(db, key);
  expect(metadata).not.toBeNull();
  expect(objects.objects.size).toBe(2);
  const stepPointer = await db.run((q) => q.one(q.orm.select().from(q.t.closeoutStep)));
  expect(
    await withCloseoutOutput(db, storage, {
      stdout: "",
      stderr: "",
      output: {
        key,
        bytes: stepPointer!.outputBytes!,
        sha256: stepPointer!.outputSha256!,
      },
    }),
  ).toMatchObject({ stdout: "old out" });
});

test("maintenance leaves running output appendable until the check finishes", async () => {
  const { db, storage, objects } = await setup();
  await insertWorkItem(db, "active");
  const progress = createDbCloseoutProgress(db, "active", () => NOW);
  await progress.step(identity("active"), step("running"));
  await progress.output(identity("active"), "unit", "stdout", "first", false);
  await pruneCloseoutLogs({ store: db, storage, now: NOW, remove: async () => {} });
  await progress.output(identity("active"), "unit", "stdout", "second", false);
  expect(await stepRows(db)).toEqual([{ stdout: "firstsecond", stderr: "", key: null }]);
  expect(objects.writes).toHaveLength(0);
  await progress.step(identity("active"), step("failed"));
  await pruneCloseoutLogs({ store: db, storage, now: NOW, remove: async () => {} });
  expect(objects.writes).toHaveLength(1);
});

test("maintenance retries failed current uploads and expires them after retention", async () => {
  const { db, storage, objects } = await setup();
  const write = objects.write;
  objects.write = async () => {
    throw new Error("upload unavailable");
  };
  await endedItem(db, storage, "retry", "merged", NOW);
  expect(await stepRows(db)).toEqual([{ stdout: "retry out", stderr: "", key: null }]);
  objects.write = write;
  const remove = (key: string) => removeEvidenceFile(db, storage, key);
  await pruneCloseoutLogs({ store: db, storage, now: NOW, remove });
  expect((await stepRows(db))[0]!.key).not.toBeNull();
  expect(objects.objects.size).toBe(1);
  expect(await pruneCloseoutLogs({ store: db, storage, now: NOW + 15 * DAY, remove })).toBe(1);
  expect(await stepRows(db)).toEqual([{ stdout: "", stderr: "", key: null }]);
  expect(objects.objects.size).toBe(0);
});

test("failed retries do not block retention of unrelated logs", async () => {
  const { db, storage, objects } = await setup();
  await endedItem(db, storage, "stored", "merged", NOW - 15 * DAY);
  objects.write = async () => {
    throw new Error("upload unavailable");
  };
  await endedItem(db, storage, "pending", "merged", NOW - 15 * DAY);
  let attempts = 0;
  objects.write = async () => {
    attempts++;
    throw new Error("upload still unavailable");
  };
  const removed: string[] = [];
  const remove = async (key: string) => {
    await removeEvidenceFile(db, storage, key);
    removed.push(key);
  };
  expect(await pruneCloseoutLogs({ store: db, storage, now: NOW, remove })).toBe(2);
  expect(attempts).toBe(1);
  expect(removed).toHaveLength(1);
  expect(objects.objects.size).toBe(0);
  expect(await stepRows(db)).toEqual([
    { stdout: "", stderr: "", key: null },
    { stdout: "", stderr: "", key: null },
  ]);
});

test("maintenance retries every pending batch before expiring logs", async () => {
  const { db, storage, objects } = await setup();
  objects.write = async () => {
    throw new Error("upload unavailable");
  };
  await endedItem(db, storage, "backlog", "merged", NOW - 15 * DAY);
  await db.run(function* (q) {
    const original = (yield* q.one(q.orm.select().from(q.t.closeoutStep)))!;
    yield* q.exec(
      q.orm.insert(q.t.closeoutStep).values(
        Array.from({ length: 100 }, (_, i) => ({
          ...original,
          stepId: `unit-${String(i).padStart(3, "0")}`,
        })),
      ),
    );
  });
  const attempts: string[] = [];
  objects.write = async (_key, bytes) => {
    attempts.push(Buffer.from(bytes).toString());
    throw new Error("upload still unavailable");
  };
  expect(
    await pruneCloseoutLogs({
      store: db,
      storage,
      now: NOW,
      remove: (key) => removeEvidenceFile(db, storage, key),
    }),
  ).toBe(101);
  expect(attempts).toHaveLength(101);
  expect((await stepRows(db)).every((row) => row.stdout === "" && row.key === null)).toBe(true);
});
