import { afterEach, expect, test } from "bun:test";
import { dying } from "./stopping-store";
import { waitFor } from "./wait-for";
import {
  plan,
  ticket,
  workflowWorld,
  type WorkflowWorld,
  type WorldOptions,
} from "./workflow-files-world";

const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const shut of closers.splice(0).reverse()) await shut();
});
async function world(files: Record<string, string>, options?: WorldOptions) {
  const made = await workflowWorld(files, options);
  closers.push(made.close);
  return made;
}
/* Why: Each kind of step once, so every moment of it can be tried. */
const short = {
  "support/short": `
title: Short
trigger: [{ use: pylon/ticket, with: { route: storefront } }]
steps:
  known: { use: workflows/find-work, takes: { report: trigger } }
  plan: { use: workflows/plan, takes: { report: trigger, notes: [known] } }
  decide: { use: paws/decision, takes: { show: plan }, with: { choices: { go: Start work } } }
  start: { use: paws/start-work, when: decide.go, takes: { proposal: decide } }
repositories: [acme/commerce]
`,
};

test("a restart after any saved step still starts the agent, and only once", async () => {
  const w = await world(short);
  let at = 0;
  for (let stopped = true; stopped; at++) {
    const event = ticket("storefront", {}, `t${at}`);
    const { db, orStopped } = dying(w.db, at);
    const weak = await orStopped(w.plane(`weak-${at}`, db));
    stopped = weak === "stopped";
    if (weak !== "stopped") {
      stopped =
        (await orStopped(w.start("pylon", "ticket", event, weak))) === "stopped" ||
        (await orStopped(weak.drain())) === "stopped";
    }
    /* Why: Pylon sends it again when it got no answer. */
    const [id] = await w.start("pylon", "ticket", event);
    const now = async () => (await w.run(id)).state;
    if (stopped) await w.drainTries(async () => (await now()) === "waiting");
    expect(await now()).toBe("waiting");
    await w.decide("decide", "go", plan, { id: id! });
    if (!stopped && weak !== "stopped") stopped = (await orStopped(weak.drain())) === "stopped";
    if (stopped) await w.drainTries(async () => (await now()) === "done");
    expect(await w.look(id)).toMatchObject({ state: "done", steps: { start: "done" } });
    expect(await w.work()).toHaveLength(at + 1);
    await w.freeHelper();
  }
  expect((await w.work()).every(({ startedAt }) => startedAt !== null)).toBe(true);
  expect(at).toBeGreaterThan(20);
}, 180_000);

const planning = (w: WorkflowWorld) => w.asked.filter(({ is }) => is === "plan").length;

test("a step that never ends stops after five starts", async () => {
  const w = await world(short, { helper: { plan: () => new Promise<never>(() => {}) } });
  await w.start("pylon", "ticket", ticket());
  for (let start = 1; start <= 5; start++) {
    const one = await w.plane(`stuck-${start}`);
    void one.drain();
    await waitFor(() => planning(w) === start);
    /* Why: Past the time that a control plane holds a job without a sign of life. */
    w.clock.advance(60_000);
    await w.freeHelper();
  }
  expect(await w.drain()).toMatchObject({
    ...{ state: "stopped", steps: { plan: "failed", decide: "open" } },
    rows: { plan: { reason: "It never came to an end." } },
  });
  expect(planning(w)).toBe(5);
});

test("a slow control plane can't save after another one took over", async () => {
  const slow = Promise.withResolvers<object>();
  const answers = [slow.promise, Promise.resolve({ ...plan, title: "Second" })];
  const w = await world(short, { helper: { plan: () => answers.shift()! } });
  await w.start("pylon", "ticket", ticket());
  const late = (await w.plane("slow")).drain();
  await waitFor(() => planning(w) === 1);
  w.clock.advance(60_000);
  await w.drain();
  slow.resolve({ ...plan, title: "First" });
  await late;
  expect(await w.look()).toMatchObject({
    ...{ state: "waiting", rows: { plan: { gives: { title: "Second" } } } },
  });
});
