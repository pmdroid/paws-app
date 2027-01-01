import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { PLAIN, itemLeavingStatusesSteps, outsideOf, type OutsideStatus } from "../src/item-phase";
import { FLOW_RULES } from "../src/issue-flows";
import { leavingStatusOf } from "../src/item-phase/outside";
import {
  detailedStatusOf,
  type Said,
  type StatusFacts,
  type StepFact,
} from "../src/item-phase/status";
import { ownWords } from "../src/workflows";
import { flowFile, issueWorld, labelled, START, workOn, type IssueWorld } from "./issue-flow-world";
import { seed } from "./pglite-fixtures";

const worlds: IssueWorld[] = [];
afterEach(async () => {
  for (const world of worlds.splice(0)) await world.end();
});

const ALL = { workflowWords: true };
const NONE = { workflowWords: false };
const step = (over: Partial<StepFact> = {}): StepFact => ({
  ...{ id: "vault", title: "Roll out to Vault", plugin: "shop", state: "running" },
  ...{ titles: { outside: "Watch the deploy", outsideFile: "Roll out to Vault" } },
  ...{ optional: false, closed: false, again: false, tries: null },
  ...{ ask: null, stuck: null, hold: null, setup: null, sign: null, said: null, since: null },
  ...over,
});
const factsWith = (steps: readonly StepFact[], over: Partial<StatusFacts> = {}): StatusFacts => ({
  work: { state: "active", since: 1, ask: null, hold: null },
  run: { id: "run", ended: null, endedAt: null },
  ...{ seesRun: true, steps, rounds: [], ...over },
});
const said: Said = {
  ...{ code: "shop/watch.stuck", line: "Ada's key was refused by vault-7" },
  ...{ facts: { host: "vault-7" }, detail: "Error: 403 at https://vault-7.internal" },
  ...{
    who: { kind: "team", name: "Team Vault" },
    act: { kind: "open-run", label: "Open", href: "/x" },
  },
};

test("a place outside gets its own line, and that of the workflow file only when an admin allows it", () => {
  const stuck = { ...said, outside: "The server refused the key", outsideFile: "The shop is shut" };
  const leaving = leavingStatusOf(factsWith([step({ state: "failed", stuck })]));
  const status: Omit<OutsideStatus, "line" | "steps"> = {
    ...{ means: "failed", code: "shop/watch.stuck", outcome: null, step: "1" },
    ...{ who: "team", until: null },
  };
  expect(outsideOf(leaving, NONE)).toEqual({
    ...{ ...status, line: "The server refused the key" },
    steps: [{ id: "1", title: "Watch the deploy", means: "failed" }],
  });
  expect(outsideOf(leaving, ALL)).toEqual({
    ...{ ...status, line: "The shop is shut" },
    steps: [{ id: "1", title: "Roll out to Vault", means: "failed" }],
  });
  const named = leavingStatusOf(
    factsWith([step({ state: "failed", stuck: { ...stuck, outsideFile: null } })]),
  );
  expect(outsideOf(named, ALL).line).toBe("The server refused the key");
});

test("words that nobody marked as fit to leave become the plain line of their meaning", () => {
  const { titles: _, ...bare } = step({ state: "failed", stuck: said });
  const facts = factsWith([bare]);
  for (const shares of [NONE, ALL]) {
    const outside = outsideOf(leavingStatusOf(facts), shares);
    expect(outside).toMatchObject({ line: PLAIN.failed, steps: [{ id: "1", title: "Step" }] });
    expect(JSON.stringify(outside)).not.toMatch(/vault|ada|403|open/i);
  }
  /* Security: What may leave is no part of the status that a page or an MCP client gets. */
  const inside = JSON.stringify(
    detailedStatusOf(
      factsWith([
        step({ state: "failed", stuck: { ...said, outside: "Out", outsideFile: "File" } }),
      ]),
    ),
  );
  expect(inside).not.toMatch(/outside|titles|"Out"|"File"|Watch the deploy/);
  const hidden = leavingStatusOf({ ...facts, seesRun: false });
  expect(hidden).toMatchObject({ code: "failed", step: null, steps: [], who: null });
});

test("an issue's own flow shows outside with Paws' titles until its file may be read there", async () => {
  const world = await issueWorld({
    "ask-first.yaml": flowFile("ask-first")
      .replace("use: paws/decision", "title: Ask the Vault team\n    use: paws/decision")
      .replace(
        "implement: { use: paws/implement,",
        'implement: { use: paws/implement, title: Build for Vault, says: { running: "Vault opens" },',
      ),
  });
  worlds.push(world);
  await world.hand("A-1", labelled("A-1", "ask first"));
  await world.settle();
  const { id } = await world.itemOf("A-1");
  const read = async (shares = NONE) => {
    const reads = { flows: FLOW_RULES, words: ownWords, codeHost: "GitHub" };
    const found = await world.db.run((q) =>
      itemLeavingStatusesSteps(q, [id], world.clock.now(), reads),
    );
    return outsideOf(found.get(id)!, shares);
  };
  expect(await read()).toMatchObject({
    ...{ means: "person", code: "decision", line: "Waiting for a decision", who: "starter" },
    ...{ step: "1", steps: [{ title: "Ask a person" }, { title: "Build it" }, {}, {}, {}] },
  });
  expect((await read(ALL)).steps.slice(0, 2)).toMatchObject([
    { title: "Ask the Vault team" },
    { title: "Build for Vault" },
  ]);
  await world.decide("A-1", "go");
  await world.settle();
  const work = await workOn(world, "A-1");
  await work.begin();
  await seed(world.db, (q) =>
    q.orm.insert(q.t.job).values({
      ...{ queue: "item.start", payload: { itemId: id }, status: "running" },
      ...{ runAt: START, lockedUntil: world.clock.now() + 60_000, createdAt: START },
    }),
  );
  expect(await read()).toMatchObject({ means: "working", line: "The agent starts", step: "2" });
  expect(await read(ALL)).toMatchObject({ means: "working", line: "Vault opens", step: "2" });

  await world.db.run((q) =>
    q.exec(
      q.orm
        .update(q.t.workflowStep)
        .set({ state: "failed", reason: "403 at vault-7" })
        .where(eq(q.t.workflowStep.name, "merge")),
    ),
  );
  for (const shares of [NONE, ALL])
    expect(JSON.stringify(await read(shares))).not.toMatch(/403|ada|"bo"/);
});
