import { describe, expect, test } from "bun:test";
import {
  WORK_ITEM_EDGES,
  WORK_ITEM_EVENTS,
  WORK_ITEM_STATES,
  WORK_STEPS,
  isTerminalWorkItemState,
  isWorkPlace,
  movesOf,
  statesAt,
  stepOf,
  stepsAt,
  takesEvent,
  transition,
  whereOf,
  workAtPlace,
  type WorkItemEvent,
  type WorkItemState,
  type WorkStep,
} from "../src/core";

const PLACES = WORK_ITEM_STATES.flatMap((state) =>
  [null, ...WORK_STEPS].map((step) => ({ state, step })),
);
/* Invariant: The steps where work in this state can be. */
const places = (...states: WorkItemState[]) =>
  PLACES.filter((place) => states.includes(place.state) && isWorkPlace(place));

describe("transition", () => {
  test("follows a legal edge", () => {
    expect(transition({ state: "queued", step: "implement" }, "dispatched")).toEqual({
      ok: true,
      from: { state: "queued", step: "implement" },
      to: { state: "running", step: "implement" },
      event: "dispatched",
    });
  });

  test("each pair of a state and a step that doesn't exist is refused", () => {
    const impossible = PLACES.filter((place) => !isWorkPlace(place));
    expect(impossible).toContainEqual({ state: "running", step: "merge" });
    expect(impossible).toContainEqual({ state: "merge_queue", step: "implement" });
    expect(impossible).toContainEqual({ state: "running", step: null });
    for (const place of impossible)
      for (const event of WORK_ITEM_EVENTS.filter((one) => one !== "cancel"))
        expect(transition(place, event)).toEqual({
          ...{ ok: false, from: place, event },
          reason: "illegal_transition",
        });
  });

  test("a saved event says where the work came to, without the old word for it", () => {
    for (const from of PLACES.filter(isWorkPlace))
      for (const event of WORK_ITEM_EVENTS) {
        const result = transition(from, event);
        if (!result.ok) continue;
        const { to } = result;
        const saved = { event, fromStep: from.step, toStep: to.step };
        /* Why: Any word for open work says the same here. */
        const open = (state: WorkItemState) => (statesAt(null).includes(state) ? "running" : state);
        const [move] = movesOf([
          { ...saved, fromState: open(from.state), toState: open(to.state) },
        ]);
        expect([from, event, move!.to]).toEqual([from, event, whereOf(workAtPlace(to))]);
      }
  });

  test("the first saved event of older work tells that it waited for its turn", () => {
    const first = { fromState: "queued", fromStep: null, toStep: "implement" } as const;
    expect(
      movesOf([
        { ...first, event: "dispatched", toState: "running" },
        { ...first, event: "turn_ended", toState: "verifying", toStep: "closeout" },
      ]).map(({ from, to }) => [from, to]),
    ).toEqual([
      ["slot", "agent"],
      ["agent", "closeout"],
    ]);
  });

  test("no event leads to a pair that doesn't exist", () => {
    for (const place of PLACES)
      for (const event of WORK_ITEM_EVENTS) {
        const result = transition(place, event);
        if (result.ok && isWorkPlace(place)) expect(isWorkPlace(result.to)).toBe(true);
      }
  });

  test("the step says where work is that waits, stopped or failed", () => {
    for (const step of ["implement", "closeout"] as const) {
      const state = step === "implement" ? "running" : "verifying";
      const ends: [WorkItemEvent, WorkItemState][] = [
        ["blocking_question", "awaiting_input"],
        ["pause", "paused"],
        ["lease_expired", "recovering"],
        [step === "implement" ? "run_failed" : "closeout_infra_failed", "failed"],
      ];
      for (const [event, to] of ends)
        expect(transition({ state, step }, event)).toMatchObject({ to: { state: to, step } });
    }
    for (const step of ["pull_request", "merge"] as const)
      expect(transition({ state: "merge_queue", step }, "work_failed")).toMatchObject({
        to: { state: "failed", step },
      });
  });

  test("acceptance brings work to its pull request, and the merge ends it", () => {
    for (const place of places(
      ...(["queued", "running", "paused", "recovering", "awaiting_input", "verifying"] as const),
    ))
      expect(transition(place, "closeout_accepted")).toMatchObject({
        to: { state: "merge_queue", step: "pull_request" },
      });
    for (const place of places("merge_queue"))
      expect(transition(place, "merge_accepted")).toMatchObject({
        to: { state: "merged", step: "merge" },
      });
  });

  test("a restart or an answer goes back to the agent from each step", () => {
    for (const place of places("failed", "paused", "awaiting_input", "merge_queue", "recovering"))
      expect(transition(place, "restart")).toMatchObject({
        to: { state: "queued", step: "implement" },
      });
    for (const place of places("awaiting_input"))
      expect(transition(place, "answer_received")).toMatchObject({
        to: { state: "running", step: "implement" },
      });
  });

  test("explicit reverify returns queued merges and answered approvals to Closeout", () => {
    const eligible: WorkItemState[] = ["merge_queue", "awaiting_input", "verifying"];
    for (const place of PLACES.filter(isWorkPlace)) {
      const result = transition(place, "reverify_requested");
      expect(result.ok).toBe(eligible.includes(place.state));
      if (result.ok) expect(result.to).toEqual({ state: "verifying", step: "closeout" });
    }
    expect(transition({ state: "merge_queue", step: "merge" }, "lease_expired")).toMatchObject({
      to: { state: "verifying", step: "closeout" },
    });
  });

  test("planning stays a state with no live edge but cancel", () => {
    for (const edge of WORK_ITEM_EDGES) {
      expect(edge.from).not.toBe("planning");
      expect(edge.to).not.toBe("planning");
    }
    expect(transition({ state: "planning", step: null }, "cancel")).toMatchObject({
      ok: true,
      to: { state: "cancelled", step: null },
    });
  });

  test("cancel leaves every non-terminal state at its step and stops on a terminal one", () => {
    for (const from of PLACES) {
      const result = transition(from, "cancel");
      expect(takesEvent(from.state, "cancel")).toBe(result.ok);
      if (isTerminalWorkItemState(from.state))
        expect(result).toEqual({ ok: false, from, event: "cancel", reason: "terminal" });
      else
        expect(result).toEqual({
          ...{ ok: true, from, event: "cancel" },
          to: { state: "cancelled", step: from.step },
        });
    }
  });

  test("edges only use known states and events, and cancel is not a listed edge", () => {
    const states = new Set<string>(WORK_ITEM_STATES);
    const events = new Set<string>(WORK_ITEM_EVENTS);
    const seen = new Set<string>();
    for (const edge of WORK_ITEM_EDGES) {
      expect(states.has(edge.from)).toBe(true);
      expect(states.has(edge.to)).toBe(true);
      expect(events.has(edge.event)).toBe(true);
      expect(edge.event).not.toBe("cancel");
      const key = `${edge.from}|${edge.event}`;
      expect(seen.has(key)).toBe(false);
      seen.add(key);
    }
  });
});

