import { placeAllWorkSteps, placeWork } from "./place-work";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import {
  getWorkItem,
  insertIssueVmSteps,
  putWorkspaceUser,
  recordWaitSteps,
  type Db,
  type Q,
  type Steps,
} from "../src/db";
import { createStatusLook } from "../src/outside-status";
import { rows, tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { askPg } from "./questions";
import { SAYS, statusWorld, type StatusWorld } from "./status-world";

const MINUTE = 60_000;
let store: { db: Db; close(): Promise<void> };
let db: Db;
let w: StatusWorld;
beforeEach(async () => {
  store = await tempStore();
  db = store.db;
  w = await statusWorld(db);
});
afterEach(() => store.close());

describe("the number of a piece of work", () => {
  async function raises(change: () => Promise<unknown>) {
    const before = await w.mark("one");
    await change();
    return (await w.mark("one")) - before;
  }
  const write = (...inserts: ((q: Q) => PromiseLike<unknown>)[]) => seed(db, ...inserts);

  test("rises once with each change that can show, in its own transaction", async () => {
    const item = await w.work("one");
    const member = await putWorkspaceUser(db, {
      ...{ id: "pat", linearUserId: "linear-pat", name: "Pat", email: "pat@example.invalid" },
    });
    const words = { definition: {}, input: {}, content: "c", trigger: "t", subject: "s" };
    const execution = {
      ...{ id: "e", workspaceId: "ws", kind: "step", key: "step:e", number: 1, input: {} },
      ...{ changes: false, limitMs: 1, state: "waiting" as const, createdAt: 1 },
    };
    const changes: [string, () => Promise<unknown>][] = [
      ["the work", () => w.change("one")],
      [
        "a question",
        () =>
          askPg(db, { itemId: "one", runId: null, sessionId: item.sessionId }, "agent", "Blue?", {
            now: 1,
          }),
      ],
      [
        "a wait",
        () => db.transaction((q) => recordWaitSteps(q, { itemId: "one", reason: "ci" }, 1)),
      ],
      [
        "a run and its steps",
        () =>
          write(
            /* Why: Work has only one open run, and the first one came with it. */
            (q) => q.orm.delete(q.t.workflowRun),
            (q) => q.orm.insert(q.t.execution).values(execution),
            (q) =>
              q.orm.insert(q.t.workflowRun).values({
                ...{ ...words, id: "r", workspaceId: "ws", workflow: "ship", version: 1 },
                ...{ itemId: "one", state: "running", createdAt: 1, updatedAt: 1 },
              }),
            (q) =>
              q.orm
                .insert(q.t.workflowStep)
                .values({ runId: "r", name: "a", state: "ready", executionId: "e" }),
          ),
      ],
      ["a step", () => write((q) => q.orm.update(q.t.workflowStep).set({ state: "running" }))],
      [
        "an execution",
        () =>
          write((q) =>
            q.orm.update(q.t.execution).set({ state: "working" }).where(eq(q.t.execution.id, "e")),
          ),
      ],
      [
        "what a step says",
        () =>
          write((q) =>
            q.orm.insert(q.t.workflowStepSaid).values({
              ...{ runId: "r", step: "a", executionId: "e", state: "s", means: "working" },
              ...{ facts: {}, line: "1 of 2", since: 1, saidAt: 1 },
            }),
          ),
      ],
      [
        "what it says next",
        () => write((q) => q.orm.update(q.t.workflowStepSaid).set({ line: "2 of 2" })),
      ],
      [
        "its VM",
        () =>
          db.transaction((q) =>
            insertIssueVmSteps(q, {
              ...{ workspaceId: "ws", memberUserId: member, itemId: "one" },
              ...{ provider: "boat", now: 1 },
            }),
          ),
      ],
      ["a stage of its VM", () => write((q) => q.orm.update(q.t.issueVm).set({ packagesAt: 2 }))],
    ];
    const raised: [string, number][] = [];
    for (const [name, change] of changes) raised.push([name, await raises(change)]);
    expect(raised).toEqual(changes.map(([name]) => [name, 1]));

    expect(
      await raises(() =>
        write(
          (q) => q.orm.update(q.t.workflowStepSaid).set({ saidAt: 2 }),
          (q) => q.orm.update(q.t.execution).set({ looksAt: 2 }),
          (q) => q.orm.update(q.t.workItem).set({ title: "Another title" }),
          (q) => q.orm.update(q.t.issueVm).set({ answersSince: 3 }),
        ),
      ),
    ).toBe(0);
  });

  test("goes back with a change that is undone", async () => {
    await w.work("one");
    const undone = () =>
      db.transaction(function* (q) {
        yield* placeAllWorkSteps(q, "paused");
        throw new Error("undone");
      });
    expect(await raises(() => undone().catch(() => {}))).toBe(0);
  });

  test("lets the next look come at once, and not one that runs", async () => {
    const later = Date.now() + 60 * MINUTE;
    const look = { queue: "status.look", payload: {}, maxAttempts: 3, createdAt: 1, priority: 0 };
    await write((q) =>
      q.orm.insert(q.t.job).values([
        { ...look, jobKey: "status.look", status: "pending", runAt: later },
        { ...look, jobKey: "status.look.all", status: "pending", runAt: later },
      ]),
    );
    await w.work("one");
    const at = new Map(
      (
        await rows<{ job_key: string; run_at: number }>(db, sql`SELECT job_key, run_at FROM job`)
      ).map((row) => [row.job_key, Number(row.run_at)]),
    );
    expect(at.get("status.look")!).toBeLessThan(later);
    expect(at.get("status.look.all")).toBe(later);
  });
});

describe("a look", () => {
  test("tells of another meaning, step, outcome or person at once", async () => {
    await w.work("one");
    expect(w.sent()).toHaveLength(1);
    const changes = [
      { ...SAYS, means: "person", who: "starter" },
      { ...SAYS, means: "person", who: "admin" },
      { ...SAYS, step: "closeout" },
      { ...SAYS, steps: [{ ...SAYS.steps[0]!, means: "waiting" }] },
      { ...SAYS, outcome: "merged", means: "done" },
    ] as const;
    for (const [index, status] of changes.entries()) {
      w.says.set("one", status);
      await w.look.all();
      await w.mirror.deliver();
      expect(w.sent()).toHaveLength(index + 2);
      expect(w.sent().at(-1)).toMatchObject({ status });
    }
  });

  test("keeps a changed number until two minutes after the last send, also over a restart", async () => {
    await w.work("one");
    w.at.now += MINUTE;
    w.says.set("one", { ...SAYS, line: "2 of 9 tests passed" });
    await w.look.all();
    await w.mirror.deliver();
    w.says.set("one", { ...SAYS, line: "3 of 9 tests passed" });
    await w.look.all();
    const next = await w.server();
    w.at.now += MINUTE - 1;
    await next.mirror.deliver();
    expect(w.lines()).toEqual(["1 of 9 tests passed"]);
    expect(await w.waiting()).toMatchObject([{ payload: "{}" }]);
    w.at.now += 1;
    await next.mirror.deliver();
    expect(w.lines()).toEqual(["1 of 9 tests passed", "3 of 9 tests passed"]);
    await w.look.all();
    expect(await w.waiting()).toEqual([]);
  });

  test("sends nothing when the work is back at what the place has", async () => {
    await w.work("one");
    w.says.set("one", { ...SAYS, means: "waiting" });
    await w.look.all();
    w.says.set("one", SAYS);
    await w.mirror.deliver();
    expect(w.sent()).toHaveLength(1);
    expect(await w.waiting()).toEqual([]);
  });

  test("looks again at a change that came while it looked", async () => {
    await w.work("one");
    let came = false;
    const look = createStatusLook({
      ...{ db, now: w.now, places: w.mirror.statusPlaces },
      *statuses(_q, asks): Steps<Map<string, typeof SAYS>> {
        yield* [];
        const before = w.says.get("one")!;
        /* Why: The look has read the work, and the change commits before the look does. */
        if (!came) changed = w.change("one").then(() => void w.says.set("one", next));
        came = true;
        return new Map([...asks.keys()].map((id) => [id, before]));
      },
    });
    let changed: Promise<unknown> = Promise.resolve();
    const next = { ...SAYS, means: "person", who: "starter" } as const;
    w.says.set("one", { ...SAYS, means: "waiting" });
    await seed(db, (q) => q.orm.update(q.t.statusChange).set({ looked: 0 }));
    await look.due();
    await changed;
    await w.tell();
    expect(w.sent().at(-1)).toMatchObject({ status: next });
  });

  test("finds a change that no number tells of within a minute", async () => {
    await w.work("one");
    const next = { ...SAYS, means: "unknown" } as const;
    w.says.set("one", next);
    await w.tell();
    expect(w.sent()).toHaveLength(1);
    await w.look.all();
    await w.mirror.deliver();
    expect(w.sent().at(-1)).toMatchObject({ status: next });
    const [sent] = await w.remembered();
    expect(sent!.number).toBe(await w.mark("one"));
  });

  test("goes on with the other work when one can't be read", async () => {
    await w.work("one");
    await w.work("two");
    const look = createStatusLook({
      ...{ db, now: w.now, places: w.mirror.statusPlaces },
      *statuses(_q, asks): Steps<Map<string, typeof SAYS>> {
        yield* [];
        if (asks.has("one")) throw new Error("This work can't be read");
        return new Map([["two", { ...SAYS, means: "waiting" }]]);
      },
    });
    w.says.set("two", { ...SAYS, means: "waiting" });
    await w.change("one");
    await w.change("two");
    await look.due();
    await w.mirror.deliver();
    expect(w.sent().at(-1)).toMatchObject({ itemId: "two", status: { means: "waiting" } });
  });

  test("leaves work alone that ended more than a day ago", async () => {
    const item = await w.work("one");
    await seed(db, (q) =>
      q.orm
        .update(q.t.workflowRun)
        .set({ state: "done", endedAt: w.at.now })
        .where(eq(q.t.workflowRun.itemId, item.id)),
    );
    await placeWork(db, item.id, "merged", { createdAt: w.at.now });
    expect((await getWorkItem(db, "one"))!.state).toBe("merged");
    await w.look.due();
    w.says.set("one", { ...SAYS, means: "done" });
    w.at.now += 24 * 60 * MINUTE;
    await w.look.all();
    expect(await w.waiting()).toEqual([]);
  });
});
