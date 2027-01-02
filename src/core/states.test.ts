import { describe, expect, test } from "bun:test";
import { WORK_ITEM_STATES, holdsSlot, isBlockerSatisfied, type WorkItemState } from "./states";
import { isWorkPlace, workAtPlace } from "./transition";
import { WORK_STEPS } from "./work-said";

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

describe("holdsSlot", () => {
  const working = new Set<WorkItemState>(["running", "verifying", "recovering"]);
  for (const state of WORK_ITEM_STATES)
    for (const step of [null, ...WORK_STEPS].filter((one) => isWorkPlace({ state, step: one }))) {
      const work = workAtPlace({ state, step });
      test(`${state} at ${step}`, () => {
        for (const [none, one] of [
          [false, true],
          [0, 1],
        ] as const) {
          expect(holdsSlot({ ...work, liveRun: none, liveJob: none })).toBe(working.has(state));
          expect(holdsSlot({ ...work, liveRun: one, liveJob: none })).toBe(true);
          expect(holdsSlot({ ...work, liveRun: none, liveJob: one })).toBe(true);
        }
      });
    }
});
