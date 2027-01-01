import { expect, test } from "bun:test";
import { Evidence, many, one, Report, step } from "../src/plugins";
import { createPeople } from "../src/workflows/people";
import { describePglite } from "./pglite-fixtures";
import { seedWorkflows, workflowPeopleWorld } from "./workflow-people-world";

/* Invariant: Each step reads the notes of every step before it, as `notes` of the workflows plugin allows. */
const dense = (count: number) =>
  [
    "title: Look again and again",
    "trigger: [{ use: test/ticket }]",
    "steps:",
    ...Array.from({ length: count }, (_step, at) => {
      const notes = Array.from({ length: Math.min(at, 20) }, (_, back) => `s${at - 1 - back}`);
      return `  s${at}: { use: test/more, takes: { report: trigger, notes: [${notes.join(", ")}] } }`;
    }).map((line) => line.replace(", notes: []", "")),
  ].join("\n");

describePglite((open) => {
  test("the page of a run opens fast, also when each step reads all steps before it", async () => {
    const { db, close } = await open();
    try {
      await seedWorkflows(db);
      const world = workflowPeopleWorld(db);
      (world.kit.steps as Map<string, unknown>).set(
        "test/more",
        step([], {
          ...{ title: "Look once more", gives: Evidence },
          takes: { report: one(Report), notes: many(Evidence) },
          run: () => Promise.reject(new Error("No worker runs here.")),
        }),
      );
      const people = createPeople({ store: db, own: world.own, contextOf: world.contextOf });
      const viewer = { workspaceId: "w", userId: "member", keys: [] };
      const pageOf = async (count: number) => {
        const id = await world.begin(`dense-${count}`, { flow: dense(count) });
        const began = performance.now();
        const page = await people.read(viewer, id);
        return { names: page!.steps.map(({ name }) => name), ms: performance.now() - began };
      };
      const small = await pageOf(5);
      expect(small.names).toEqual(["s0", "s1", "s2", "s3", "s4"]);
      // Why: 30 steps are allowed. Without a memory each step more doubles the time, so 25 show it.
      const large = await pageOf(25);
      expect(large.names).toEqual(Array.from({ length: 25 }, (_, at) => `s${at}`));
      expect(large.ms).toBeLessThan(1_000);
    } finally {
      await close();
    }
  });
});
