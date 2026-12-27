import { expect, test } from "bun:test";
import { checksFor, families, rows } from "../.agents/skills/verify-paws/matrix";
import { WORK_ITEM_EVENTS, WORK_ITEM_STATES, transition, type WorkItemState } from "../src/core";

test("workflow IDs stay unique and every family links to runnable checks", () => {
  const ids = families.map(([id]) => id!);
  expect(ids.length).toBeGreaterThanOrEqual(50);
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

test("selection rejects unknown workflows and runs shared checks once", () => {
  expect(() => checksFor(["F09", "unknown"])).toThrow("Unknown workflow");
  const { proofs, tests } = checksFor(["F07", "F09", "F07"]);
  expect(proofs.filter((name) => name === "standalone-accepted-change")).toHaveLength(1);
  expect(tests.filter((name) => name === "src/core/states.test.ts")).toHaveLength(1);
});

test("the workflow matrix predicts every transition and rejection", () => {
  const states: string[] = [];
  const events = new Set<string>();
  const destinations = new Map<string, WorkItemState>();
  for (const [first, second, third] of rows) {
    if (!first?.startsWith("`")) continue;
    const name = first.slice(1, -1);
    if (second!.startsWith("`")) {
      states.push(name);
      continue;
    }
    events.add(name);
    const to = WORK_ITEM_STATES.find((state) => third === `\`${state}\``);
    if (!to) throw new Error(`Invalid destination for ${name}: ${third}`);
    for (const from of second!.split(", ")) {
      expect(states).toContain(from);
      const key = `${from} ${name}`;
      expect(destinations.has(key)).toBe(false);
      destinations.set(key, to);
    }
  }
  expect(states.sort()).toEqual([...WORK_ITEM_STATES].sort());
  expect([...events].sort()).toEqual([...WORK_ITEM_EVENTS].sort());
  for (const from of WORK_ITEM_STATES) {
    for (const event of WORK_ITEM_EVENTS) {
      const to = destinations.get(`${from} ${event}`);
      const reason = event === "cancel" ? "terminal" : "illegal_transition";
      expect(transition(from, event)).toEqual(
        to ? { ok: true, from, event, to } : { ok: false, from, event, reason },
      );
    }
  }
});
