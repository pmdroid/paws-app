import { afterEach, expect, test } from "bun:test";
import {
  example,
  plan,
  report,
  ticket,
  workflowWorld,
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
const triage = { "support/storefront": example("support/storefront") };

test("a ticket runs two steps at the same time, joins them and waits for a person", async () => {
  const w = await world(triage);
  expect(await w.start("pylon", "ticket", ticket())).toHaveLength(1);
  expect((await w.look()).steps).toMatchObject({
    known: "running",
    cause: "running",
    plan: "open",
  });
  const waits = await w.drain();
  expect(waits.state).toBe("waiting");
  expect(waits.steps).toMatchObject({
    plan: "done",
    decide: "asking",
    start: "open",
    save: "open",
  });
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

test("a decision stays as it is, also for somebody who sees the newest page", async () => {
  const w = await world(triage);
  await w.start("pylon", "ticket", ticket());
  await w.drain();
  expect(await w.decide("decide", "go")).toBe("saved");
  expect(await w.decide("decide", "save")).toBe("Somebody already decided this.");
  expect(await w.drain()).toMatchObject({
    ...{ state: "done", steps: { start: "done", save: "skipped" } },
  });
});

test("Save for later keeps the work and starts nothing", async () => {
  const w = await world(triage);
  await w.start("pylon", "ticket", ticket());
  await w.drain();
  await w.decide("decide", "save");
  expect(await w.drain()).toMatchObject({
    ...{ state: "done", steps: { save: "done", start: "skipped" } },
  });
  expect(await w.work()).toMatchObject([{ title: plan.title, state: "proposed", startedAt: null }]);
});

test("a choice without a step after it ends the run", async () => {
  const w = await world(triage);
  await w.start("pylon", "ticket", ticket());
  await w.drain();
  await w.decide("decide", "nothing");
  expect(await w.look()).toMatchObject({
    state: "done",
    steps: { decide: "done", save: "skipped" },
  });
  expect(await w.work()).toEqual([]);
});

test("Go needs a repository, a known button and a person who may start work", async () => {
  const w = await world(triage);
  await w.start("pylon", "ticket", ticket());
  await w.drain();
  for (const repository of ["", "   "])
    expect(await w.decide("decide", "go", { ...plan, repository })).toBe(
      '"repository" is still empty.',
    );
  expect(await w.decide("decide", "go", { ...plan, extra: 1 })).toBe(
    "The text doesn't fit its form.",
  );
  expect(await w.decide("decide", "merge")).toBe("This choice isn't in the workflow.");
  expect(await w.decide("start", "go")).toBe("There is nothing to decide here.");
  expect(await w.decide("decide", "go", plan, { by: "gone" })).toBe(
    "Only the people of this team and admins can do this.",
  );
  expect((await w.look()).steps.decide).toBe("asking");
});

test("another source takes the place of Pylon with one line, and nothing else changes", async () => {
  const text = example("support/storefront")
    .replace("use: pylon/ticket", "use: intercom/assigned")
    .replace("route: storefront", "inbox: storefront");
  const w = await world({ "support/storefront": text });
  const gives = { ...report, source: "Intercom" };
  await w.start("intercom", "assigned", { key: "c1", about: { inbox: "storefront" }, gives });
  expect((await w.drain()).state).toBe("waiting");
  expect(await w.start("pylon", "ticket", ticket())).toEqual([]);
});

test("each route starts its own workflow, and an unknown one starts none", async () => {
  const billing = example("support/storefront").replace("route: storefront", "route: billing");
  const w = await world({ ...triage, "operations/billing": billing });
  await w.start("pylon", "ticket", ticket());
  await w.start("pylon", "ticket", ticket("billing"));
  expect(await w.start("pylon", "ticket", ticket("nope"))).toEqual([]);
  expect((await w.runs()).map(({ workflow }) => workflow)).toEqual([
    "support/storefront",
    "operations/billing",
  ]);
  await expect(w.start("pylon", "tickets", ticket())).rejects.toThrow(
    "No installed plugin has the trigger pylon/tickets.",
  );
  await expect(w.start("pylon", "ticket", ticket("storefront", { title: "" }))).rejects.toThrow(
    "This isn't report@1. title:",
  );
});

test("a step that fails runs three times, and an optional one doesn't hold up the run", async () => {
  let tries = 0;
  const cause = () => {
    tries++;
    return new Error("The provider is down");
  };
  const w = await world(triage, { helper: { cause } });
  await w.start("pylon", "ticket", ticket());
  await w.drainTries();
  expect(tries).toBe(3);
  expect(await w.look()).toMatchObject({
    ...{ state: "waiting", steps: { cause: "failed", decide: "asking" } },
  });
  const [question] = w.asked.filter(({ is }) => is === "plan");
  expect(question!.prompt).toContain(
    "No result: Look for the cause: The background helper didn't answer.",
  );
});

test("a step that isn't optional stops the run, and after Retry it has its three tries again", async () => {
  let up = false;
  const w = await world(triage, { helper: { plan: () => (up ? plan : new Error("No model")) } });
  await w.start("pylon", "ticket", ticket());
  await w.drainTries();
  const tries = () => w.asked.filter(({ is }) => is === "plan").length;
  expect(await w.look()).toMatchObject({
    state: "stopped",
    steps: { plan: "failed", decide: "open" },
  });
  expect(tries()).toBe(3);
  expect(await w.retry("cause")).toBe("This step didn't fail.");
  expect(await w.retry("plan", { gives: plan })).toBe("Paws knows that this step didn't work.");
  expect(await w.retry("plan")).toBe("saved");
  await w.drainTries();
  expect(tries()).toBe(6);
  up = true;
  await w.retry("plan");
  expect((await w.drain()).state).toBe("waiting");
  expect((await w.executions("ask")).map(({ number }) => number)).toEqual([1, 1, 2, 3]);
});

test("Plan again asks the helper with the hint, and the old plan can't be approved", async () => {
  let count = 0;
  const w = await world(triage, {
    helper: { plan: () => ({ ...plan, title: `Plan ${++count}` }) },
  });
  await w.start("pylon", "ticket", ticket());
  await w.drain();
  const { revision: seen } = await w.run();
  expect(await w.again("start")).toBe("There is no text to write again here.");
  expect(await w.again("decide", "Look at the cart, not the total.", { seen })).toBe("saved");
  expect((await w.look()).steps).toMatchObject({ plan: "running", decide: "open", cause: "done" });
  expect(await w.decide("decide", "go", plan, { seen })).toBe("The run went on. Look at it again.");
  expect(await w.drain()).toMatchObject({
    ...{ state: "waiting", rows: { plan: { gives: { title: "Plan 2" } } } },
  });
  const [first, second] = w.asked.filter(({ is }) => is === "plan");
  expect(first!.prompt).not.toContain("Look at the cart");
  expect(second!.prompt).toContain("A person of the team adds:\nLook at the cart, not the total.");
});

test("Plan again also repeats what another step said about the old plan", async () => {
  let count = 0;
  const checked = example("support/storefront").replace(
    "takes: { show: plan, notes: [known] }",
    "takes: { show: plan, notes: [known, check] }",
  );
  const w = await world(
    {
      "support/storefront": `${checked}  check: { use: checker/plan, takes: { proposal: plan } }\n`
        .replace("repositories:\n  - acme/commerce\n", "")
        .replace("steps:\n", "repositories: [acme/commerce]\nsteps:\n"),
    },
    { helper: { plan: () => ({ ...plan, title: `Plan ${++count}` }) } },
  );
  await w.start("pylon", "ticket", ticket());
  expect(await w.drain()).toMatchObject({
    ...{ state: "waiting", rows: { check: { gives: { text: "Checked: Plan 1" } } } },
  });
  expect(await w.again("decide")).toBe("saved");
  expect(await w.drain()).toMatchObject({
    state: "waiting",
    rows: { plan: { gives: { title: "Plan 2" } }, check: { gives: { text: "Checked: Plan 2" } } },
  });
});

test("without the helper a person writes the plan, and still has to decide", async () => {
  const w = await world(triage, { helperOff: true });
  await w.start("pylon", "ticket", ticket());
  expect(await w.drain()).toMatchObject({
    ...{ state: "stopped", steps: { cause: "failed", plan: "failed", decide: "open" } },
    rows: { plan: { reason: "The background helper is off." } },
  });
  expect(await w.write("plan", { title: 4 })).toBe("The text doesn't fit its form.");
  for (const step of ["cause", "decide", "gone"])
    expect(await w.write(step, plan)).toBe("This text can't be written by hand now.");
  expect(await w.write("plan", { ...plan, title: "By hand" })).toBe("saved");
  expect(await w.look()).toMatchObject({ state: "waiting", rows: { plan: { by: "member" } } });
  expect(await w.work()).toEqual([]);
  await w.decide("decide", "go", { ...plan, title: "By hand" });
  await w.drain();
  expect(await w.work()).toMatchObject([{ title: "By hand", startedBy: "member" }]);
});

test("Stop ends the run, and what comes later changes nothing", async () => {
  const w = await world(triage);
  await w.start("pylon", "ticket", ticket());
  expect(await w.stop()).toBe("saved");
  expect(await w.drain()).toMatchObject({ state: "stopped", steps: { plan: "open" } });
  expect(w.asked).toEqual([]);
  expect((await w.executions()).map(({ state }) => state)).toEqual(["cancelled", "cancelled"]);
  expect(await w.stop()).toBe("This run is closed.");
  expect(
    await w.press(
      () => () => {
        throw new Error("never asked");
      },
      { by: "admin" },
    ),
  ).toBe("This run is closed.");
});
