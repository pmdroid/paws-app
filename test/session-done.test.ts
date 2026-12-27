import { and, asc, eq, like, sql } from "drizzle-orm";
import { afterEach, describe, expect, test } from "bun:test";
import { useMemorySettings } from "../src/config";
import {
  readSessionDone,
  recordCarriedAccept,
  recordItemPullRequest,
  recordSessionActivitySteps,
  saveSessionDone,
  sessionMirrorEventsSteps,
  type Db,
  type SessionActivityKind,
  type SessionDoneSettings,
} from "../src/db";
import type { PullCi } from "../packages/plugin-github/src/github";
import { finishOpenedSessions } from "../src/loop/session-done";
import { answerQuestionSteps, openQuestionSteps } from "../src/questions";
import { handleMergeSettingsRequest } from "../src/settings";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { startTestWork, testIssue } from "./start-work";

const OPENED = 1_000_000;
const MINUTE = 60_000;
const BODY = "Opened https://github.com/acme/app/pull/7.";

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

async function opened(settings: Partial<SessionDoneSettings>, state = "merge_queue") {
  const store = await tempStore();
  close = store.close;
  const db = store.db;
  await saveSessionDone(db, { sessionDone: "ci_green", sessionQuietMinutes: 10, ...settings });
  const item = await startTestWork(db, testIssue("ACME-7"));
  await seed(db, (q) => q.orm.update(q.t.workItem).set({ state, acceptedHead: "head-1" }));
  await recordItemPullRequest(db, {
    itemId: item.id,
    pullNumber: 7,
    pullUrl: null,
    openedAt: OPENED,
  });
  const post = (kind: SessionActivityKind, body: string, key: string, now = OPENED) =>
    db.transaction((q) =>
      recordSessionActivitySteps(q, {
        sessionId: item.sessionId!,
        itemId: item.id,
        kind,
        body,
        sourceKey: `post:${key}`,
        now,
      }),
    );
  await post("thought", BODY, `pull-request-opened:${item.id}`);
  return { db, item, post };
}

function finish(
  db: Db,
  ci: PullCi["state"],
  now: number,
  options: { checks?: string[]; open?: boolean | null; head?: string } = {},
) {
  const reads: string[] = [];
  return finishOpenedSessions(db, {
    now: () => now,
    readPullCi: async (_, pull) => {
      reads.push(pull.head);
      const checks = (options.checks ?? ["SUCCESS"]).map((conclusion, index) => ({
        name: `check-${index}`,
        conclusion,
        url: null,
      }));
      return { state: ci, message: "", checks, failedChecks: [] } as PullCi;
    },
    readPull: async () =>
      options.open === null ? null : { head: options.head ?? "head-1", open: options.open ?? true },
  }).then(() => reads);
}

async function responses(db: Db) {
  return db
    .run((q) => {
      const { sessionActivity } = q.t;
      return q.all(
        q.orm
          .select({ body: sessionActivity.body })
          .from(sessionActivity)
          .where(
            and(
              eq(sessionActivity.kind, "response"),
              like(sessionActivity.sourceKey, "post:pull-request-ready:%"),
            ),
          )
          .orderBy(asc(sessionActivity.id)),
      );
    })
    .then((rows) => rows.map((row) => row.body));
}

async function comment(db: Db, itemId: string, receivedAt: number) {
  await db.run(function* (q) {
    yield* q.exec(
      q.orm.insert(q.t.pullComment).values({
        source: "conversation",
        commentId: receivedAt,
        itemId,
        pullNumber: 7,
        body: "Bugbot found something",
        receivedAt,
      }),
    );
  });
}

