import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  applyWorkItemEvent,
  emitSessionMirrorEventSteps,
  openPostgres,
  postgresDb,
  type Db,
} from "../src/db";
import { IssueSourceRateLimit } from "../src/core";
import { seed } from "./pglite-fixtures";
import { serverPostgres, tempStore } from "./pglite";
import { postgres } from "./postgres-races";
import { answerQuestionPg, askPg } from "./questions";
import { SAYS, statusWorld, type StatusWorld } from "./status-world";

const MINUTE = 60_000;
const DONE = { ...SAYS, means: "done", outcome: "merged", line: "Merged" } as const;
let store: { db: Db; close(): Promise<void> };
let db: Db;
let w: StatusWorld;
beforeEach(async () => {
  store = await tempStore();
  db = store.db;
  w = await statusWorld(db);
});
afterEach(() => store.close());

/* Why: The fake mirror, but each status gets this answer. The rest goes through. */
function answerStatuses(answer: (told: number) => void | "not_started" | Promise<void>) {
  const { deliver } = w.provider.sessionMirror;
  w.provider.sessionMirror.deliver = async (event, options) => {
    await deliver(event, options);
    return event.kind === "status" ? answer(w.sent().length) : undefined;
  };
}

async function change(status: Partial<typeof SAYS>) {
  w.says.set("one", { ...SAYS, ...status });
  await w.look.all();
  await w.mirror.deliver();
}

describe("a status that fails", () => {
  test("is tried every ten minutes with the newest words, and holds up no question, answer or end", async () => {
    answerStatuses(() => {
      throw new Error("The tracker refuses every status");
    });
    const item = await w.work("one");
    const target = { itemId: "one", runId: null, sessionId: item.sessionId };
    const { question } = await askPg(db, target, "agent", "Blue?", { now: w.at.now });
    const passed: string[] = [];
    for (let minute = 1; minute <= 60; minute++) {
      w.at.now += MINUTE;
      if (minute === 20)
        await answerQuestionPg(db, question.id, {
          ...{ answer: "Yes", answeredBy: "paws:user-2", now: w.at.now },
        });
      if (minute === 40) await applyWorkItemEvent(db, "one", "cancel");
      w.says.set("one", { ...SAYS, line: `${minute} of 60 tests passed` });
      await w.look.all();
      await w.mirror.deliver();
      const kinds = w.kinds().filter((kind) => kind !== "status" && kind !== "session_started");
      if (kinds.length > passed.length) passed.push(`${kinds.at(-1)} in minute ${minute}`);
    }
    expect(passed).toEqual([
      "question_opened in minute 1",
      "question_answered in minute 20",
      "session_ended in minute 40",
    ]);
    expect(w.lines()).toEqual([
      SAYS.line,
      ...[10, 20, 30, 40, 50, 60].map((minute) => `${minute} of 60 tests passed`),
    ]);
  });

  test("is given up a day after the end", async () => {
    answerStatuses(() => {
      throw new Error("The tracker refuses every status");
    });
    await w.work("one");
    await applyWorkItemEvent(db, "one", "cancel");
    /* Why: Its run ends with it, which the workflows do in a real Paws. */
    await seed(db, (q) =>
      q.orm.update(q.t.workflowRun).set({ closed: "stopped", endedAt: Date.now() }),
    );
    w.at.now = Date.now() + 23 * 60 * MINUTE;
    await w.mirror.deliver();
    expect(await w.waiting()).toHaveLength(1);
    w.at.now += 2 * 60 * MINUTE;
    await w.mirror.deliver();
    expect(await w.waiting()).toEqual([]);
    const tries = w.sent().length;
    w.at.now += MINUTE;
    await w.look.all();
    await w.mirror.deliver();
    expect(w.sent()).toHaveLength(tries);
  });

  test("waits for its turn while a question goes out during a slow send", async () => {
    const begun = Promise.withResolvers<void>();
    const end = Promise.withResolvers<void>();
    answerStatuses(async () => {
      begun.resolve();
      await end.promise;
    });
    const work = w.work("one");
    await begun.promise;
    await db.transaction((q) =>
      emitSessionMirrorEventSteps(q, {
        ...{ itemId: "one", kind: "thought", eventId: "t", payload: { body: "Hello" } },
        now: w.at.now,
      }),
    );
    const other = await w.server();
    await other.mirror.deliver();
    expect(w.kinds()).toEqual(["session_started", "status", "thought"]);
    end.resolve();
    await work;
  });
});

describe("the end of the work", () => {
  const close = () =>
    db.transaction(function* (q) {
      const said = { itemId: "one", now: w.at.now };
      yield* emitSessionMirrorEventSteps(q, {
        ...{ ...said, kind: "response", eventId: "closing", payload: { body: "Merged #7." } },
      });
      yield* emitSessionMirrorEventSteps(q, { ...said, kind: "session_ended", eventId: "end" });
    });

  const saved = async () => (await w.events()).map(({ kind }) => kind);

  test("saves the final status, then the closing answer, then the end", async () => {
    await w.work("one");
    const before = (await saved()).length;
    w.says.set("one", DONE);
    await close();
    expect((await saved()).slice(before)).toEqual(["status", "response", "session_ended"]);
    await w.mirror.deliver();
    expect(w.lines()).toEqual([SAYS.line, "Merged"]);
  });

  test("does not wait for a final status that fails", async () => {
    await w.work("one");
    const shown = w.kinds().length;
    answerStatuses(() => {
      throw new Error("The tracker refuses every status");
    });
    w.says.set("one", DONE);
    await close();
    await w.mirror.deliver();
    expect(w.kinds().slice(shown).toSorted()).toEqual(["response", "session_ended", "status"]);
    expect(await w.waiting()).toHaveLength(1);
  });

  test("leaves an answer in the middle of the work alone", async () => {
    await w.work("one");
    await db.transaction((q) =>
      emitSessionMirrorEventSteps(q, {
        ...{ itemId: "one", kind: "response", eventId: "r", now: w.at.now },
        payload: { body: "Here is the plan.", interim: true },
      }),
    );
    expect(await w.waiting()).toEqual([]);
  });
});

