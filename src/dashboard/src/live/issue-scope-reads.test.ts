import * as fs from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  appendCloseoutOutput,
  applyWorkItemEvent,
  beginImplementRun,
  enqueueJob,
  enqueueOutbox,
  enterMergeQueue,
  finishCloseoutProgress,
  insertQueuedItem,
  recordCiRound,
  upsertCloseoutStep,
  type Db,
  type Q,
  type Steps,
} from "../../../db";
import { createLiveStatusProvider } from "./provider";
import { tempStore } from "../../../../test/pglite";

const NOW = 1_700_000_000_000;
const BASE = "d".repeat(40);
const HEAD = "c".repeat(40);

const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

type Reads = Map<string, { statements: number; rows: number }>;

function tableOf(query: unknown): string {
  const text = (query as { toSQL?: () => { sql: string } }).toSQL?.().sql ?? "";
  return /\bfrom "([a-z_]+)"/.exec(text)?.[1] ?? "other";
}

function note(reads: Reads, query: unknown, rows: number) {
  const table = tableOf(query);
  const entry = reads.get(table) ?? { statements: 0, rows: 0 };
  reads.set(table, { statements: entry.statements + 1, rows: entry.rows + rows });
}

function counted(q: Q, reads: Reads): Q {
  return {
    orm: q.orm,
    t: q.t,
    *all<R>(query: PromiseLike<R[]>): Steps<R[]> {
      const rows = yield* q.all(query);
      note(reads, query, rows.length);
      return rows;
    },
    *one<R>(query: PromiseLike<R[]>): Steps<R | undefined> {
      const row = yield* q.one(query);
      note(reads, query, row === undefined ? 0 : 1);
      return row;
    },
    *exec(query: PromiseLike<unknown>): Steps<void> {
      yield* q.exec(query);
    },
    transaction: (body) => q.transaction((inner) => body(counted(inner, reads))),
  };
}