describe("when Paws finishes the session", () => {
  test("skips PR-ready while the item has an open question and retries after the answer", async () => {
    const { db, item } = await opened({ sessionDone: "settled" });
    const question = await db.transaction((q) =>
      openQuestionSteps(q, { itemId: item.id, sessionId: item.sessionId!, body: "Approve?" }),
    );
    expect(await finish(db, "green", OPENED + MINUTE)).toEqual([]);
    expect(await responses(db)).toEqual([]);
    await db.transaction((q) =>
      answerQuestionSteps(q, question.id, {
        answer: "Approve",
        answeredBy: "person",
      }),
    );
    await finish(db, "green", OPENED + MINUTE);
    expect(await responses(db)).toEqual([`${BODY}\n\nCI is green and review rounds are done.`]);
  });

  test("ci_green posts the ready response once the accepted head is green, not before", async () => {
    const { db } = await opened({ sessionDone: "ci_green" });
    expect(await finish(db, "pending", OPENED + MINUTE)).toEqual(["head-1"]);
    expect(await responses(db)).toEqual([]);
    await finish(db, "green", OPENED + 2 * MINUTE);
    expect(await responses(db)).toEqual([`${BODY}\n\nCI is green.`]);
    expect(await finish(db, "green", OPENED + 3 * MINUTE)).toEqual([]);
  });

  test("settled waits for the quiet minutes after the last comment", async () => {
    const { db, item } = await opened({ sessionDone: "settled" });
    const now = OPENED + 30 * MINUTE;
    await comment(db, item.id, now - 2 * MINUTE);
    await finish(db, "green", now);
    expect(await responses(db)).toEqual([]);
    await finish(db, "green", now + 8 * MINUTE);
    expect(await responses(db)).toEqual([`${BODY}\n\nCI is green and review rounds are done.`]);
  });

  test("a merged pull request keeps its merged response and gets no ready one", async () => {
    const { db } = await opened({ sessionDone: "ci_green" });
    await db.run(function* (q) {
      yield* q.exec(q.orm.update(q.t.workItem).set({ state: "merged" }));
    });
    expect(await finish(db, "green", OPENED + 5 * 60 * MINUTE)).toEqual([]);
    expect(await responses(db)).toEqual([]);
  });

  test("settled waits through a fix round; after 4 hours it says what it waits for", async () => {
    for (const [ci, line] of [
      ["pending", "CI pending"],
      ["failed", "CI failing"],
      ["green", "recent review activity"],
    ] as const) {
      const { db } = await opened({ sessionDone: "settled" }, "running");
      await finish(db, ci, OPENED + 4 * 60 * MINUTE - 1);
      expect(await responses(db)).toEqual([]);
      await finish(db, ci, OPENED + 4 * 60 * MINUTE);
      expect(await responses(db)).toEqual([`${BODY}\n\nStill waiting: ${line}.`]);
      await close?.();
      close = undefined;
    }
  });

  test("an approval or review webhook restarts the quiet minutes", async () => {
    const { db, item } = await opened({ sessionDone: "settled" });
    const now = OPENED + 30 * MINUTE;
    await db.run(function* (q) {
      yield* q.exec(
        q.orm.insert(q.t.workItemRepository).values({
          itemId: item.id,
          owner: "acme",
          repo: "app",
          remoteUrl: "https://github.com/acme/app.git",
        }),
      );
      yield* q.exec(
        q.orm.insert(q.t.githubDelivery).values({
          deliveryId: "approval",
          event: "pull_request_review",
          repository: "acme/app",
          pullNumber: 7,
          receivedAt: now - MINUTE,
        }),
      );
      yield* q.exec(
        q.orm.insert(q.t.pullReview).values({
          itemId: item.id,
          state: "changes_requested",
          pullNumber: 7,
          body: "Please rename it",
          receivedAt: now - 3 * MINUTE,
        }),
      );
    });
    await finish(db, "green", now);
    expect(await responses(db)).toEqual([]);
    await finish(db, "green", now + 8.5 * MINUTE);
    expect(await responses(db)).toEqual([]);
    await finish(db, "green", now + 9 * MINUTE);
    expect(await responses(db)).toHaveLength(1);
  });

  test("unknown CI posts nothing on a pull request closed on GitHub, and waits out the cap otherwise", async () => {
    const { db } = await opened({ sessionDone: "ci_green" });
    await finish(db, "unknown", OPENED + 5 * 60 * MINUTE, { open: false });
    expect(await responses(db)).toEqual([]);
    await finish(db, "unknown", OPENED + MINUTE, { open: null });
    expect(await responses(db)).toEqual([]);
    await finish(db, "unknown", OPENED + 5 * 60 * MINUTE, { open: null });
    expect(await responses(db)).toEqual([`${BODY}\n\nStill waiting: CI pending.`]);
  });

  test("the cap counts from the pull request's first opening, not a later publication", async () => {
    const { db } = await opened({ sessionDone: "ci_green" });
    await db.run(function* (q) {
      yield* q.exec(q.orm.update(q.t.sessionActivity).set({ createdAt: OPENED + 3 * 60 * MINUTE }));
    });
    await finish(db, "pending", OPENED + 4 * 60 * MINUTE);
    expect(await responses(db)).toEqual([`${BODY}\n\nStill waiting: CI pending.`]);
  });

  test("a closed pull request gets nothing even when no head is accepted", async () => {
    const { db } = await opened({ sessionDone: "ci_green" });
    await db.run(function* (q) {
      yield* q.exec(q.orm.update(q.t.workItem).set({ acceptedHead: null }));
    });
    expect(await finish(db, "pending", OPENED + 5 * 60 * MINUTE, { open: false })).toEqual([]);
    expect(await responses(db)).toEqual([]);
  });

  test("a head the merge lane rebased with carried acceptance is the one CI is read on", async () => {
    const { db, item } = await opened({ sessionDone: "ci_green" });
    await recordCarriedAccept(db, {
      itemId: item.id,
      head: "head-2",
      acceptedHead: "head-1",
      base: "main-2",
      now: OPENED,
    });
    expect(await finish(db, "green", OPENED + MINUTE, { head: "head-2" })).toEqual(["head-2"]);
    expect(await responses(db)).toEqual([`${BODY}\n\nCI is green.`]);
  });

  test("a pull request head without Closeout acceptance never counts as green", async () => {
    const { db } = await opened({ sessionDone: "ci_green" });
    await db.run(function* (q) {
      yield* q.exec(q.orm.update(q.t.workItem).set({ acceptedHead: null }));
    });
    expect(await finish(db, "green", OPENED + MINUTE, { head: "head-2" })).toEqual([]);
    expect(await responses(db)).toEqual([]);
  });

  test("an optional check that is failing or running keeps green CI from finishing the session", async () => {
    const { db } = await opened({ sessionDone: "ci_green" });
    await finish(db, "green", OPENED + MINUTE, { checks: ["SUCCESS", "IN_PROGRESS"] });
    await finish(db, "green", OPENED + 2 * MINUTE, { checks: ["SUCCESS", "FAILURE"] });
    expect(await responses(db)).toEqual([]);
    await finish(db, "green", OPENED + 4 * 60 * MINUTE, { checks: ["SUCCESS", "FAILURE"] });
    expect(await responses(db)).toEqual([`${BODY}\n\nStill waiting: CI failing.`]);
  });

  test("an item that moved on while CI was read gets no response from that read", async () => {
    const { db } = await opened({ sessionDone: "ci_green" });
    await finishOpenedSessions(db, {
      now: () => OPENED + MINUTE,
      readPullCi: async () => {
        await db.run(function* (q) {
          yield* q.exec(
            q.orm.update(q.t.workItem).set({ state: "running", version: sql`version + 1` }),
          );
        });
        return { state: "green", checks: [] } as PullCi;
      },
      readPull: async () => ({ head: "head-1", open: true }),
    });
    expect(await responses(db)).toEqual([]);
  });

  test("a response posted while the session waits is marked interim for the mirror", async () => {
    const { db, item, post } = await opened({ sessionDone: "settled" });
    await seed(db, (q) =>
      q.orm.insert(q.t.sessionMirrorProvider).values({ provider: "tracker", updatedAt: 1 }),
    );
    await post("response", "Needs approval.", `merge-review:${item.id}:0:required:head-1`);
    await post("response", "Merged.", `merged:${item.id}:0`);
    await post("response", "Anything else?", `reply:${item.id}:1`);
    const events = await db.run((q) => sessionMirrorEventsSteps(q, item.sessionId!));
    expect(
      events.filter((event) => event.kind === "response").map((event) => event.payload),
    ).toEqual([
      { body: "Needs approval.", interim: true },
      { body: "Merged." },
      { body: "Anything else?" },
    ]);
  });

  test("switching to pull_request finishes a session that was waiting", async () => {
    const { db } = await opened({ sessionDone: "pull_request" });
    expect(await finish(db, "pending", OPENED + MINUTE)).toEqual([]);
    expect(await responses(db)).toEqual([BODY]);
  });
});

