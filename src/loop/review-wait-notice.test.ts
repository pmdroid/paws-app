import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeClock } from "../core";
import {
  JobLoop,
  OutboxDispatcher,
  applyWorkItemEvent,
  beginImplementRun,
  enqueueOutboxOnce,
  getWorkItem,
} from "../db";
import { mergeQueueTurn } from "../merge";
import { Orchestrator } from "./orchestrator";
import { seed } from "../../test/pglite-fixtures";
import { changeState, known, stubHost } from "../../test/merge/change-state";
import { tempStore } from "../../test/pglite";
import { insertSavedWork } from "../../test/saved-work-item";
import { postedTexts } from "../../test/start-work";

const PULL_URL = "https://github.com/acme/app/pull/7";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "paws-review-wait-"));
  const { db, close } = await tempStore();
  const clock = new FakeClock(1_000);
  const orchestrator = new Orchestrator({
    store: db,
    clock,
    jobs: new JobLoop(db, clock),
    outbox: new OutboxDispatcher(db, clock),
    pawsRoot: root,
  });
  const { sessionId } = await insertSavedWork(db, { id: "ENG-7", now: clock.now() });
  await beginImplementRun(db, "ENG-7", clock.now());
  await applyWorkItemEvent(db, "ENG-7", "turn_ended");
  await applyWorkItemEvent(db, "ENG-7", "closeout_accepted");
  await enqueueOutboxOnce(db, {
    target: "linear",
    op: "activity",
    orderingKey: sessionId,
    idempotencyKey: "pull-request-ready:ENG-7:0",
    delivery: "ordered",
    payload: {
      id: crypto.randomUUID(),
      sessionId,
      itemId: "ENG-7",
      kind: "response",
      body: "Opened #7.",
    },
    now: clock.now(),
  });
  let review: "required" | "changes_requested" = "required";
  const host = stubHost({
    state: async () => ({
      outcome: "ready",
      state: changeState({ review: known(review) }),
    }),
  });
  const caps = orchestrator["orderCapabilities"]("ENG-7");
  return {
    db,
    caps,
    review: (next: typeof review) => {
      review = next;
    },
    wake: async (head: string) =>
      mergeQueueTurn(
        { store: db, item: (await getWorkItem(db, "ENG-7"))!, caps },
        {
          host,
          repository: {
            owner: "acme",
            repo: "app",
            remoteUrl: "https://github.com/acme/app.git",
          },
          change: { repository: "acme/app", number: 7 },
          pull: { number: 7, url: PULL_URL },
          head,
          signal: new AbortController().signal,
        },
      ),
    noticeKeys: async () =>
      (
        await db.run((q) =>
          q.all(
            q.orm
              .select({ key: q.t.sessionActivity.sourceKey })
              .from(q.t.sessionActivity)
              .orderBy(q.t.sessionActivity.id),
          ),
        )
      )
        .map(({ key }) => key)
        .filter((key) => key?.startsWith("post:merge-review:")),
    posted: async () => (await postedTexts(db)).map(({ body }) => body),
    cleanup: async () => {
      await orchestrator.shutdown();
      await close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

const waiting = `Waiting for an approving review on [pull request #7](${PULL_URL}). It joins the acme/app merge queue once approved.`;

test("a required review after the pull request response posts one notice with the link", async () => {
  const f = await fixture();
  try {
    expect(await f.wake("h1")).toMatchObject({ reason: "review", queued: true });
    expect(await f.noticeKeys()).toEqual(["post:merge-review:ENG-7:0:required:h1"]);
    expect(await f.posted()).toEqual(["Opened #7.", waiting]);
    expect((await postedTexts(f.db)).at(-1)).toMatchObject({ itemId: "ENG-7", kind: "response" });

    for (let wake = 0; wake < 3; wake++) await f.wake("h1");
    expect(await f.posted()).toEqual(["Opened #7.", waiting]);
  } finally {
    await f.cleanup();
  }
});

test("changes requested and a new head each post their own notice, in order", async () => {
  const f = await fixture();
  try {
    await f.wake("h1");
    f.review("changes_requested");
    await f.wake("h1");
    await f.wake("h1");
    f.review("required");
    await f.wake("h2");
    expect(await f.noticeKeys()).toEqual([
      "post:merge-review:ENG-7:0:required:h1",
      "post:merge-review:ENG-7:0:changes_requested:h1",
      "post:merge-review:ENG-7:0:required:h2",
    ]);
    expect(await f.posted()).toEqual([
      "Opened #7.",
      waiting,
      `Changes were requested on [pull request #7](${PULL_URL}). Paws collects the review feedback before the next fix turn, and the pull request joins the acme/app merge queue once approved.`,
      waiting,
    ]);
  } finally {
    await f.cleanup();
  }
});

test("a cancelled item posts no notice", async () => {
  const f = await fixture();
  try {
    await f.wake("h1");
    await seed(f.db, (q) =>
      q.orm.update(q.t.workItem).set({ cancelRequested: 1 }).where(eq(q.t.workItem.id, "ENG-7")),
    );
    await f.wake("h2");
    expect(await f.noticeKeys()).toEqual(["post:merge-review:ENG-7:0:required:h1"]);
    expect(await f.posted()).toEqual(["Opened #7.", waiting]);
  } finally {
    await f.cleanup();
  }
});
