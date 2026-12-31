import { afterEach, expect, test } from "bun:test";
import { example, plan, ticket, workflowWorld, type WorldOptions } from "./workflow-files-world";

const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const shut of closers.splice(0).reverse()) await shut();
});
async function world(files: Record<string, string>, options?: WorldOptions) {
  const made = await workflowWorld(files, options);
  closers.push(made.close);
  return made;
}
const triage = { "support/storefront": example("support/storefront") };

test("a ticket runs two steps at the same time, joins them and waits for a person", async () => {
  const w = await world(triage);
  expect(await w.start("pylon", "ticket", ticket())).toHaveLength(1);
  expect((await w.look()).steps).toMatchObject({ known: "running", cause: "running", plan: "open" });
  const waits = await w.drain();
  expect(waits.state).toBe("waiting");
  expect(waits.steps).toMatchObject({ plan: "done", decide: "asking", start: "open", save: "open" });
  expect(w.asked.at(-1)!.prompt).toContain("A null price");
  expect(await w.work()).toEqual([]);
});

test("Go starts the agent once, with what the person changed", async () => {
  const w = await world(triage);
  await w.start("pylon", "ticket", ticket());
  await w.drain();
  const two = await Promise.all([
    w.decide("decide", "go", { ...plan, title: "Better" }),
    w.decide("decide", "save", plan, { by: "admin" }),
  ]);
  expect(two).toEqual(["saved", "The run went on. Look at it again."]);
  expect(await w.drain()).toMatchObject({
    ...{ state: "done", steps: { start: "done", save: "skipped" } },
  });
  expect(await w.work()).toMatchObject([
    { title: "Better", startedBy: "member", state: "queued", startedAt: w.clock.now() },
  ]);
});
