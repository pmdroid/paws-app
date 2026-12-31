import { afterEach, expect, test } from "bun:test";
import { contract, Evidence, one, Report, step, type WorkflowKit } from "../src/plugins/api";
import { z } from "zod";
import { example, plan, ticket, workflowWorld, type WorldOptions } from "./workflow-files-world";
import { examplePlugin } from "./workflow-plugins";

const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const shut of closers.splice(0).reverse()) await shut();
});
async function world(files: Record<string, string>, options?: WorldOptions) {
  const made = await workflowWorld(files, options);
  closers.push(made.close);
  return made;
}
const DAY = 86_400_000;
const triage = { "support/storefront": example("support/storefront") };
const only = (steps: string) => ({
  "support/only": `
title: Only
trigger: [{ use: pylon/ticket, with: { route: storefront } }]
steps:
${steps}
repositories: [acme/commerce]
`,
});
const planning = only("  plan: { use: workflows/plan, takes: { report: trigger } }");
const send = (w: Awaited<ReturnType<typeof world>>, at: number) =>
  w.start("pylon", "ticket", ticket("storefront", {}, `t${at}`));

test("the questions of a day are counted across two control planes, and the others wait for the next day", async () => {
  const w = await world(planning, { limits: { aDay: 3 }, connections: 4 });
  const second = await w.plane("two");
  for (let at = 0; at < 5; at++) await send(w, at);
  await Promise.all([w.first.drain(), second.drain()]);
  expect(w.asked).toHaveLength(3);
  const states = async () => (await w.runs()).map(({ state }) => state).toSorted();
  expect(await states()).toEqual(["done", "done", "done", "running", "running"]);
  const waiting = (await w.executions("ask")).filter(({ state }) => state === "waiting");
  expect(waiting.map(({ errors, reason }) => [errors, reason])).toEqual(
    Array(2).fill([0, "The helper answered 3 questions today."]),
  );
  await w.drainTries();
  expect(w.asked).toHaveLength(3);
  w.clock.advance(DAY);
  await Promise.all([w.first.drain(), second.drain()]);
  expect(await states()).toEqual(Array(5).fill("done"));
});

test("at the limit a person writes the text instead, and that takes no question of the next day", async () => {
  const w = await world(triage, { limits: { aDay: 2 } });
  await w.start("pylon", "ticket", ticket());
  await w.drain();
  const [first] = await w.runs();
  await w.start("pylon", "ticket", ticket("storefront", {}, "t2"));
  await w.drain();
  const waits = (await w.runs()).find(({ id }) => id !== first!.id);
  expect((await w.look(waits!.id)).steps).toMatchObject({ cause: "running", plan: "open" });
  expect(await w.write("plan", plan, { id: waits!.id })).toBe("saved");
  w.clock.advance(DAY);
  await w.stop({ id: waits!.id });
  for (let at = 3; at < 5; at++) await send(w, at);
  await w.drain();
  expect(w.asked).toHaveLength(4);
});

test("a question that is tried again keeps its place, and others don't take it", async () => {
  let broken = true;
  const w = await world(planning, {
    ...{ limits: { aDay: 1 }, connections: 4 },
    helper: {
      plan: () => {
        if (!broken) return plan;
        broken = false;
        return new Error("down");
      },
    },
  });
  await send(w, 0);
  await w.drain();
  w.clock.advance(5_000);
  await send(w, 1);
  const second = await w.plane("two");
  await second.drain();
  expect(w.asked).toHaveLength(1);
  w.clock.advance(6_000);
  await Promise.all([w.first.drain(), second.drain()]);
  expect(w.asked).toHaveLength(2);
  expect((await w.runs()).map(({ state }) => state).toSorted()).toEqual(["done", "running"]);
  w.clock.advance(DAY);
  await w.first.drain();
  expect(w.asked).toHaveLength(3);
});

test("at most four steps of a run work at once", async () => {
  const ids = Array.from({ length: 9 }, (_, at) => `s${at}`);
  const w = await world(
    only(
      ids
        .map((id) => `  ${id}: { use: workflows/find-work, takes: { report: trigger } }`)
        .join("\n"),
    ),
  );
  await send(w, 0);
  const count = async (state: string) =>
    Object.values((await w.look()).steps).filter((is) => is === state).length;
  expect([await count("running"), await count("ready")]).toEqual([4, 5]);
  while (await w.first.work()) expect(await count("running")).toBeLessThanOrEqual(4);
  expect((await w.look()).state).toBe("done");
});

/* Why: One step whose result each test chooses. */
let result: () => unknown;
const odd = {
  steps: {
    give: step([], {
      ...{ title: "Give", takes: { report: one(Report) }, gives: Evidence },
      settings: z.strictObject({ ways: z.array(z.string()).default([]) }),
      choices: ({ ways }) => ways,
      run: async () => result() as never,
    }),
    more: step([], {
      ...{ title: "More", takes: { report: one(Report) } },
      gives: contract("blob@1", z.unknown()),
      run: async () => result() as never,
    }),
    ask: step([], {
      ...{ title: "Fake", takes: { report: one(Report) } },
      gives: contract("evidence@1", z.any()),
      run: async () => result() as never,
    }),
  },
} satisfies WorkflowKit;
async function giving(use: string, came: () => unknown, more = "") {
  result = came;
  const w = await workflowWorld({});
  closers.push(w.close);
  w.plugins.push({
    ...{ package: "@acme/odd", label: "odd", build: "one" },
    extension: examplePlugin("odd", odd) as never,
  });
  w.repository.files = only(`  it: { use: odd/${use}, takes: { report: trigger }${more} }`);
  await w.first.service.read();
  await send(w, 0);
  await w.drainTries();
  return (await w.look()).rows.it!;
}

test("a result that doesn't fit its contract fails the step with the reason", async () => {
  const evidence = { text: "", things: [] };
  expect(await giving("give", () => ({ gives: { text: 1, things: [] } }))).toMatchObject({
    ...{ state: "failed", reason: expect.stringContaining("This isn't evidence@1. text:") },
  });
  /* Security: The plugin says that anything fits evidence@1. Paws' own form counts. */
  expect(await giving("ask", () => ({ gives: { a: 1 } }))).toMatchObject({ state: "failed" });
  expect(await giving("give", () => ({ gives: evidence, choice: "x" }))).toMatchObject({
    reason: 'The step can\'t go the way "x".',
  });
  const ways = ", with: { ways: [a, b] }";
  expect(await giving("give", () => ({ gives: evidence }), ways)).toMatchObject({
    reason: 'The step can\'t go the way "none".',
  });
  expect(await giving("give", () => ({ gives: evidence, choice: "b" }), ways)).toMatchObject({
    ...{ state: "done", choice: "b" },
  });
  expect(await giving("give", () => undefined)).toMatchObject({ state: "failed" });
});

test("a result has at most 256 KB", async () => {
  const text = (bytes: number) => ({ gives: "x".repeat(bytes - 2) });
  expect(await giving("more", () => text(256 * 1024))).toMatchObject({ state: "done" });
  expect(await giving("more", () => text(256 * 1024 + 1))).toMatchObject({
    ...{ state: "failed", reason: "The result is larger than 256 KB." },
  });
});

test("a character that the database can't keep doesn't stop a step or a reason", async () => {
  expect(await giving("more", () => ({ gives: { "a\0": "b\0c\ud800" } }))).toMatchObject({
    ...{ state: "done", gives: { a: "bc\ufffd" } },
  });
  const failing = () => {
    throw new Error("bad\0 byte");
  };
  expect(await giving("more", failing)).toMatchObject({ state: "failed", reason: "bad byte" });
});
