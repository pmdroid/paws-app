import { expect, test } from "bun:test";
import { FakeClock, type SessionUpdate } from "../src/core";
import {
  beginImplementRun,
  bindWorkItemRepository,
  enqueueOutbox,
  listOutbox,
  type SessionActivityKind,
} from "../src/db";
import { createLinearSessionProgress } from "../src/loop";
import { postSteps } from "../src/loop/progress-posts";
import { tempStore } from "./pglite";
import { postedTexts, startTestWork, testIssue } from "./start-work";

const RUN = "698e1c5d-run";
const REPOSITORY = { owner: "acme", repo: "app", remoteUrl: "https://github.com/acme/app" };

async function harness() {
  const { db, close } = await tempStore();
  const clock = new FakeClock(1_000_000);
  const started = await startTestWork(db, testIssue("ENG-1"), [REPOSITORY]);
  await bindWorkItemRepository(db, started.id, REPOSITORY);
  const { item } = await beginImplementRun(db, started.id, clock.now());
  const state = {
    now: () => clock.now(),
    *jobCurrentSteps() {
      yield* [];
      return true;
    },
  };
  const post = (key: string, kind: Exclude<SessionActivityKind, "elicitation">) =>
    db.transaction((q) => postSteps(state, q, item, kind, key, key));
  /* Why: A send-back writes its notice itself, past the check that keeps progress quiet. */
  const notice = (key: string) =>
    enqueueOutbox(db, {
      target: "linear",
      op: "activity",
      orderingKey: item.sessionId,
      idempotencyKey: key,
      payload: { sessionId: item.sessionId, itemId: item.id, kind: "thought", body: key },
      now: clock.now(),
    });
  const texts = async () => (await postedTexts(db)).map((text) => text.body);
  const titles = async () =>
    (await listOutbox(db, item.sessionId)).flatMap((row) =>
      row.op === "linear.session.summary" ? [(row.payload as SessionUpdate).summary] : [],
    );
  const progress = () =>
    createLinearSessionProgress(db, item.sessionId, "ENG-1", () => clock.now(), "code", item.id);
  return { db, close, clock, item, post, notice, texts, titles, progress };
}

test("a CI send-back of an open pull request posts its notice and no progress", async () => {
  const { close, item, post, notice, texts } = await harness();
  try {
    await post(`${RUN}:working`, "thought");
    const before = await texts();
    expect(before).toContain(`${RUN}:working`);
    await post(`pull-request-ready:${item.id}:0`, "response");
    for (const key of [
      `update:${item.id}:${RUN}:1:1`,
      `${RUN}:acp:1`,
      `${RUN}:implementing`,
      `${RUN}:keep:1`,
      `${item.id}:wait:81:keep:1`,
      `${item.id}:fix:92`,
      `${item.id}:evidence:visual-proof:abc`,
    ])
      await post(key, "thought");
    await notice("pull-feedback:restart:ci:1");
    await notice("merge-conflict:1:e51458c");
    expect(await texts()).toEqual([
      ...before,
      `pull-request-ready:${item.id}:0`,
      "pull-feedback:restart:ci:1",
      "merge-conflict:1:e51458c",
    ]);
  } finally {
    await close();
  }
});

test("progress opens again once the pull request closed", async () => {
  const { close, item, post, texts } = await harness();
  try {
    await post(`pull-request-ready:${item.id}:0`, "response");
    await post(`closed:${item.id}:0`, "response");
    await post(`update:${item.id}:${RUN}:2:1`, "thought");
    expect((await texts()).at(-1)).toBe(`update:${item.id}:${RUN}:2:1`);
  } finally {
    await close();
  }
});

test("after the PR the title moves once to waiting to merge and once more to merged", async () => {
  const { close, clock, item, post, titles, progress: open } = await harness();
  try {
    const progress = await open();
    await progress.phase("publishing");
    const before = await titles();
    await post(`pull-request-ready:${item.id}:0`, "response");
    await progress.phase("merging");
    for (const step of [
      "Branch updated onto main e51458c, waiting for CI. Closeout does not run again.",
      "ENG-1: merging",
      "ENG-1 held: waiting for ENG-2 to merge first",
    ]) {
      clock.advance(130_000);
      await progress.mergeStatus(step);
    }
    await progress.phase("verifying");
    await progress.phase("publishing");
    clock.advance(130_000);
    await progress.phase("completed");
    expect((await titles()).slice(before.length)).toEqual([
      "ENG-1: waiting to merge",
      "ENG-1: merged",
    ]);
  } finally {
    await close();
  }
});

test("after the PR a restart names its phase once, without the round", async () => {
  const { close, clock, item, post, titles, progress: open } = await harness();
  try {
    const progress = await open();
    await post(`pull-request-ready:${item.id}:0`, "response");
    await progress.phase("merging");
    clock.advance(130_000);
    await progress.restart("ci", 1, 7, 3);
    await progress.restartWait("ENG-1: waiting for a runner to fix CI (1 of 3)");
    clock.advance(130_000);
    await progress.restart("review", 2, 9, 3);
    expect(await titles()).toEqual([
      "ENG-1: waiting to merge",
      "ENG-1: fixing CI",
      "ENG-1: fixing review comments",
    ]);
  } finally {
    await close();
  }
});
