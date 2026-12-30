import { expect, onTestFinished, test } from "bun:test";
import {
  acceptedCloseoutReviewsSteps,
  applyRunnerCloseoutStepSteps,
  getCloseoutProgress,
  type RunnerCloseoutStep,
  closeoutHeadsStartedSteps,
  ensureCloseoutProgress,
  finishCloseoutProgress,
  closeoutPolicyDigests,
} from "./closeout-progress";
import { insertQueuedItem, markCloseoutAccepted, getWorkItem, recordCarriedAccept } from "./index";
import { tempStore } from "../../test/pglite";

test("each head of an item is ordered by when Closeout first evaluated it", async () => {
  const { db, close } = await tempStore();
  onTestFinished(close);
  await insertQueuedItem(db, { id: "eng-1", now: 1, sessionKey: "s-1" });
  await insertQueuedItem(db, { id: "eng-2", now: 1, sessionKey: "s-2" });
  const identity = (head: string, policyDigest = "p") => ({
    taskId: "ENG-1",
    base: "b",
    head,
    policyDigest,
    policyPath: null,
  });
  await ensureCloseoutProgress(db, "eng-1", identity("h1"), 10, false);
  await ensureCloseoutProgress(db, "eng-1", identity("h2"), 20, false);
  await ensureCloseoutProgress(db, "eng-1", identity("h1", "q"), 30, false);
  await ensureCloseoutProgress(db, "eng-2", identity("h3"), 5, false);
  expect(await db.run((q) => closeoutHeadsStartedSteps(q, "eng-1"))).toEqual(
    new Map([
      ["h1", 10],
      ["h2", 20],
    ]),
  );
});

for (const changedIdentity of [false, true]) {
  test(`a rejection retires acceptance with ${changedIdentity ? "a new" : "the same"} progress identity`, async () => {
    const { db, close } = await tempStore();
    await insertQueuedItem(db, { id: "item" });
    const identity = { taskId: "task", base: "b", head: "s", policyDigest: "p", policyPath: null };
    await finishCloseoutProgress(db, "item", identity, "accepted", 10);
    await markCloseoutAccepted(db, "item", "s");
    await finishCloseoutProgress(
      db,
      "item",
      { ...identity, policyDigest: changedIdentity ? "q" : "p" },
      "rejected",
      20,
    );
    expect((await getWorkItem(db, "item"))?.acceptedHead).toBeNull();
    expect((await closeoutPolicyDigests(db, "item", "s"))?.decision).toBe("rejected");
    expect(await db.run((q) => acceptedCloseoutReviewsSteps(q, "item", "s"))).toBeNull();
    await close();
  });
}

for (const decision of ["exhausted", "blocked"] as const) {
  test(`a ${decision} verdict ${decision === "exhausted" ? "retires" : "keeps"} the accepted head`, async () => {
    const { db, close } = await tempStore();
    await insertQueuedItem(db, { id: "item" });
    const identity = { taskId: "task", base: "b", head: "s", policyDigest: "p", policyPath: null };
    await finishCloseoutProgress(db, "item", identity, "accepted", 10);
    await markCloseoutAccepted(db, "item", "s");
    await finishCloseoutProgress(db, "item", { ...identity, base: "c" }, decision, 20);
    expect((await getWorkItem(db, "item"))?.acceptedHead).toBe(
      decision === "exhausted" ? null : "s",
    );
    expect(await db.run((q) => acceptedCloseoutReviewsSteps(q, "item", "s"))).toBeNull();
    await close();
  });
}

test("rejecting a carried head retires its source acceptance", async () => {
  const { db, close } = await tempStore();
  await insertQueuedItem(db, { id: "item" });
  await markCloseoutAccepted(db, "item", "s");
  await recordCarriedAccept(db, {
    itemId: "item",
    head: "rebased",
    acceptedHead: "s",
    base: "new-main",
    now: 10,
  });
  await finishCloseoutProgress(
    db,
    "item",
    { taskId: "task", base: "new-main", head: "rebased", policyDigest: "p", policyPath: null },
    "rejected",
    20,
  );
  expect((await getWorkItem(db, "item"))?.acceptedHead).toBeNull();
  await close();
});

test("a runner cancellation stops only the running command and attempt it names", async () => {
  const { db, close } = await tempStore();
  onTestFinished(close);
  await insertQueuedItem(db, { id: "item" });
  const identity = { taskId: "task", base: "b", head: "h", policyDigest: "p", policyPath: null };
  await ensureCloseoutProgress(db, "item", identity, 1, true);
  const report = (step: RunnerCloseoutStep, at: number) =>
    db.transaction((q) => applyRunnerCloseoutStepSteps(q, "item", "h", step, at));
  const read = async () => (await getCloseoutProgress(db, "item", "h"))?.steps;
  const start = {
    type: "started",
    id: "test",
    kind: "command",
    command: "bun test",
    head: "h",
    attempt: 1,
  } as const;
  const cancelled = {
    ...start,
    type: "finished",
    state: "cancelled",
    timedOut: false,
    exitCode: null,
    durationMs: 2,
  } as const;
  await report(start, 2);
  await report({ ...start, id: "build" }, 3);
  await report({ ...start, type: "output", tail: "testing" }, 4);
  await report(cancelled, 5);
  expect(await read()).toMatchObject([
    {
      id: "test",
      state: "blocked",
      detail: expect.stringMatching(/^Stopped: .*cancel/i),
      finishedAt: 5,
      liveTail: null,
      liveAt: null,
    },
    { id: "build", state: "running" },
  ]);
  await report({ ...start, attempt: 2 }, 6);
  await report(cancelled, 7);
  await report({ ...cancelled, state: "failed" }, 8);
  expect((await read())?.[0]).toMatchObject({ state: "running", attempt: 2, finishedAt: null });
});