describe("a send without an answer", () => {
  test("is followed by the newest status, and the last one goes out twice", async () => {
    answerStatuses((told) => {
      if (told === 1) throw new Error("The answer was lost");
    });
    await w.work("one");
    w.at.now += 10 * MINUTE;
    await change({ line: "5 of 9 tests passed" });
    w.at.now += MINUTE;
    await change(DONE);
    for (let minute = 0; minute < 5; minute++) {
      w.at.now += MINUTE;
      await w.look.all();
      await w.mirror.deliver();
    }
    expect(w.lines()).toEqual([SAYS.line, "5 of 9 tests passed", "Merged", "Merged"]);
    const ids = w.sent().map(({ eventId }) => eventId);
    expect(new Set(ids).size).toBe(4);
  });

  test("counts also when the server stopped in the middle", async () => {
    const stops = Promise.withResolvers<void>();
    const begun = Promise.withResolvers<void>();
    answerStatuses((told) => {
      begun.resolve();
      return told === 1 ? stops.promise : undefined;
    });
    const stopped = w.work("one");
    await begun.promise;
    w.says.set("one", DONE);
    w.at.now += 3 * MINUTE;
    const next = await w.server();
    await next.mirror.deliver();
    w.at.now += MINUTE;
    await next.mirror.deliver();
    expect(w.lines()).toEqual([SAYS.line, "Merged", "Merged"]);
    stops.resolve();
    await stopped;
    w.at.now += MINUTE;
    await next.mirror.deliver();
    expect(w.lines()).toHaveLength(3);
  });

  test("is not one that the tracker refused before it read it", async () => {
    answerStatuses((told) => {
      if (told === 1) throw new IssueSourceRateLimit(1);
    });
    await w.work("one");
    w.at.now += 10 * MINUTE;
    await change(DONE);
    w.at.now += MINUTE;
    await w.look.all();
    await w.mirror.deliver();
    expect(w.lines()).toEqual([SAYS.line, "Merged"]);
  });
});

test.skipIf(!postgres)("two servers on two connections send each status once", async () => {
  const server = await serverPostgres(postgres!);
  const pool = openPostgres(server.url);
  try {
    w = await statusWorld(server.store);
    const other = await w.server(undefined, postgresDb(pool));
    await w.work("one");
    for (let round = 1; round <= 20; round++) {
      w.at.now += 3 * MINUTE;
      w.says.set("one", { ...SAYS, line: `${round} of 20 tests passed` });
      await Promise.all([w.look.all(), other.look.all()]);
      await Promise.all([w.mirror.deliver(), other.mirror.deliver()]);
      expect(w.sent()).toHaveLength(round + 1);
    }
    expect(new Set(w.sent().map(({ eventId }) => eventId)).size).toBe(21);
  } finally {
    await pool.$client.close();
    await server.close();
  }
});

describe("who gets a status", () => {
  test("two servers send one status", async () => {
    await w.work("one");
    const other = await w.server();
    w.says.set("one", { ...SAYS, means: "waiting" });
    await w.change("one");
    await Promise.all([w.look.due(), other.look.due(), w.look.all(), other.look.all()]);
    expect(await w.waiting()).toHaveLength(1);
    await Promise.all([w.mirror.deliver(), other.mirror.deliver()]);
    expect(w.sent()).toHaveLength(2);
  });

  test("a session that hasn't started there got none, and one that starts again gets it again", async () => {
    let session = false;
    answerStatuses(() => (session ? undefined : "not_started"));
    const item = await w.work("one");
    expect(await w.remembered()).toMatchObject([{ sentAt: null, unclear: false }]);
    session = true;
    const started = (eventId: string) =>
      db.transaction((q) =>
        emitSessionMirrorEventSteps(q, {
          ...{ itemId: item.id, kind: "session_started", eventId, payload: {}, now: w.at.now },
        }),
      );
    w.at.now += 10 * MINUTE;
    await w.mirror.deliver();
    expect(w.sent()).toHaveLength(2);
    await started("again");
    await w.mirror.deliver();
    expect(w.sent()).toHaveLength(3);
    expect(w.sent().at(-1)).toMatchObject({ status: SAYS });
  });

  test("a change during the send goes out after it", async () => {
    answerStatuses(async (told) => {
      if (told === 1) w.says.set("one", { ...SAYS, means: "waiting" });
    });
    await w.work("one");
    expect(w.sent().map(({ status }) => status.means)).toEqual(["working", "waiting"]);
  });
});