function counting(db: Db, reads: Reads): Db {
  return new Proxy(db, {
    get(target, property) {
      if (property === "run" || property === "transaction")
        return (body: (q: Q) => Steps<unknown>) => target[property]((q) => body(counted(q, reads)));
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function item(db: Db, id: string): Promise<string> {
  await insertQueuedItem(db, { id, sessionKey: `s-${id}`, now: NOW });
  const { run } = await beginImplementRun(db, id, NOW);
  await enterMergeQueue(db, id, { phase: "merge_queue", baseSha: BASE, wipCommit: HEAD });
  await enqueueJob(db, {
    queue: "github.merge",
    jobKey: `merge:${id}:${HEAD}`,
    payload: { itemId: id, head: HEAD },
    now: NOW,
  });
  const identity = {
    taskId: id,
    base: BASE,
    head: HEAD,
    policyDigest: "sha256:p",
    policyPath: null,
  };
  await upsertCloseoutStep(
    db,
    id,
    identity,
    {
      id: "unit",
      kind: "command",
      state: "failed",
      command: "bun test",
      detail: null,
      attempt: 1,
      timeoutSeconds: null,
      startedAt: NOW,
      finishedAt: NOW,
      exitCode: 1,
      timedOut: false,
      timeoutReason: null,
      truncated: false,
      logPath: null,
      evidencePath: null,
      findings: null,
      ordinal: 0,
    },
    NOW,
  );
  await appendCloseoutOutput(db, id, identity, "unit", "stdout", `${id} out`, false, NOW);
  await finishCloseoutProgress(db, id, identity, "rejected", NOW);
  await recordCiRound(db, {
    itemId: id,
    head: HEAD,
    runId: null,
    next: "asked",
    fix: null,
    fixLimit: 3,
    recordedAt: NOW,
    checks: [
      {
        name: "test",
        state: "failed",
        url: null,
        startedAt: null,
        completedAt: null,
        logTail: `${id} ci log`,
        logSource: "actions",
      },
    ],
  });
  await enqueueOutbox(db, {
    target: "linear",
    op: "activity",
    idempotencyKey: `${run.id}:thought`,
    orderingKey: `s-${id}`,
    payload: { kind: "thought", body: `Working on ${id}.` },
    now: NOW,
  });
  return run.id;
}

async function world(unrelated: number, finished = false): Promise<Db> {
  const { db, close } = await tempStore();
  open.push(close);
  await item(db, "ENG-1");
  for (let index = 0; index < unrelated; index += 1) {
    const id = `ENG-${100 + index}`;
    await item(db, id);
    if (finished) await applyWorkItemEvent(db, id, "cancel");
  }
  return db;
}

async function readsDuring(
  unrelated: number,
  read: (db: Db) => Promise<unknown>,
  finished = false,
) {
  const reads: Reads = new Map();
  await read(counting(await world(unrelated, finished), reads));
  return reads;
}

function provider(db: Db, pawsHome?: string, now = NOW + 5_000) {
  return createLiveStatusProvider(db, {
    now: () => new Date(now),
    env: {},
    ...(pawsHome === undefined ? {} : { pawsHome }),
  });
}

describe("issue scope reads", () => {
  test("the issue page reads jobs and runs of its own issue only, and runs once", async () => {
    const read = async (db: Db) => {
      const detail = await provider(db).issue("ENG-1");
      expect(detail?.runs.map((run) => run.itemId)).toEqual(["ENG-1"]);
      expect(detail?.mergeQueue.map((entry) => entry.itemId)).toEqual(["ENG-1"]);
    };
    const few = await readsDuring(2, read);
    const many = await readsDuring(20, read);
    for (const table of ["job", "run"]) expect(many.get(table)).toEqual(few.get(table)!);
    expect(few.get("run")?.statements).toBe(1);
  });

  test("the issue page reads nothing that grows with unrelated items but work items", async () => {
    const home = mkdtempSync(join(tmpdir(), "paws-scope-"));
    const read = async (db: Db) => {
      const detail = await provider(db, home).issue("ENG-1");
      expect(detail?.verdicts.map((verdict) => verdict.itemId)).toEqual(["ENG-1"]);
      expect(detail?.verdicts[0]?.attempts?.length).toBe(1);
      expect(detail?.ciRounds.map((round) => round.itemId)).toEqual(["ENG-1"]);
      expect(detail?.runs[0]?.activity.map((line) => line.text)).toContain("Working on ENG-1.");
    };
    try {
      const few = await readsDuring(2, read);
      const many = await readsDuring(20, read);
      few.delete("work_item");
      many.delete("work_item");
      expect(Object.fromEntries(many)).toEqual(Object.fromEntries(few));
      expect(few.get("outbox")?.rows).toBe(1);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("the issue list reads jobs and runs of the listed items once", async () => {
    const later = Date.now() + 2 * 86_400_000;
    const read = async (db: Db) =>
      expect((await provider(db, undefined, later).issues()).issues).toHaveLength(1);
    const few = await readsDuring(0, read, true);
    const many = await readsDuring(20, read, true);
    for (const table of ["job", "run"]) expect(many.get(table)).toEqual(few.get(table)!);
    expect(few.get("run")).toEqual({ statements: 1, rows: 1 });
  });

  test("a check log reads nothing that grows with unrelated items but work items", async () => {
    const read = async (db: Db) => {
      expect(await provider(db).checkLog({ itemId: "ENG-1", attempt: 1, checkId: "unit" })).toEqual(
        { stdout: "ENG-1 out", stderr: "" },
      );
      expect(
        await provider(db).checkLog({ itemId: "ENG-1", attempt: 1, checkId: "1", ci: true }),
      ).toEqual({ stdout: "ENG-1 ci log", stderr: "" });
    };
    const few = await readsDuring(2, read);
    const many = await readsDuring(20, read);
    few.delete("work_item");
    many.delete("work_item");
    expect(Object.fromEntries(many)).toEqual(Object.fromEntries(few));
    for (const table of ["run", "evidence", "question"]) expect(few.has(table)).toBe(false);
  });

  test("only the issue page reads a run's legacy agent profile file", async () => {
    const db = await world(2);
    const home = mkdtempSync(join(tmpdir(), "paws-profile-"));
    const runId = (await provider(db).issue("ENG-1"))!.runs[0]!.id;
    fs.mkdirSync(join(home, "runs", runId), { recursive: true });
    fs.writeFileSync(
      join(home, "runs", runId, "agent-profile.json"),
      JSON.stringify({ profiles: { reviewer: { agent: "codex" } } }),
    );
    const readFile = spyOn(fs, "readFileSync");
    const profileReads = () =>
      readFile.mock.calls.filter(([path]) => String(path).endsWith("agent-profile.json")).length;
    try {
      await provider(db, home).issues();
      expect(profileReads()).toBe(0);
      expect((await provider(db, home).issue("ENG-1"))?.runs[0]?.reviewer).toBe("Codex");
      expect(profileReads()).toBe(1);
    } finally {
      readFile.mockRestore();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
