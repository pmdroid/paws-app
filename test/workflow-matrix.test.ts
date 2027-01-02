import { workIn } from "./work-in";
import { expect, test } from "bun:test";
import { checksFor, families } from "../.agents/skills/verify-paws/matrix";
import { matrixTable } from "./workflow-matrix";
import {
  WORK_ITEM_EVENTS,
  WORK_ITEM_STATES,
  WORK_STEPS,
  decideStartup,
  isTerminalWorkItemState,
  isWorkPlace,
  transition,
  type WorkItemState,
  type WorkStep,
} from "../src/core";

test("workflow IDs stay unique and every family links to runnable checks", () => {
  const ids = families.map(([id]) => id!);
  expect(ids.length).toBeGreaterThanOrEqual(54);
  expect(ids.toSorted()).toEqual(
    Array.from(
      { length: ids.length },
      (_, index) => `F${String(index + 1).padStart(2, "0")}`,
    ).sort(),
  );
  for (const row of families) {
    expect(row).toHaveLength(4);
    expect(row.every(Boolean)).toBe(true);
  }
  checksFor(ids);
});

test("startup follows the first matching matrix decision and preserves the checkpoint", () => {
  const checkpoint = { phase: "verifying", wipCommit: "head" } as const;
  const recent = { work: workIn("verifying"), checkpoint, recoveryAttempts: 1 } as const;
  const held = { ...recent, runnerHoldsWork: true };
  const queued = { ...held, work: workIn("merge_queue") } as const;
  const examples = [
    decideStartup({ ...held, work: workIn("paused") }),
    decideStartup({ ...queued, mergeCallInFlight: true }),
    decideStartup({ ...queued, runActive: true }),
    decideStartup(held),
    decideStartup({ ...held, work: workIn("recovering") }),
    decideStartup(recent),
    decideStartup({ ...recent, checkpoint: null }),
    decideStartup({ ...recent, recoveryAttempts: 0, checkpoint: null }),
  ];
  expect(matrixTable("Condition").map((row) => row[1])).toEqual(examples.map(({ type }) => type));
  expect(examples[1]).toEqual({ type: "keep_place", mergeCallInFlight: true });
  expect(examples[4]).toEqual({ type: "resume", freshSession: true, checkpoint, reattach: true });
  expect(examples[5]).toEqual({ type: "reverify", resumed: true });
  expect(examples[6]).toEqual({ type: "ask_restart" });
  expect(examples[7]).toEqual({ type: "resume", freshSession: true, checkpoint: null });
  expect(decideStartup({ ...held, checkpoint: { phase: "merge_queue" } })).toEqual(examples[2]!);
  for (const sinceResumeMs of [1_799_999, 1_800_000, 1_800_001]) {
    expect(decideStartup({ ...recent, sinceResumeMs })).toEqual(examples[5]!);
    expect(decideStartup({ ...recent, checkpoint: null, sinceResumeMs })).toEqual(
      sinceResumeMs < 1_800_000 ? examples[6]! : examples[7]!,
    );
    expect(decideStartup({ ...held, sinceResumeMs, work: workIn("running") })).toEqual({
      type: "resume",
      freshSession: true,
      checkpoint,
      reattach: true,
    });
  }
});

test("selection rejects unknown workflows and runs shared checks once", () => {
  expect(() => checksFor(["F09", "unknown"])).toThrow("Unknown workflow");
  const { proofs, tests } = checksFor(["F07", "F09", "F07"]);
  expect(proofs.filter((name) => name === "standalone-accepted-change")).toHaveLength(1);
  expect(tests.filter((name) => name === "src/core/states.test.ts")).toHaveLength(1);
});

test("the workflow matrix predicts every transition and rejection", () => {
  const states = matrixTable("Stored").map(([state]) => state!);
  const events = new Set<string>();
  const destinations = new Map<string, Readonly<{ state: WorkItemState; step: WorkStep | null }>>();
  for (const [name, sources, destination, place] of matrixTable("Event")) {
    if (!name || !sources) throw new Error("Missing transition event or source");
    events.add(name);
    const to = WORK_ITEM_STATES.find((state) => destination === state);
    if (!to) throw new Error(`Invalid destination for ${name}: ${destination}`);
    const step = WORK_STEPS.find((one) => place === one) ?? null;
    if (!step && place !== "stays") throw new Error(`Invalid step for ${name}: ${place}`);
    for (const from of sources.split(", ")) {
      expect(states).toContain(from);
      const key = `${from} ${name}`;
      expect(destinations.has(key)).toBe(false);
      destinations.set(key, { state: to, step });
    }
  }
  expect(states.sort()).toEqual([...WORK_ITEM_STATES].sort());
  expect([...events].sort()).toEqual([...WORK_ITEM_EVENTS].sort());
  for (const state of WORK_ITEM_STATES)
    for (const step of [null, ...WORK_STEPS])
      for (const event of WORK_ITEM_EVENTS) {
        const from = { state, step };
        const to = destinations.get(`${state} ${event}`);
        const reason =
          event === "cancel" && isTerminalWorkItemState(state) ? "terminal" : "illegal_transition";
        expect(transition(from, event)).toEqual(
          to && (event === "cancel" || isWorkPlace(from))
            ? { ok: true, from, event, to: { state: to.state, step: to.step ?? step } }
            : { ok: false, from, event, reason },
        );
      }
});