describe("the session setting on the Merging settings API", () => {
  const request = (method = "GET", body?: unknown) =>
    new Request("http://127.0.0.1:8787/api/settings/merging", {
      method,
      headers: { "Content-Type": "application/json", "x-paws-csrf": "test-token" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  test("GET and PUT read and save it in the database; invalid values are refused", async () => {
    const store = await tempStore();
    close = store.close;
    const configPath = tempHome();
    useMemorySettings(configPath);
    const options = { home: configPath, csrfToken: "test-token", store: store.db };
    const read = async () => (await handleMergeSettingsRequest(request(), options))!.json();
    expect(await read()).toMatchObject({ sessionDone: "pull_request", sessionQuietMinutes: 10 });
    const put = (body: object) =>
      handleMergeSettingsRequest(
        request("PUT", { default: { order: "queue", mainMoved: "ci" }, ...body }),
        options,
      );
    const saved = await put({ sessionDone: "settled", sessionQuietMinutes: 25 });
    expect(saved?.status).toBe(200);
    expect(await saved!.json()).toMatchObject({ sessionDone: "settled", sessionQuietMinutes: 25 });
    expect(await readSessionDone(store.db)).toMatchObject({ sessionQuietMinutes: 25 });
    for (const body of [
      { sessionDone: "merged" },
      { sessionDone: null },
      ...[0, 121, 2.5, null].map((n) => ({ sessionQuietMinutes: n })),
    ])
      expect((await put(body))?.status).toBe(400);
    expect((await put({}))?.status).toBe(200);
    expect(await read()).toMatchObject({ sessionDone: "settled", sessionQuietMinutes: 25 });
  });
});
