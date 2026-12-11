import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { enqueueOutbox, enqueueOutboxOnceSteps, listOutbox, type Db } from "../db";
import { openQuestionSteps } from "../questions";
import { WAIT_KEEPALIVE_MS } from "../scheduler";
import { insertWorkItemSteps } from "../../test/pglite-fixtures";
import { tempStore } from "../../test/pglite";
import { AFTER_PULL_REQUEST_RESPONSE, canReportProgressSteps } from "./activity-policy";
import { StatusLines, statusLineSteps, type StatusWait } from "./status-lines";

const ITEM = "ITEM1";
const SESSION = "ses-1";
const HEAD = "de8345e0123456789";
const OTHER = "ffb270d0123456789";
const CI = "Flux e2e / platform is still running.";

let db: Db;
let close: () => Promise<void>;
let now = 1_000_000;
let ticks: (() => void)[] = [];
let posts: Promise<boolean>[] = [];
let lines: StatusLines;
let intervals: ReturnType<typeof spyOn>;

beforeEach(async () => {
  ({ db, close } = await tempStore());
  ticks = [];
  posts = [];
  const interval = globalThis.setInterval;
  intervals = spyOn(globalThis, "setInterval").mockImplementation(((
    handler: () => void,
    delay?: number,
  ) => {
    if (delay === WAIT_KEEPALIVE_MS) ticks.push(handler);
    return interval(handler, delay);
  }) as typeof setInterval);
  lines = new StatusLines(
    () => now,
    (itemId, wait, since) => {
      const post = db.transaction(function* (q) {
        const line = yield* statusLineSteps(q, itemId, wait, since, now);
        if (typeof line === "object")
          yield* enqueueOutboxOnceSteps(q, {
            target: "linear",
            op: "activity",
            orderingKey: SESSION,
            idempotencyKey: line.key,
            delivery: "ordered",
            payload: { sessionId: SESSION, itemId, kind: "response", body: line.body },
          });
        return line !== "end";
      });
      posts.push(post);
      return post;
    },
  );
  await db.run(function* (q) {
    yield* insertWorkItemSteps(q, ITEM);
  });
  await item({ state: "verifying", sessionKey: SESSION });
});

afterEach(async () => {
  intervals.mockRestore();
  lines.close();
  await close();
});

function item(values: { state?: string; sessionKey?: string; cancelRequested?: number }) {
  return db.run((q) => q.exec(q.orm.update(q.t.workItem).set(values)));
}

function respond(): Promise<number> {
  return enqueueOutbox(db, {
    target: "linear",
    op: "activity",
    orderingKey: SESSION,
    idempotencyKey: `pull-request-ready:${ITEM}:0`,
    delivery: "ordered",
    payload: { sessionId: SESSION, kind: "response", body: "Opened #42." },
  });
}

async function elapse(minutes = 25): Promise<boolean | undefined> {
  now += minutes * 60_000;
  const before = posts.length;
  ticks.at(-1)?.();
  return posts.length > before ? await posts.at(-1) : undefined;
}

async function status() {
  return (await listOutbox(db, SESSION))
    .filter((row) => row.idempotencyKey !== `pull-request-ready:${ITEM}:0`)
    .map((row) => ({
      key: row.idempotencyKey,
      kind: (row.payload as { kind: string }).kind,
      body: (row.payload as { body: string }).body,
    }));
}

const recheck = (head = HEAD): StatusWait => ({ phase: "recheck", head, message: CI });

test("the status: key passes after the pull request response", () => {
  expect(AFTER_PULL_REQUEST_RESPONSE.test(`status:0:${ITEM}:de8345e:1`)).toBe(true);
});

test("a re-check waiting on CI for 25 minutes after the PR response posts one response", async () => {
  await respond();
  const open = () => db.run((q) => canReportProgressSteps(q, SESSION, 0));
  const before = await open();
  lines.note(ITEM, recheck());
  lines.note(ITEM, recheck());
  expect(await elapse()).toBe(true);
  expect(await status()).toEqual([
    {
      key: `status:0:${ITEM}:de8345e:1`,
      kind: "response",
      body: `Checking de8345e again after review fixes: waiting for CI for 25 min. ${CI}`,
    },
  ]);
  expect(await open()).toBe(before);
});

test("a wait that ends before 25 minutes posts nothing", async () => {
  await respond();
  lines.note(ITEM, recheck());
  const tick = ticks.at(-1)!;
  lines.end(ITEM, "recheck");
  now += WAIT_KEEPALIVE_MS;
  tick();
  expect(posts).toEqual([]);
});

test("one head gets at most 8 lines, and a new head starts again at 1", async () => {
  await respond();
  lines.note(ITEM, recheck());
  for (let round = 0; round < 8; round++) expect(await elapse()).toBe(true);
  expect(await elapse()).toBe(false);
  expect(await elapse()).toBeUndefined();
  const posted = await status();
  expect(posted.map((row) => row.key)).toEqual(
    [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `status:0:${ITEM}:de8345e:${n}`),
  );
  expect(posted.at(-1)?.body).toEndWith("No more updates on this head until something changes.");
  expect(posted.at(-2)?.body).not.toContain("No more updates");
  lines.note(ITEM, recheck(OTHER));
  await elapse();
  expect((await status()).at(-1)?.key).toBe(`status:0:${ITEM}:ffb270d:1`);
});

test("Closeout names its running step and the merge lane names the pull request", async () => {
  await respond();
  lines.note(ITEM, { phase: "closeout", head: HEAD, steps: [] });
  await elapse();
  lines.note(ITEM, { phase: "closeout", head: HEAD, steps: ["test", "review"] });
  await elapse();
  await item({ state: "merge_queue" });
  lines.note(ITEM, { phase: "merge", head: OTHER, pullNumber: 42, message: CI });
  await elapse(52);
  expect((await status()).map((row) => row.body)).toEqual([
    "Closeout is checking de8345e for 50 min: test, review still running.",
    `Merging #42: waiting for CI on ffb270d for 52 min. ${CI}`,
  ]);
});

test("nothing posts before the PR response, with an open question or once cancel is requested", async () => {
  lines.note(ITEM, recheck());
  expect(await elapse()).toBe(true);
  await respond();
  await db.run((q) =>
    openQuestionSteps(q, { itemId: ITEM, sessionId: SESSION, body: "Which one?", now }),
  );
  expect(await elapse()).toBe(true);
  await db.run((q) => q.exec(q.orm.delete(q.t.question)));
  await item({ cancelRequested: 1 });
  expect(await elapse()).toBe(false);
  expect(await status()).toEqual([]);
});

test("switching phase on the same head keeps the wait's start and its timer", async () => {
  await respond();
  lines.note(ITEM, recheck());
  now += 10 * 60_000;
  lines.note(ITEM, { phase: "closeout", head: HEAD, steps: ["test"] });
  lines.end(ITEM, "recheck");
  expect(ticks).toHaveLength(1);
  expect(await elapse()).toBe(true);
  expect((await status()).map((row) => row.body)).toEqual([
    "Closeout is checking de8345e for 35 min: test still running.",
  ]);
});
