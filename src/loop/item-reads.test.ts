import { expect, test } from "bun:test";
import { FakeClock } from "../core";
import { JobLoop, OutboxDispatcher, type Db, type Q, type Steps } from "../db";
import { Orchestrator } from "./index";
import { recoverStalledCloseout } from "./closeout-stall";
import { tempHome } from "../../test/helpers";
import { seed } from "../../test/pglite-fixtures";
import { tempStore } from "../../test/pglite";
import { workspaceAdmission } from "../../test/fake-workspace";

type Reads = { statements: number; rows: number };

function counted(q: Q, reads: Reads): Q {
  return {
    orm: q.orm,
    t: q.t,
    *all<R>(query: PromiseLike<R[]>): Steps<R[]> {
      const rows = yield* q.all(query);
      reads.statements++;
      reads.rows += rows.length;
      return rows;
    },
    *one<R>(query: PromiseLike<R[]>): Steps<R | undefined> {
      const row = yield* q.one(query);
      reads.statements++;
      if (row !== undefined) reads.rows++;
      return row;
    },
    *exec(query: PromiseLike<unknown>): Steps<void> {
      reads.statements++;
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

const item =
  (id: string, delegation: string, state: string, session: string | null = null) =>
  (q: Q) =>
    q.orm.insert(q.t.workItem).values({
      id,
      delegationId: delegation,
      linearIssueId: id,
      linearIdentifier: id,
      title: id,
      state,
      branchName: `paws/${id}`,
      position: 0,
      createdAt: 1000,
      sessionKey: session,
    });

function history(count: number) {
  return Array.from({ length: count }, (_, index) => {
    const id = `old-${index}`;
    return [
      item(id, `old-${index}`, "merged"),
      (q: Q) => q.orm.insert(q.t.linearConversation).values({ itemId: id, blocked: 0 }),
      (q: Q) =>
        q.orm.insert(q.t.job).values({
          queue: "run.reverify",
          jobKey: `closeout-stall:${id}:head`,
          status: "done",
          runAt: 1000,
          createdAt: 1000,
        }),
      (q: Q) =>
        q.orm.insert(q.t.closeoutProgress).values({
          id: `progress-${id}`,
          itemId: id,
          taskId: id,
          base: "base",
          head: "head",
          policyDigest: "digest",
          startedAt: 1000,
          updatedAt: 1000,
        }),
    ];
  }).flat();
}

async function measure(
  count: number,
  read: (orchestrator: Orchestrator, db: Db) => Promise<unknown>,
): Promise<Reads> {
  const { db, close } = await tempStore();
  const reads: Reads = { statements: 0, rows: 0 };
  const clock = new FakeClock(1_000);
  const store = counting(db, reads);
  const orchestrator = new Orchestrator({
    store,
    admission: workspaceAdmission(db),
    jobs: new JobLoop(db, clock),
    outbox: new OutboxDispatcher(db, clock),
    clock,
    pawsRoot: tempHome(),
    scheduling: async () => ({}),
  });
  try {
    await seed(
      db,
      item("lead", "current", "merged"),
      item("next", "current", "queued"),
      item("checking", "checking", "verifying", "checking-session"),
      ...history(count),
    );
    reads.statements = 0;
    reads.rows = 0;
    await read(orchestrator, store);
    return { ...reads };
  } finally {
    await close();
  }
}

test("listing items costs the same statements for 2 and 20 stored items", async () => {
  const read = (orchestrator: Orchestrator) => orchestrator.interruptLinearSession("none");
  const few = await measure(2, read);
  expect((await measure(20, read)).statements).toBe(few.statements);
});

test("dependency handoff reads only the item's own delegation", async () => {
  const read = (orchestrator: Orchestrator) => orchestrator.dependencyHandoff("next");
  const few = await measure(2, read);
  expect(await measure(20, read)).toEqual(few);
});

test("shutdown's cleanup check reads only blocked conversations", async () => {
  const read = (orchestrator: Orchestrator) => orchestrator.shutdown();
  const few = await measure(2, read);
  expect(await measure(20, read)).toEqual(few);
});

test("the Closeout stall check reads only verifying items' jobs and progress", async () => {
  const read = (_: Orchestrator, db: Db) =>
    recoverStalledCloseout(db, {
      now: 1_000,
      cancel: async () => {},
      journal: () => {},
      checksActivity: () => ({ since: 1_000, running: true }),
    });
  const few = await measure(2, read);
  expect(await measure(20, read)).toEqual(few);
});
