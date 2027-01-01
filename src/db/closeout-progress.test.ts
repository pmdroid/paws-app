import { expect, onTestFinished, test } from "bun:test";
import {
  acceptedCloseoutReviewsSteps,
  appendCloseoutOutput,
  applyRunnerCloseoutStepSteps,
  CLOSEOUT_STEP_MOVES,
  type CloseoutStepWrite,
  getCloseoutProgress,
  type RunnerCloseoutStep,
  closeoutHeadsStartedSteps,
  ensureCloseoutProgress,
  finishCloseoutProgress,
  closeoutPolicyDigests,
  upsertCloseoutStep,
} from "./closeout-progress";
import { insertQueuedItem, markCloseoutAccepted, getWorkItem, recordCarriedAccept } from "./index";
import { tempStore } from "../../test/pglite";
import type { CloseoutStepCause } from "../core";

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

type StepState = CloseoutStepWrite["state"];
const FINISHED = ["passed", "failed", "blocked", "skipped", "exhausted"] as const;
const STATES: readonly StepState[] = ["pending", "running", ...FINISHED];

async function stepStore() {
  const { db, close } = await tempStore();
  onTestFinished(close);
  await insertQueuedItem(db, { id: "item" });
  let name = "";
  const identity = () => ({
    ...{ taskId: "task", base: "b", head: name, policyDigest: "p", policyPath: null },
  });
  return {
    fresh: (next: string) => void (name = next),
    write: (step: CloseoutStepWrite) => upsertCloseoutStep(db, "item", identity(), step, 1_000),
    output: (text: string) =>
      appendCloseoutOutput(db, "item", identity(), "test", "stdout", text, false, 1_000),
    read: async () => (await getCloseoutProgress(db, "item", name))!.steps[0]!,
  };
}

/* Why: Every message says something different, so a field that the wrong one left behind shows. */
function message(state: StepState, attempt: number, cause?: CloseoutStepCause): CloseoutStepWrite {
  const open = state === "pending" || state === "running";
  const result = state === "passed" || state === "failed";
  return {
    id: "test",
    cause: cause ?? (open ? "progress" : "result"),
    kind: "command",
    state,
    command: "bun test",
    detail: `${state} ${attempt}`,
    attempt,
    timeoutSeconds: 30,
    startedAt: state === "pending" ? null : attempt * 100,
    finishedAt: open ? null : attempt * 100 + 50,
    exitCode: result ? attempt : null,
    timedOut: false,
    timeoutReason: null,
    truncated: false,
    logPath: null,
    evidencePath: result ? `evidence/${attempt}.json` : null,
    findings: open ? null : `found by ${state} ${attempt}`,
    ordinal: 0,
    durationMs: result ? attempt * 50 : null,
    tokens: null,
  };
}

test("a late start or a late plan leaves a finished step and its output as they were", async () => {
  const f = await stepStore();
  for (const state of FINISHED) {
    f.fresh(state);
    await f.write(message("running", 2));
    await f.output("2 pass\n");
    await f.write(message(state, 2));
    const before = await f.read();
    expect(before).toMatchObject({ state, attempt: 2, stdout: "2 pass\n", finishedAt: 250 });
    for (const late of ["running", "pending"] as const)
      for (const attempt of [0, 1, 2]) {
        await f.write(message(late, attempt));
        await f.output("late\n");
        expect(await f.read()).toEqual(before);
      }
  }
});

test("a new round and a retry start a finished step again and clear its output", async () => {
  const f = await stepStore();
  for (const state of FINISHED)
    for (const cause of ["round", "retry"] as const) {
      f.fresh(`${state} ${cause}`);
      await f.write(message("running", 1));
      await f.output("1 fail\n");
      await f.write(message(state, 1));
      await f.write(message("pending", 0, cause));
      const reset = { state: "pending", attempt: 1, stdout: "", startedAt: null, finishedAt: null };
      expect(await f.read()).toMatchObject(reset);
      await f.output("late\n");
      expect(await f.read()).toMatchObject(reset);
      await f.write(message("running", 2));
      await f.write(message("passed", 2));
      expect(await f.read()).toMatchObject({ state: "passed", attempt: 2, startedAt: 200 });
    }
});

test("only a round, a retry or a newer attempt leaves a finished state", async () => {
  const f = await stepStore();
  const causes = ["round", "retry", "progress", "result"] as const;
  for (const from of STATES)
    for (const to of STATES)
      for (const cause of causes) {
        const allowed = CLOSEOUT_STEP_MOVES.some(
          (move) => move.cause === cause && move.from.includes(from) && move.to.includes(to),
        );
        const reopens = to === "pending" || to === "running";
        if (FINISHED.some((state) => state === from) && reopens)
          expect([from, to, cause, allowed]).toEqual([
            ...[from, to, cause],
            cause === "round" || cause === "retry",
          ]);
        f.fresh(`${from} ${to} ${cause}`);
        await f.write(message(from, 2));
        await f.write({ ...message(to, 2, cause), detail: "moved" });
        const row = await f.read();
        expect([from, to, cause, row.detail === "moved"]).toEqual([from, to, cause, allowed]);
        const older = { ...message(to, 1, cause), detail: "older" };
        await f.write(older);
        expect(await f.read()).toEqual(row);
        await f.write({ ...message(to, 3, cause), detail: "newer" });
        expect(await f.read()).toMatchObject({ state: to, attempt: 3, detail: "newer" });
      }
});

test("two messages end in the same row in either order, and a repeated one changes nothing", async () => {
  const f = await stepStore();
  const end = async (name: string, messages: CloseoutStepWrite[]) => {
    f.fresh(name);
    for (const step of messages) await f.write(step);
    const row = await f.read();
    await f.write(messages.at(-1)!);
    expect(await f.read()).toEqual(row);
    return row;
  };
  const rank = (state: StepState) => Math.min(STATES.indexOf(state), 2);
  for (const first of STATES)
    for (const last of STATES)
      for (const attempt of [1, 2]) {
        // Why: Within one attempt only the states say which message is newer, and two results don't.
        if (attempt === 1 && rank(first) >= rank(last)) continue;
        const name = `${first} ${last} ${attempt}`;
        const earlier = message(first, 1);
        const later = message(last, attempt);
        const right = await end(name, [earlier, later]);
        expect(right).toMatchObject({ state: last, attempt, detail: later.detail });
        expect(await end(`${name} swapped`, [later, earlier])).toEqual(right);
      }
});

test("the last of two results of one attempt counts, and keeps the time of the first", async () => {
  const f = await stepStore();
  f.fresh("judged");
  await f.write(message("passed", 1));
  await f.write({ ...message("failed", 1), detail: "the command changed files", finishedAt: 900 });
  expect(await f.read()).toMatchObject({
    ...{ state: "failed", detail: "the command changed files", finishedAt: 150 },
  });
});
