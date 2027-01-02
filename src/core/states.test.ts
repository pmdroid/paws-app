import { describe, expect, test } from "bun:test";
import {
  IN_FLIGHT_ITEM_STATES,
  WORK_ITEM_STATES,
  holdsExecution,
  holdsSlot,
  lifeOf,
  isBlockerSatisfied,
  type WorkItemState,
} from "./states";
import { stepsAt } from "./transition";
import { WORK_STEPS } from "./work-steps";

describe("isBlockerSatisfied", () => {
  test("a no-change decision only releases completed local code", () => {
    const blocker = {
      state: "completed",
      mergeSha: null,
      deliveredHead: null,
      delivery: "local_branch",
      completedWithoutChange: true,
    } as const;
    expect(isBlockerSatisfied(blocker)).toBe(true);
    expect(isBlockerSatisfied({ ...blocker, completedWithoutChange: false })).toBe(false);
    expect(isBlockerSatisfied({ ...blocker, delivery: "merge" })).toBe(false);
    expect(isBlockerSatisfied({ ...blocker, state: "awaiting_input" })).toBe(false);
    expect(isBlockerSatisfied({ ...blocker, state: "cancelled" })).toBe(false);
  });
  for (const state of WORK_ITEM_STATES)
    for (const mergeSha of [null, "", "merge-sha"]) {
      test(`${state} blocker with merge SHA ${mergeSha}`, () => {
        const blocker = { state, mergeSha, deliveredHead: null };
        const done = state === "merged" && !!mergeSha;
        expect(isBlockerSatisfied({ ...blocker, delivery: "merge" })).toBe(done);
        expect(
          isBlockerSatisfied({ ...blocker, delivery: "local_branch", deliveredHead: "head" }),
        ).toBe(done || state === "completed");
      });
    }
});

describe("holdsExecution", () => {
  const executing = new Set<WorkItemState>(["running", "verifying", "recovering"]);
  for (const state of WORK_ITEM_STATES) {
    test(`${state} without live work`, () => {
      expect(holdsExecution({ state, liveRun: false, liveJob: false })).toBe(executing.has(state));
    });
    test(`${state} with a live run or a live job`, () => {
      expect(holdsExecution({ state, liveRun: true, liveJob: false })).toBe(true);
      expect(holdsExecution({ state, liveRun: false, liveJob: true })).toBe(true);
      expect(holdsExecution({ state, liveRun: true, liveJob: true })).toBe(true);
      expect(holdsExecution({ state, liveRun: 1, liveJob: 0 })).toBe(true);
      expect(holdsExecution({ state, liveRun: 0, liveJob: 0 })).toBe(executing.has(state));
    });
  }
});

test("the step and its turn give a slot to the same work as the old state", () => {
  for (const state of WORK_ITEM_STATES)
    for (const at of WORK_STEPS)
      for (const live of [false, true]) {
        // Why: Work that waits for a person keeps the step it was at, here one that ran.
        const steps =
          stepsAt({ state, step: at }, false) ?? stepsAt({ state: "running", step: at }, false)!;
        if (["queued", "running", "recovering"].includes(state) && at !== "implement") continue;
        if (state === "verifying" && at !== "closeout") continue;
        const running = WORK_STEPS.find((step) => steps[step] === "running") ?? null;
        const facts = { life: lifeOf(state), running, waitsForTurn: state === "queued" };
        for (const row of [
          { liveRun: live, liveJob: false },
          { liveRun: false, liveJob: live },
        ])
          expect([state, at, holdsSlot({ ...facts, ...row })]).toEqual([
            ...[state, at],
            holdsExecution({ state, ...row }),
          ]);
      }
});

test("in-flight states", () => {
  expect([...IN_FLIGHT_ITEM_STATES]).toEqual([
    "running",
    "verifying",
    "recovering",
    "awaiting_input",
    "paused",
    "merge_queue",
  ]);
});
