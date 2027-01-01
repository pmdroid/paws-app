import { afterEach, expect, test } from "bun:test";
import { example, ticket, workflowWorld, type WorldOptions } from "./workflow-files-world";

const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const shut of closers.splice(0).reverse()) await shut();
});
const file = example("support/checkout");
const unsure = { found: "Maybe the price", end: "unsure" };
const answer = { found: "cart.ts:41 adds null", ran: ["bun test cart"] };
/* Why: The machines here are pretend. test/workflow-look.test.ts has the real ones. */
async function trying(text = file, options: WorldOptions = {}) {
  const w = await workflowWorld(
    { "support/checkout": text },
    { helper: { cause: () => unsure }, ...options },
  );
  closers.push(w.close);
  await w.start("pylon", "ticket", ticket("checkout"));
  await w.drain();
  return w;
}
const planOf = (w: Awaited<ReturnType<typeof trying>>) =>
  w.asked.find(({ is }) => is === "plan")!.prompt;

test("what the agent found reaches the plan, and nothing was approved by it", async () => {
  const w = await trying();
  expect(w.looks).toEqual(["acme/commerce"]);
  expect((await w.look()).steps).toMatchObject({ try: "running", plan: "open" });
  expect(await w.answer("try", { result: { answer } })).toBe("saved");
  expect(await w.answer("try", { failed: "twice" })).toBe("duplicate");
  expect((await w.drain()).steps).toMatchObject({ try: "done", decide: "asking" });
  expect(planOf(w)).toContain("cart.ts:41 adds null");
  expect(planOf(w)).toContain("bun test cart");
  expect(await w.work()).toEqual([]);
});

test("an answer that is nonsense or doesn't fit the contract doesn't hold up the run", async () => {
  for (const [result, reason] of [
    [{ answer: "merge it" }, "The agent's answer doesn't fit its form."],
    [null, "The agent's answer doesn't fit its form."],
    [
      { answer: { found: "", ran: ["x".repeat(299), ""] } },
      "This isn't evidence@1. things.1.title:",
    ],
  ] as const) {
    const w = await trying();
    await w.answer("try", { result });
    const { state, steps, rows } = await w.drain();
    expect([state, steps.try, steps.decide]).toEqual(["waiting", "failed", "asking"]);
    expect(rows.try!.reason).toStartWith(reason);
    expect(planOf(w)).toContain(`No result: Try it in the repository: ${reason}`);
  }
});

test("a machine that is too slow ends the step, and its late answer changes nothing", async () => {
  const w = await trying();
  w.clock.advance(21 * 60_000);
  expect(await w.drain()).toMatchObject({
    ...{ state: "waiting", rows: { try: { state: "failed", reason: "It took too long." } } },
  });
  expect(await w.answer("try", { result: { answer } })).toBe("duplicate");
  expect((await w.look()).steps.try).toBe("failed");
});

test("with two repositories the file has to name one of them", async () => {
  const two = file.replace("  - acme/commerce", "  - acme/commerce\n  - acme/billing");
  const w = await trying(two);
  expect((await w.look()).rows.try).toMatchObject({
    ...{
      state: "failed",
      reason: "The workflow has to name one of its repositories for this step.",
    },
  });
  expect(w.looks).toEqual([]);
  const named = await trying(
    two.replace("minutes: 20", "minutes: 20\n      repository: acme/billing"),
  );
  expect(named.looks).toEqual(["acme/billing"]);
});

test("a failed first look leads to a try, and the plan is told what is missing", async () => {
  const w = await trying(file, { helper: { cause: () => new Error("down") } });
  await w.drainTries();
  /* Security: After a failure a person starts the machine, also where the team lets it start by itself. */
  expect((await w.look()).steps).toMatchObject({ cause: "failed", try: "asking" });
  expect(await w.machine("try", true)).toBe("saved");
  await w.drain();
  await w.answer("try", { failed: "The tests don't start." });
  expect((await w.drain()).state).toBe("waiting");
  expect(planOf(w)).toContain(
    "No result: Look for the cause: The background helper didn't answer.",
  );
  expect(planOf(w)).toContain("No result: Try it in the repository: The tests don't start.");
});

test("a ticket that says too little needs no machine", async () => {
  const w = await trying(file, {
    helper: { cause: () => ({ found: "Which shop?", end: "missing" }) },
  });
  expect(await w.look()).toMatchObject({ state: "waiting", steps: { try: "skipped" } });
  expect(w.looks).toEqual([]);
});

test("a plugin that went while the agent worked: the step says so, the next one waits for it, and Retry gets a new machine", async () => {
  const w = await trying();
  const [workflows] = w.plugins.splice(0, 1);
  await w.answer("try", { result: { answer } });
  expect((await w.drain()).rows.try).toMatchObject({
    ...{ state: "failed", reason: "No installed plugin has the step workflows/try." },
  });
  expect((await w.look()).steps.plan).toBe("ready");
  w.plugins.unshift(workflows!);
  await w.first.service.pluginsChanged();
  expect((await w.drain()).steps.plan).toBe("done");
  expect(await w.retry("try")).toBe("saved");
  await w.drain();
  const looks = await w.executions("look");
  expect(looks.map(({ number, state }) => [number, state]).toSorted()).toEqual([
    [1, "done"],
    [2, "away"],
  ]);
  await w.answer("try", { result: { answer } });
  await w.drain();
  expect((await w.look()).steps.try).toBe("done");
});
