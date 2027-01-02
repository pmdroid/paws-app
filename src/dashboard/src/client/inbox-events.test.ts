import { afterEach, expect, test } from "bun:test";
import {
  applyWorkItemEvent,
  beginImplementRun,
  insertQueuedItem,
  recordItemPullRequest,
  recordSessionActivitySteps,
  type Db,
  type MessageAbout,
} from "../../../db";
import { seed } from "../../../../test/pglite-fixtures";
import { tempStore } from "../../../../test/pglite";
import { queriesDuring } from "../../../../test/query-log";
import { parseOverviewResponse } from "../contract";
import { createLiveStatusProvider } from "../live/provider";
import { conversations, isUnread } from "./inbox";

const NOW = 1_700_000_000_000;
const MINUTE = 60_000;
const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close();
});
async function database() {
  const { db, close } = await tempStore();
  open.push(close);
  return db;
}

let posts = 0;
const post = (db: Db, itemId: string, body: string, at: number, about?: MessageAbout) =>
  db.run((q) =>
    recordSessionActivitySteps(q, {
      ...{ itemId, sessionId: "s1", body, about, sourceKey: `post:${++posts}` },
      ...{ kind: "thought", author: about ? undefined : "agent", now: at },
    }),
  );
async function begin(db: Db, id: string) {
  await insertQueuedItem(db, { id, title: id, sessionKey: "s1", now: NOW - 60 * MINUTE });
  await beginImplementRun(db, id, NOW - 59 * MINUTE);
}
async function pull(db: Db, id: string, pullNumber: number, at: number) {
  const pullUrl = `https://github.com/acme/app/pull/${pullNumber}`;
  await recordItemPullRequest(db, { itemId: id, pullNumber, pullUrl, openedAt: at });
  await post(db, id, "The summary", at, "opened");
}
const ask = (db: Db, itemId: string, id: string, at: number) =>
  seed(db, (q) =>
    q.orm.insert(q.t.question).values({
      ...{ id, itemId, sessionId: "s1", kind: "agent", createdAt: at },
      status: "open",
      body: `Which one for ${id}?`,
    }),
  );
async function end(db: Db, id: string, state: "merged" | "completed", now: number) {
  if (state === "merged") await applyWorkItemEvent(db, id, "closeout_accepted", { now });
  await applyWorkItemEvent(db, id, state === "merged" ? "merge_accepted" : "answer_completed", {
    now,
  });
}

async function inbox(db: Db, sessionIds?: string[], now = NOW) {
  const options = { now: () => new Date(now), env: {}, sessionIds };
  const answer: unknown = await createLiveStatusProvider(db, options).overview();
  const parsed = parseOverviewResponse(JSON.parse(JSON.stringify(answer)));
  if (!parsed.ok) throw new Error(parsed.error);
  return conversations(parsed.response);
}
const entry = async (db: Db, id: string) => (await inbox(db)).find((one) => one.id === id);

test("ten messages of an agent at work add no entry", async () => {
  const db = await database();
  await begin(db, "ENG-1");
  for (let n = 0; n < 10; n++) await post(db, "ENG-1", `Update ${n}`, NOW - n * MINUTE);
  expect(await inbox(db)).toEqual([]);
});