describe("the four steps", () => {
  test("say the same step as the work wherever they change", () => {
    for (const place of PLACES.filter(isWorkPlace)) {
      const steps = stepsAt(place, false);
      if (!steps || isTerminalWorkItemState(place.state)) continue;
      expect(stepOf(steps)).toBe(place.step as WorkStep);
    }
  });

  test("only a move changes them, and a failure stays on its step", () => {
    for (const place of places("paused", "awaiting_input", "recovering", "manual", "cancelled"))
      expect(stepsAt(place, false)).toBeNull();
    expect(stepsAt({ state: "failed", step: "closeout" }, false)).toEqual({
      ...{ implement: "done", closeout: "failed", pull_request: "open", merge: "open" },
    });
    expect(stepsAt({ state: "merge_queue", step: "pull_request" }, false)).toEqual({
      ...{ implement: "done", closeout: "done", pull_request: "open", merge: "open" },
    });
  });

  test("the merge waits for its commit only when a later step takes it", () => {
    const merged = { state: "merged", step: "merge" } as const;
    expect(stepsAt(merged, false)!.merge).toBe("done");
    expect(stepsAt(merged, true)!.merge).toBe("ready");
    expect(stepsAt({ state: "completed", step: "closeout" }, true)).toMatchObject({
      pull_request: "skipped",
      merge: "skipped",
    });
  });
});