test("each event gives one entry with its label, its text and its time, and agent messages change none of it", async () => {
  const db = await database();
  const ids = ["ASK", "FAILED", "PULL", "MERGED", "DONE", "PAUSED", "PAUSED-PULL"];
  for (const id of ids) await begin(db, id);
  await applyWorkItemEvent(db, "ASK", "blocking_question", { now: NOW - 5 * MINUTE });
  await ask(db, "ASK", "q-1", NOW - 5 * MINUTE);
  await applyWorkItemEvent(db, "FAILED", "run_failed", { now: NOW - 4 * MINUTE, reason: "Broke" });
  await pull(db, "PULL", 7, NOW - 7 * MINUTE);
  await pull(db, "MERGED", 8, NOW - 50 * MINUTE);
  await end(db, "MERGED", "merged", NOW - 3 * MINUTE);
  await post(db, "MERGED", "Merged #8 into main", NOW - 3 * MINUTE, "merged");
  await end(db, "DONE", "completed", NOW - 2 * MINUTE);
  await applyWorkItemEvent(db, "PAUSED", "pause", { now: NOW - MINUTE });
  await pull(db, "PAUSED-PULL", 9, NOW - 9 * MINUTE);
  await applyWorkItemEvent(db, "PAUSED-PULL", "pause", { now: NOW - MINUTE });

  const seen = await inbox(db);
  const short = seen.map(({ id, label, preview, age, needs }) => [id, label, preview, age, needs]);
  expect(short).toEqual([
    ["FAILED", "Failed", "Build it · Work stopped · For the person who started it", "4m", true],
    ["ASK", "Question", "Which one for q-1?", "5m", true],
    ["DONE", "Completed", "Completed without a pull request", "2m", false],
    ["MERGED", "Merged", "Merged #8 into main", "3m", false],
    ["PULL", "Pull request", "Pull request #7 is open", "7m", false],
    ["PAUSED-PULL", "Pull request", "Pull request #9 is open", "9m", false],
  ]);
  for (const id of ids) await post(db, id, `A newer update of ${id}`, NOW);
  expect(await inbox(db)).toEqual(seen);
  expect(await inbox(db, [])).toEqual([]);
});

test("after reading, messages, fixes and a ready pull request stay read, and a question, a new pull request and the merge don't", async () => {
  const db = await database();
  await begin(db, "ENG-1");
  await pull(db, "ENG-1", 7, NOW - 7 * MINUTE);
  const read = { "ENG-1": (await entry(db, "ENG-1"))!.events };
  const unread = async () => isUnread(read, (await entry(db, "ENG-1"))!);
  expect(await unread()).toBe(false);

  await post(db, "ENG-1", "I fix the finding", NOW - 6 * MINUTE);
  await applyWorkItemEvent(db, "ENG-1", "turn_ended", { now: NOW - 6 * MINUTE });
  await applyWorkItemEvent(db, "ENG-1", "restart", { now: NOW - 5 * MINUTE });
  await post(db, "ENG-1", "Ready", NOW - 5 * MINUTE, "ready");
  expect(await unread()).toBe(false);

  await ask(db, "ENG-1", "q-1", NOW - 4 * MINUTE);
  expect(await entry(db, "ENG-1")).toMatchObject({ label: "Question", needs: true });
  expect(await unread()).toBe(true);
  read["ENG-1"] = (await entry(db, "ENG-1"))!.events;
  await seed(db, (q) => q.orm.update(q.t.question).set({ status: "answered" }));
  expect(await entry(db, "ENG-1")).toMatchObject({ label: "Pull request", needs: false });
  expect(await unread()).toBe(false);
  await ask(db, "ENG-1", "q-2", NOW - 3 * MINUTE);
  expect(await unread()).toBe(true);
  await seed(db, (q) => q.orm.update(q.t.question).set({ status: "answered" }));

  await pull(db, "ENG-1", 8, NOW - 2 * MINUTE);
  expect(await unread()).toBe(true);
  read["ENG-1"] = (await entry(db, "ENG-1"))!.events;
  await end(db, "ENG-1", "merged", NOW - MINUTE);
  expect(await entry(db, "ENG-1")).toMatchObject({ label: "Merged", age: "1m" });
  expect(await unread()).toBe(true);
});

test("an answered question without a pull request takes the issue out of the inbox", async () => {
  const db = await database();
  await begin(db, "ENG-1");
  await ask(db, "ENG-1", "q-1", NOW - 4 * MINUTE);
  expect(await entry(db, "ENG-1")).toMatchObject({ needs: true });
  await seed(db, (q) => q.orm.update(q.t.question).set({ status: "answered" }));
  expect(await inbox(db)).toEqual([]);
});

test("200 issues take as many queries as two", async () => {
  const db = await database();
  const add = async (from: number, to: number) => {
    for (let n = from; n < to; n++) {
      await begin(db, `ENG-${n}`);
      await pull(db, `ENG-${n}`, n + 1, NOW - MINUTE);
    }
  };
  const cost = async () => (await queriesDuring(db, () => inbox(db))).length;
  await add(0, 2);
  const two = await cost();
  await add(2, 200);
  expect(await inbox(db)).toHaveLength(200);
  expect(await cost()).toBe(two);
});
