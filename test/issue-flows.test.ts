import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  applyWorkItemEvent,
  beginImplementRun,
  FLOW_QUEUE,
  recordConfirmedRemoteMergeSteps,
} from "../src/db";
import { BLOCK, type WorkItemState } from "../src/core";
import { SHIPPED, SHIPPED_FLOW } from "../src/issue-flows";
import { MOST_TEXT } from "../src/issue-flows/flows";
import { closeClosedIssueTasks } from "../src/loop";
import {
  dismissWork,
  refreshWorkFromIssue,
  reviseWork,
  saveAndStartWork,
  startWork,
} from "../src/work-start";
import { outOfBlock, problems } from "../src/workflows/definition";
import { readDefinition } from "../src/workflows/files";
import { createPeople } from "../src/workflows/people";
import issueMatch from "../packages/plugin-issue-match/src/index";
import {
  actor,
  flowFile,
  issue,
  issueWorld,
  labelled,
  REPOSITORY,
  type Files,
  type IssueWorld,
  workOn,
} from "./issue-flow-world";
import { seed } from "./pglite-fixtures";

const worlds: IssueWorld[] = [];
afterEach(async () => {
  for (const world of worlds.splice(0)) await world.end();
});
async function open(files: Files | null, connections = 1): Promise<IssueWorld> {
  const world = await issueWorld(files, { connections, plugins: [issueMatch()] });
  worlds.push(world);
  return world;
}

const DEFAULT = flowFile("default");
const HEAD = "a".repeat(40);
const ASK = flowFile("ask-first");
const FLAGGED = flowFile("flagged");
const ALWAYS_ASK = ASK.replace("with: { label: ask first }", "with: {}");
const TELLS = `${DEFAULT.trimEnd()}
  after: { use: test/after, takes: { merged: merge } }
`;
const ASKED = labelled("A-1", "ask first");
const statesOf = ({ steps }: { steps: Readonly<Record<string, { state: string }>> }) =>
  Object.fromEntries(Object.entries(steps).map(([id, { state }]) => [id, state]));
const DONE = { implement: "done", closeout: "done", pr: "done", merge: "done" };
const BEGUN = { implement: "running", closeout: "open", pr: "open", merge: "open" };

/* Why: The way that the loop takes a piece of work, without an agent. */
async function goTo(world: IssueWorld, key: string, state: WorkItemState) {
  const { id } = await world.itemOf(key);
  const at = { now: world.clock.now() };
  const event = (name: Parameters<typeof applyWorkItemEvent>[2]) =>
    applyWorkItemEvent(world.db, id, name, at);
  if (state === "cancelled") return void (await event("cancel"));
  await beginImplementRun(world.db, id, at.now, { phase: "running", baseSha: "base", turn: 1 });
  if (state === "completed") return void (await event("answer_completed"));
  if (state === "failed") return void (await event("run_failed"));
  await event("turn_ended");
  await event("closeout_accepted");
  if (state === "merged") await event("merge_accepted");
}
async function merge(world: IssueWorld, key: string, mergeSha: string | null) {
  const { id } = await world.itemOf(key);
  await world.db.transaction((q) =>
    recordConfirmedRemoteMergeSteps(q, {
      ...{ itemId: id, repositoryOwner: "acme", repositoryName: "widgets", pullNumber: 7 },
      ...{ pullUrl: "https://example.test/7", mergeSha, confirmedAt: world.clock.now() },
    }),
  );
  await goTo(world, key, "merged");
}

const revoke = (world: IssueWorld, userId: string, revokedAt: number | null) =>
  seed(world.db, (q) =>
    q.orm
      .update(q.t.workspaceMember)
      .set({ revokedAt })
      .where(eq(q.t.workspaceMember.userId, userId)),
  );

test("the person who is asked can change the text, in a flow that names no repositories", async () => {
  const world = await open({ "ask-first.yaml": ASK });
  await world.hand("A-1", ASKED);
  await world.settle();
  const run = await world.runOf("A-1");
  const { contextOf } = world.workflows;
  const people = createPeople({ store: world.db, own: { list: () => [] }, contextOf });
  const { id } = await world.itemOf("A-1");
  const viewer = { ...actor("bo"), keys: [`item:${id}`] };
  const form = (await people.read(viewer, run.id))!.asks[0]!.form!;
  const press = (value: object) =>
    people.press(viewer, run.id, {
      ...{ do: "press", step: "go", choice: "go", seen: run.revision },
      value: { ...form.value, ...value },
    });
  expect(await press({ repository: "acme/api" })).toMatchObject({ kind: "refused" });
  expect(await press({ text: "Sort it by size." })).toMatchObject({ kind: "saved" });
  await world.settle();
  expect(await world.itemOf("A-1")).toMatchObject({ state: "queued" });
  expect((await world.runOf("A-1")).steps.go).toMatchObject({
    gives: { value: { text: "Sort it by size.", repository: REPOSITORY } },
  });
});

test("a long text whose cut falls inside an emoji still starts", async () => {
  const world = await open(null);
  const description = `${"a".repeat(MOST_TEXT - 1)}\u{1F408} and more`;
  const brief = { key: "A-1", title: "Sort A-1", description, labels: [] };
  expect(await world.hand("A-1", { brief })).toEqual({ kind: "started" });
  expect((await world.runOf("A-1")).input).toMatchObject({
    text: `${"a".repeat(MOST_TEXT - 1)}\uFFFD`,
  });
});

describe("which flow an issue takes", () => {
  test("the shipped flow is right by the same rules as a file", async () => {
    const world = await open(null);
    const kit = await world.workflows.kitOf("workspace");
    const flow = { ...SHIPPED_FLOW, steps: { ...SHIPPED_FLOW.steps } } as never;
    expect(problems(kit, flow)).toEqual([]);
    expect(outOfBlock(flow)).toEqual([]);
    for (const [id, text] of [
      ["default", DEFAULT],
      ["ask-first", ASK],
      ["flagged", FLAGGED],
    ] as const)
      expect(Object.keys(readDefinition(kit, text, id).steps)).toContain("implement");
  });

  test("without a configuration repository every issue starts as before, with the shipped flow", async () => {
    const world = await open(null);
    expect(await world.hand("A-1")).toEqual({ kind: "started" });
    expect(await world.itemOf("A-1")).toMatchObject({ state: "queued" });
    expect(await world.startOf("A-1")).toMatchObject({ startedBy: "bo" });
    expect(await world.runOf("A-1")).toMatchObject({
      ...{ workflow: SHIPPED, why: "shipped", commit: null, state: "running" },
    });
    expect(statesOf(await world.runOf("A-1"))).toEqual(BEGUN);
  });

  test("a label wins over default.yaml, and default.yaml over the shipped flow", async () => {
    const world = await open({ "default.yaml": DEFAULT, "ask-first.yaml": ASK });
    expect(await world.hand("A-1", ASKED)).toMatchObject({ kind: "waits" });
    expect(await world.hand("A-2")).toEqual({ kind: "started" });
    expect(await world.runOf("A-1")).toMatchObject({ workflow: "ask-first", why: "label" });
    expect(await world.runOf("A-2")).toMatchObject({ workflow: "default", why: "default" });
    await world.write({ "ask-first.yaml": ASK });
    expect(await world.hand("A-3")).toEqual({ kind: "started" });
    expect(await world.runOf("A-3")).toMatchObject({ workflow: SHIPPED, why: "shipped" });
  });

  test("two flows that fit equally start nothing, and nothing is saved", async () => {
    const other = ASK.replace("ask first", "careful");
    const world = await open({ "ask-first.yaml": ASK, "careful.yaml": other });
    const answer = await world.hand("A-1", labelled("A-1", "ask first", "careful"));
    expect(answer).toEqual({
      kind: "refused",
      reason:
        "Two flows fit the labels of this issue: ask-first, careful. Take one label off and hand it over again.",
      url: "https://paws.test/workflows",
    });
    expect(await world.items()).toEqual([]);
    expect(await world.runs()).toEqual([]);
  });

  test("a team's own default.yaml takes the issues of its repositories, and its people decide", async () => {
    const files = { "default.yaml": DEFAULT, "payments/default.yaml": ALWAYS_ASK };
    const world = await open(files);
    await seed(world.db, (q) =>
      q.orm.insert(q.t.workflowTeam).values({
        ...{ workspaceId: "workspace", name: "payments", repositories: [REPOSITORY] },
        ...{ people: ["cy"] },
      }),
    );
    await world.write(files);
    expect(await world.hand("A-1")).toMatchObject({ kind: "waits" });
    expect(await world.hand("A-2", { repository: "acme/api" })).toEqual({ kind: "started" });
    expect(await world.runOf("A-1")).toMatchObject({ team: "payments", why: "team default" });
    await world.settle();
    expect(await world.decide("A-1", "go", "bo")).toMatchObject({ kind: "refused" });
    expect(await world.decide("A-1", "go", "cy")).toEqual({ kind: "saved" });
    expect(await world.startOf("A-1")).toMatchObject({ startedBy: "bo" });
  });

  test("a flow that names its repositories starts nothing for another one, and says why", async () => {
    const only = (text: string) => `${text}\nrepositories: [Acme/API]\n`;
    const files = { "default.yaml": only(DEFAULT), "ask-first.yaml": only(ASK) };
    const world = await open(files);
    for (const [key, more, flow] of [
      ["A-1", {}, "default"],
      ["A-2", ASKED, "ask-first"],
    ] as const)
      expect(await world.hand(key, more)).toEqual({
        kind: "refused",
        reason: `The workflow ${flow} is only for Acme/API, and this work is in ${REPOSITORY}. Change the work or the workflow and start it again.`,
        url: "https://paws.test/workflows",
      });
    expect(await world.hand("A-3", { repository: undefined })).toMatchObject({
      reason: expect.stringContaining("this work has no repository"),
    });
    expect(await world.items()).toEqual([]);
    expect(await world.runs()).toEqual([]);

    expect(await world.hand("A-4", { repository: "acme/api" })).toEqual({ kind: "started" });
    expect(await world.hand("A-5", { ...ASKED, repository: "acme/api" })).toMatchObject({
      kind: "waits",
    });
    const { id } = await world.itemOf("A-5");
    const moved = await reviseWork(world.db, {
      ...{ actor: actor("bo"), itemId: id, repository: REPOSITORY, now: world.clock.now() },
    });
    expect(moved).toMatchObject({
      ...{ ok: false, refusal: { reason: "flow" } },
    });
    expect(await world.startOf("A-5")).toMatchObject({ repository: "acme/api" });
    expect(await world.runOf("A-5")).toMatchObject({ version: 1 });
  });

  test("a default.yaml that never was right starts nothing and says so", async () => {
    const world = await open({ "default.yaml": DEFAULT.replace("paws/closeout", "paws/nothing") });
    const answer = await world.hand("A-1");
    expect(answer.kind).toBe("refused");
    expect(JSON.stringify(answer)).toContain("default");
    expect(await world.items()).toEqual([]);
  });

  test("a default.yaml that broke later keeps its last right version", async () => {
    const world = await open({ "default.yaml": ALWAYS_ASK.replace("Ask before", "Wait before") });
    await world.write({ "default.yaml": "title: [" });
    expect(await world.hand("A-1")).toMatchObject({ kind: "waits" });
  });

  test("a label flow that never was right starts nothing for its label only", async () => {
    const broken = ASK.replace("paws/closeout", "paws/nothing");
    const world = await open({ "default.yaml": DEFAULT, "ask-first.yaml": broken });
    expect((await world.hand("A-1", ASKED)).kind).toBe("refused");
    expect(await world.hand("A-2")).toEqual({ kind: "started" });
  });

  test("a configuration repository that Paws never read starts nothing", async () => {
    const world = await open(null);
    await seed(world.db, (q) =>
      q.orm.insert(q.t.workflowSource).values({ workspaceId: "workspace", repository: "a/b" }),
    );
    const answer = await world.hand("A-1");
    expect(answer).toMatchObject({ kind: "refused" });
    expect(JSON.stringify(answer)).toContain("could not read the workflows of a/b");
  });

  test("work without an issue takes the default, and never one that asks for a label or a place", async () => {
    const world = await open({});
    await world.team("payments");
    await world.write({
      ...{ "default.yaml": DEFAULT, "ask-first.yaml": ASK },
      "payments/default.yaml": ASK.replace("label: ask first", "from: Payments"),
    });
    const did = await saveAndStartWork(world.db, {
      ...{ actor: actor("bo"), title: "By hand", brief: "Do it.", repository: REPOSITORY },
      idempotencyKey: "signal:sentry",
    });
    expect(did).toMatchObject({ ok: true, started: true });
    expect(await world.runs()).toMatchObject([{ workflow: "default", why: "default" }]);
  });
});

describe("an issue that waits for a yes", () => {
  const asked = async (connections?: number) => {
    const world = await open({ "default.yaml": DEFAULT, "ask-first.yaml": ASK }, connections);
    const answer = await world.hand("A-1", ASKED);
    await world.settle();
    return { world, answer };
  };

  test("nothing starts before the yes, whoever asks", async () => {
    const { world, answer } = await asked();
    const { id } = await world.itemOf("A-1");
    expect(answer).toEqual({ kind: "waits", url: "https://paws.test/issues/A-1" });
    expect((await world.runOf("A-1")).state).toBe("waiting");
    for (const fromDashboardProposals of [true, false])
      expect(
        await startWork(world.db, { actor: actor("ada"), itemId: id, fromDashboardProposals }),
      ).toEqual({
        ok: false,
        refusal: { reason: "flow", message: "This work waits for its flow." },
      });
    expect(await world.hand("A-1", ASKED, "nobody")).toMatchObject({ kind: "refused", url: null });
    expect(await world.hand("A-1", ASKED, "cy")).toMatchObject({ kind: "waits" });
    await world.settle();
    expect((await world.itemOf("A-1")).state).toBe("proposed");
    expect(await world.runs()).toHaveLength(1);
  });

  test("the yes starts the agent once, on the account of whoever handed it over", async () => {
    const { world } = await asked();
    const { revision } = await world.runOf("A-1");
    const pressed = [
      await world.decide("A-1", "go", "cy", undefined, revision),
      await world.decide("A-1", "go", "ada", undefined, revision),
    ];
    expect(pressed.map(({ kind }) => kind)).toEqual(["saved", "refused"]);
    expect(await world.itemOf("A-1")).toMatchObject({ state: "queued" });
    expect(await world.startOf("A-1")).toMatchObject({ startedBy: "bo" });
    const run = await world.runOf("A-1");
    expect(statesOf(run)).toEqual({ go: "done", ...BEGUN });
    expect(run.steps.go!.by).toBe("cy");
  });

  test("what the person changed is what the agent gets", async () => {
    const { world } = await asked();
    const input = (await world.runOf("A-1")).input as object;
    await world.decide("A-1", "go", "bo", { ...input, title: "Sort by size", text: "By size." });
    const item = await world.itemOf("A-1");
    expect(item).toMatchObject({ state: "queued", title: "Sort by size" });
    expect(item.brief?.issue?.description).toBe("By size.");
  });

  test("a yes never starts a text that it did not show, also when nobody told Paws of the change", async () => {
    const { world } = await asked();
    const { id } = await world.itemOf("A-1");
    await seed(world.db, (q) =>
      q.orm.update(q.t.workItem).set({ title: "Delete it all" }).where(eq(q.t.workItem.id, id)),
    );
    expect(await world.decide("A-1", "go")).toEqual({ kind: "saved" });
    await world.settle();
    expect((await world.runOf("A-1")).steps.implement).toMatchObject({
      ...{ state: "failed", reason: "The work changed. Start it again." },
    });
    expect(await world.itemOf("A-1")).toMatchObject({ state: "proposed" });
  });

  test("Not now closes the work, and Start fresh begins again", async () => {
    const { world } = await asked();
    expect(await world.decide("A-1", "nothing")).toEqual({ kind: "saved" });
    expect((await world.itemOf("A-1")).state).toBe("cancelled");
    expect((await world.runOf("A-1")).endedAt).not.toBeNull();
    expect(await world.hand("A-1", { ...ASKED, freshStartKey: "fresh:1" })).toMatchObject({
      kind: "waits",
    });
    expect(await world.items()).toHaveLength(2);
    expect(await world.runs()).toHaveLength(2);
  });

  test("a new text closes the old question, from the tracker and from Paws", async () => {
    const { world } = await asked();
    const first = await world.runOf("A-1");
    const { issue: at, brief } = issue("A-1", ASKED);
    const text = (description: string, labels = brief.labels) => ({
      ...{ instance: "fake", issue: at },
      read: async () => ({ issue: at, brief: { ...brief, description, labels }, blockedBy: null }),
    });
    await refreshWorkFromIssue(world.db, text("Sort it by colour.", ["other"]), () =>
      world.clock.now(),
    );
    expect((await world.runOf("A-1")).id).toBe(first.id);
    await refreshWorkFromIssue(world.db, text("Sort it by weight."), () => world.clock.now());
    await world.settle();
    const second = await world.runOf("A-1");
    expect(second).toMatchObject({ version: 2, state: "waiting", workflow: "ask-first" });
    expect((await world.runs())[0]).toMatchObject({ closed: "replaced" });
    expect(second.input).toMatchObject({ text: "Sort it by weight." });
    const { id } = await world.itemOf("A-1");
    const asBo = { actor: actor("bo"), now: world.clock.now() };
    const did = await reviseWork(world.db, { ...asBo, itemId: id, title: "Weigh it" });
    expect(did.ok).toBe(true);
    await world.settle();
    expect(await world.runOf("A-1")).toMatchObject({ version: 3, input: { title: "Weigh it" } });
    await world.decide("A-1", "go");
    expect((await world.itemOf("A-1")).state).toBe("queued");
  });

  test("a closed issue and Dismiss end the run", async () => {
    const { world } = await asked();
    const now = () => world.clock.now();
    await closeClosedIssueTasks(
      world.db,
      {
        ...{ kind: "issue_closed", outcome: "cancelled", closedAtMs: now() + 1 },
        issue: {
          ...{ source: "fake", sourceName: "Fake", externalId: "id-A-1" },
          ...{ key: "A-1", organizationId: null },
        },
      },
      { now, notify: () => undefined },
    );
    expect((await world.itemOf("A-1")).state).toBe("cancelled");
    await world.settle();
    expect(await world.runOf("A-1")).toMatchObject({ closed: "stopped" });
    await world.hand("A-2", labelled("A-2", "ask first"));
    await world.settle();
    const { id } = await world.itemOf("A-2");
    expect(
      (await dismissWork(world.db, { actor: actor("bo"), itemId: id, now: world.clock.now() })).ok,
    ).toBe(true);
    await world.settle();
    expect(await world.runOf("A-2")).toMatchObject({ closed: "stopped" });
    expect(await world.decide("A-2", "go")).toMatchObject({ kind: "refused" });
  });

  test("a member who lost access can't start it, and somebody else hands it over again", async () => {
    const { world } = await asked();
    await revoke(world, "bo", 5);
    expect(await world.decide("A-1", "go", "bo")).toMatchObject({ kind: "refused" });
    expect(await world.decide("A-1", "go", "cy")).toEqual({ kind: "saved" });
    const failed = await world.runOf("A-1");
    expect(failed.steps.implement).toMatchObject({ state: "failed", by: "bo" });
    expect(failed.state).toBe("stopped");
    expect((await world.itemOf("A-1")).state).toBe("proposed");
    expect(await world.retry("A-1", "implement")).toEqual({ kind: "saved" });
    expect((await world.runOf("A-1")).steps.implement).toMatchObject({ state: "failed", by: "bo" });
    expect(await world.hand("A-1", ASKED, "cy")).toMatchObject({ kind: "waits" });
    await world.settle();
    expect(await world.startOf("A-1")).toMatchObject({ startedBy: "cy" });
    expect(statesOf(await world.runOf("A-1"))).toMatchObject({ implement: "running" });
  });

  test("a yes stops counting when the person who gave it may no longer start work", async () => {
    const { world } = await asked();
    await revoke(world, "bo", 5);
    await world.decide("A-1", "go", "cy");
    await revoke(world, "bo", null);
    await revoke(world, "cy", 5);
    await world.retry("A-1", "implement");
    const { implement } = (await world.runOf("A-1")).steps;
    expect(implement).toMatchObject({
      ...{ state: "failed", by: "bo" },
      reason: "Only people who may see this work and start work can do this.",
    });
    await revoke(world, "cy", null);
    await world.hand("A-1", ASKED);
    await world.settle();
    expect((await world.itemOf("A-1")).state).toBe("queued");
  });

  test("a plan with a flag reaches the agent, and its steps after the merge run once", async () => {
    const world = await open({ "default.yaml": DEFAULT, "flagged.yaml": FLAGGED });
    await world.hand("A-1", labelled("A-1", "flagged"));
    await world.settle();
    const { steps, state } = await world.runOf("A-1");
    expect(state).toBe("waiting");
    await world.decide("A-1", "go", "bo", steps.triage!.gives);
    const item = await world.itemOf("A-1");
    expect(item.state).toBe("queued");
    expect(item.brief?.issue?.description).toContain("Planned: Sort it by colour.");
    expect(item.brief?.issue?.description).toContain("`colour-sort`");
    await merge(world, "A-1", "f".repeat(40));
    await world.settle();
    expect(world.told).toEqual(["f".repeat(40)]);
    expect((await world.runOf("A-1")).state).toBe("done");
  });
});

const LONG = `${"a".repeat(MOST_TEXT)} and the end`;
async function longWork() {
  const world = await open({ "flagged.yaml": FLAGGED.replace("test/plan", "test/flag") });
  const brief = {
    ...{ key: "A-1", title: "Sort A-1", description: LONG, labels: ["flagged"] },
    acceptanceCriteria: "It is sorted.",
  };
  await world.hand("A-1", { brief });
  await world.settle();
  return { world, plan: (await world.runOf("A-1")).steps.triage!.gives as object };
}

test("a plan that only adds a flag leaves a long text and its criteria whole", async () => {
  const { world, plan } = await longWork();
  expect(await world.decide("A-1", "go", "bo", plan)).toEqual({ kind: "saved" });
  const saved = (await world.itemOf("A-1")).brief!.issue!;
  expect(saved.description).toStartWith(`${LONG}\n`);
  expect(saved.description).toContain("`colour-sort`");
  expect(saved.acceptanceCriteria).toBe("It is sorted.");
});

test("a long title whose cut falls inside an emoji still starts", async () => {
  const world = await open(null);
  const title = `${"a".repeat(199)}\u{1F408} and more`;
  const brief = { key: "A-1", title, description: "Sort it.", labels: [] };
  expect(await world.hand("A-1", { brief })).toEqual({ kind: "started" });
  expect((await world.itemOf("A-1")).title).toBe(`${"a".repeat(199)}\uFFFD`);
});

test("a title that work can't have is refused before the yes counts", async () => {
  const world = await open({ "ask-first.yaml": ASK });
  await world.hand("A-1", ASKED);
  await world.settle();
  const plan = (await world.runOf("A-1")).input as object;
  const go = (title: string) => world.decide("A-1", "go", "bo", { ...plan, title });
  expect(await go("a".repeat(201))).toMatchObject({ kind: "refused" });
  expect(await go("a".repeat(200))).toEqual({ kind: "saved" });
  expect((await world.itemOf("A-1")).state).toBe("queued");
});

test.each([true, false])("the page says that a text goes on (%p)", async (long) => {
  const world = await open({ "ask-first.yaml": ASK });
  const description = long ? LONG : "Short.";
  const brief = { key: "A-1", title: "Sort A-1", description, labels: ["ask first"] };
  await world.hand("A-1", { brief });
  await world.settle();
  const { contextOf } = world.workflows;
  const people = createPeople({ store: world.db, own: { list: () => [] }, contextOf });
  const viewer = { ...actor("bo"), keys: [`item:${(await world.itemOf("A-1")).id}`] };
  const { missing } = (await people.read(viewer, (await world.runOf("A-1")).id))!.asks[0]!;
  expect(missing).toEqual(long ? [expect.stringContaining("The end of the text.")] : []);
});

test("a person can't cut a long text that a step passed on", async () => {
  const { world, plan } = await longWork();
  await world.decide("A-1", "go", "bo", { ...plan, text: "Only the beginning." });
  expect((await world.runOf("A-1")).steps.implement).toMatchObject({
    ...{ state: "failed", reason: expect.stringContaining("too long to change it here") },
  });
});

describe("sub-issues", () => {
  const child = (key: string) => {
    const { issue: at, brief } = issue(key);
    return { issue: at, brief, closingLine: `Closes ${key}` };
  };
  const children = ["B-1", "B-2", "B-3"].map(child);

  const statesByKey = async (world: IssueWorld) =>
    Object.fromEntries((await world.items()).map(({ issue: of, state }) => [of!.key, state]));

  test("start with their parent, each with the four steps of its own flow", async () => {
    const world = await open({ "default.yaml": DEFAULT });
    expect(await world.hand("A-1", { children })).toEqual({ kind: "started" });
    expect(await world.runs()).toHaveLength(4);
    for (const key of ["A-1", "B-1", "B-2", "B-3"]) {
      expect((await world.itemOf(key)).state).toBe("queued");
      expect(statesOf(await world.runOf(key))).toEqual(BEGUN);
    }
  });

  test("wait with their parent, and its yes doesn't count for them", async () => {
    const world = await open({ "default.yaml": ALWAYS_ASK });
    expect(await world.hand("A-1", { children })).toMatchObject({ kind: "waits" });
    await world.settle();
    expect((await world.items()).map(({ state }) => state)).toEqual(Array(4).fill("proposed"));
    expect(await world.runs()).toHaveLength(1);
    const { id } = await world.itemOf("B-1");
    expect(await startWork(world.db, { actor: actor("ada"), itemId: id })).toMatchObject({
      refusal: { reason: "flow", message: "This belongs to work that waits for its flow." },
    });
    await goTo(world, "B-2", "cancelled");
    expect(await world.decide("A-1", "go")).toEqual({ kind: "saved" });
    await world.settle();
    const waiting: Awaited<ReturnType<typeof statesByKey>> = {
      ...{ "A-1": "queued", "B-1": "proposed", "B-2": "cancelled", "B-3": "proposed" },
    };
    expect(await statesByKey(world)).toEqual(waiting);
    expect(await world.runs()).toHaveLength(3);
    expect(await world.decide("B-1", "go")).toEqual({ kind: "saved" });
    expect(await statesByKey(world)).toEqual({ ...waiting, "B-1": "queued" });
  });

  test("a label on one picks another flow for that one alone, and the others go on", async () => {
    const world = await open({ "default.yaml": DEFAULT, "ask-first.yaml": ASK });
    const asks = { ...children[1]!, brief: labelled("B-2", "ask first").brief! };
    const given = [children[0]!, asks, children[2]!];
    expect(await world.hand("A-1", { children: given })).toEqual({ kind: "started" });
    await world.settle();
    expect(await statesByKey(world)).toEqual({
      ...{ "A-1": "queued", "B-1": "queued", "B-2": "proposed", "B-3": "queued" },
    });
    expect((await world.runOf("B-2")).workflow).toBe("ask-first");
    expect((await world.runOf("B-1")).workflow).toBe("default");
    const work = await workOn(world, "B-1");
    await work.begin();
    await work.event("turn_ended");
    await work.pass(HEAD);
    expect(await work.states()).toMatchObject({ implement: "done", closeout: "done" });
    expect(await world.decide("B-2", "nothing")).toEqual({ kind: "saved" });
    await world.settle();
    expect(await statesByKey(world)).toMatchObject({ "A-1": "queued", "B-2": "cancelled" });
  });

  test("two flows that fit one of them start nothing, and a hand-over after the fix starts all", async () => {
    const files = { "default.yaml": DEFAULT, "ask-first.yaml": ASK, "flagged.yaml": FLAGGED };
    const world = await open(files);
    const both = { ...children[1]!, brief: labelled("B-2", "ask first", "flagged").brief! };
    const refused = await world.hand("A-1", { children: [children[0]!, both, children[2]!] });
    expect(refused).toMatchObject({
      kind: "refused",
      reason: expect.stringContaining("B-2 can't start. Two flows fit the labels of this issue"),
    });
    expect(await world.items()).toEqual([]);
    expect(await world.hand("A-1", { children })).toEqual({ kind: "started" });
    expect(await world.runs()).toHaveLength(4);
  });

  test("the refusal of one holds back the yes for its parent, and Retry starts all", async () => {
    const world = await open({ "default.yaml": ALWAYS_ASK, "ask-first.yaml": ASK });
    const label = { ...children[0]!, brief: labelled("B-1", "ask first").brief! };
    await world.hand("A-1", { children: [label, children[1]!] });
    await world.settle();
    await world.write({ "default.yaml": ALWAYS_ASK, "ask-first.yaml": ASK, "more.yaml": ASK });
    await world.decide("A-1", "go");
    expect((await world.runOf("A-1")).steps.implement).toMatchObject({
      state: "failed",
      reason: expect.stringContaining("B-1 can't start."),
    });
    expect((await world.items()).map(({ state }) => state)).toEqual(Array(3).fill("proposed"));
    expect(await world.runs()).toHaveLength(1);
    await world.write({ "default.yaml": DEFAULT, "ask-first.yaml": ASK });
    expect(await world.retry("A-1", "implement")).toEqual({ kind: "saved" });
    await world.settle();
    expect(await statesByKey(world)).toEqual({
      ...{ "A-1": "queued", "B-1": "proposed", "B-2": "queued" },
    });
  });

  test("one that waited for its own yes begins again with its new parent", async () => {
    const world = await open({ "default.yaml": DEFAULT, "ask-first.yaml": ASK });
    await world.hand("B-1", labelled("B-1", "ask first"));
    await world.settle();
    const alone = await world.runOf("B-1");
    world.clock.advance(1_000);
    expect(await world.hand("A-1", { children })).toEqual({ kind: "started" });
    await world.settle();
    expect((await world.items()).map(({ state }) => state)).toEqual(Array(4).fill("queued"));
    expect((await world.runs()).find(({ id }) => id === alone.id)).toMatchObject({
      closed: "replaced",
    });
    expect(await world.runOf("B-1")).toMatchObject({ workflow: "default", endedAt: null });
  });

  test("one that comes to a started parent gets one run, also from two control planes", async () => {
    const world = await open({ "default.yaml": DEFAULT }, 2);
    expect(await world.hand("A-1")).toEqual({ kind: "started" });
    const given = { children: [children[0]!] };
    const handed = await Promise.all([world.hand("A-1", given), world.hand("A-1", given)]);
    expect(handed).toEqual([{ kind: "started" }, { kind: "started" }]);
    expect(await statesByKey(world)).toEqual({ "A-1": "queued", "B-1": "queued" });
    const { id } = await world.itemOf("B-1");
    expect((await world.runs()).filter(({ itemId }) => itemId === id)).toHaveLength(1);

    expect(await world.hand("A-1", { children: children.slice(0, 2) })).toEqual({
      kind: "started",
    });
    expect(await statesByKey(world)).toEqual({ "A-1": "queued", "B-1": "queued", "B-2": "queued" });
    expect(await world.runs()).toHaveLength(3);
  });

  test("Not now closes them too", async () => {
    const world = await open({ "default.yaml": ALWAYS_ASK });
    await world.hand("A-1", { children });
    await world.settle();
    await world.decide("A-1", "nothing");
    expect((await world.items()).map(({ state }) => state)).toEqual(Array(4).fill("cancelled"));
  });
});

describe("how the work ends its flow", () => {
  test("a fix keeps the same run, and a merge finishes it once", async () => {
    const world = await open({ "default.yaml": TELLS });
    await world.hand("A-1");
    const { id } = await world.itemOf("A-1");
    const at = { now: world.clock.now() };
    await beginImplementRun(world.db, id, at.now, { phase: "running", baseSha: "base", turn: 1 });
    await applyWorkItemEvent(world.db, id, "turn_ended", at);
    await applyWorkItemEvent(world.db, id, "closeout_accepted", at);
    await applyWorkItemEvent(world.db, id, "restart", at);
    await world.settle();
    expect(statesOf(await world.runOf("A-1"))).toEqual({ ...BEGUN, after: "open" });
    await merge(world, "A-1", "a".repeat(40));
    await world.settle();
    const run = await world.runOf("A-1");
    expect(statesOf(run)).toEqual({ ...DONE, after: "done" });
    expect(run.steps.merge!.gives).toMatchObject({
      ...{ repository: REPOSITORY, base: "base", merged: "a".repeat(40) },
      link: "https://example.test/7",
    });
    expect(await world.runs()).toHaveLength(1);
    await world.workflows.follow(run.id);
    await world.settle();
    expect(world.told).toEqual(["a".repeat(40)]);
  });

  test("a merge without a known commit asks the code host, only when a step needs it", async () => {
    const world = await open({ "default.yaml": TELLS });
    await world.hand("A-1");
    world.mergedAt("b".repeat(40));
    await merge(world, "A-1", null);
    await world.settle();
    expect(world.told).toEqual(["b".repeat(40)]);
    await world.write({ "default.yaml": DEFAULT });
    await world.hand("A-2");
    world.mergedAt(null);
    await merge(world, "A-2", null);
    await world.settle();
    expect(await world.runOf("A-2")).toMatchObject({ state: "done" });
    expect(statesOf(await world.runOf("A-2"))).toEqual(DONE);
  });

  test("work without a change skips the merge and what rests on it", async () => {
    const world = await open({ "default.yaml": TELLS });
    await world.hand("A-1");
    await goTo(world, "A-1", "completed");
    await world.settle();
    const run = await world.runOf("A-1");
    expect(run.state).toBe("done");
    expect(statesOf(run)).toEqual({
      ...{ implement: "done", closeout: "done", pr: "skipped", merge: "skipped" },
      after: "skipped",
    });
    expect(run.steps.merge!.reason).toBe("Nothing was merged.");
    expect(world.told).toEqual([]);
  });

  test("cancelled work closes the run, and failed work leaves it open for a restart", async () => {
    const world = await open({ "default.yaml": TELLS });
    await world.hand("A-1");
    await goTo(world, "A-1", "cancelled");
    await world.settle();
    expect(await world.runOf("A-1")).toMatchObject({ closed: "stopped" });
    await world.hand("A-2");
    await goTo(world, "A-2", "failed");
    await world.settle();
    expect(await world.runOf("A-2")).toMatchObject({
      ...{ state: "stopped", closed: null, endedAt: null },
      steps: { implement: { state: "failed" } },
    });
    const { id } = await world.itemOf("A-2");
    await applyWorkItemEvent(world.db, id, "restart", { now: world.clock.now() });
    await merge(world, "A-2", "c".repeat(40));
    await world.settle();
    expect(world.told).toEqual(["c".repeat(40)]);
    expect(await world.runs()).toHaveLength(2);
  });

  test("a person can't stop the run while the agent works", async () => {
    const world = await open({ "default.yaml": DEFAULT });
    await world.hand("A-1");
    expect(await world.stop("A-1")).toEqual({
      ...{ kind: "refused" },
      reason: "Paws works on this already. Stop it on the page of the work.",
    });
  });

  test("a wake that got lost is repaired, for a start and for an end", async () => {
    const world = await open({ "default.yaml": TELLS, "ask-first.yaml": ASK });
    const lose = () =>
      seed(world.db, (q) => q.orm.delete(q.t.job).where(eq(q.t.job.queue, FLOW_QUEUE)));
    await world.hand("A-1");
    await merge(world, "A-1", "d".repeat(40));
    await world.hand("A-2", labelled("A-2", "ask first"));
    await lose();
    await world.settle();
    expect(world.told).toEqual([]);
    expect(statesOf(await world.runOf("A-2")).go).toBe("open");
    await world.workflows.repair();
    await world.settle();
    expect(world.told).toEqual(["d".repeat(40)]);
    expect(statesOf(await world.runOf("A-2")).go).toBe("open");
    world.clock.advance(61_000);
    await world.workflows.repair();
    await world.workflows.repair();
    await world.settle();
    expect(world.told).toEqual(["d".repeat(40)]);
    expect(statesOf(await world.runOf("A-2")).go).toBe("asking");
  });

  test("Start fresh after a merge picks the flow again", async () => {
    const world = await open({ "default.yaml": DEFAULT });
    await world.hand("A-1");
    await merge(world, "A-1", "e".repeat(40));
    await world.settle();
    await world.write({ "default.yaml": ALWAYS_ASK });
    expect(await world.hand("A-1", { freshStartKey: "fresh:2" })).toMatchObject({ kind: "waits" });
    expect((await world.runs()).map(({ itemId }) => itemId)).toHaveLength(2);
  });

  test("the four steps stand in a flow all once and in order", async () => {
    const world = await open(null);
    const kit = await world.workflows.kitOf("workspace");
    const missing = DEFAULT.replace(/ {2}merge:[\s\S]*$/, "");
    expect(() => readDefinition(kit, missing, "default")).toThrow(BLOCK.join(", "));
    const between = TELLS.replace("takes: { merged: merge }", "takes: { merged: pr }");
    expect(() => readDefinition(kit, between, "default")).toThrow("merged needs merged@1");
    expect(() => readDefinition(kit, flowFile("ask-after"), "ask-after")).not.toThrow();
  });
});

describe("the guide", () => {
  const guide = readFileSync(join(import.meta.dir, "../docs/issue-flows.md"), "utf8");
  /* Why: The last one shows a single step of a file, not a whole file. */
  const shown = Map.groupBy(
    [...guide.matchAll(/```yaml\n([\s\S]*?)```/g)].map(([, text]) => text!),
    (text) => text.startsWith("implement:"),
  );
  const examples = shown.get(false)!;

  test("its examples are files that Paws takes, and do what it says", async () => {
    expect(examples).toHaveLength(5);
    const world = await open({
      ...{ "default.yaml": examples[0]!, "ask-first.yaml": examples[1]! },
      "ask-after.yaml": examples[2]!,
    });
    const kit = await world.workflows.kitOf("workspace");
    readDefinition(kit, examples[3]!, "default");
    readDefinition(kit, examples[4]!, "match-first");
    const { title: _, ...normal } = readDefinition(kit, examples[0]!, "default");
    const { title: __, ...shipped } = SHIPPED_FLOW;
    expect(JSON.parse(JSON.stringify(normal))).toMatchObject(shipped);
    expect(await world.hand("A-1", ASKED)).toMatchObject({ kind: "waits" });
    expect(await world.hand("A-2")).toEqual({ kind: "started" });
    await world.settle();
    await world.decide("A-1", "go");
    expect((await world.itemOf("A-1")).state).toBe("queued");
    await world.hand("A-3", labelled("A-3", "ask after"));
    await world.settle();
    const work = await workOn(world, "A-3");
    await work.begin();
    await work.commit(HEAD);
    await work.event("turn_ended");
    await work.pass(HEAD);
    expect(await work.states()).toMatchObject({ closeout: "done", ok: "asking", pr: "open" });
    expect(await work.hold("pull", HEAD)).not.toBeNull();
    await world.answer("A-3", "ok", "go");
    expect(await work.hold("pull", HEAD)).toBeNull();
    await work.publish(HEAD);
    expect(await work.states()).toMatchObject({ pr: "done", merge: "running" });
    expect(await work.hold("merge", HEAD)).toBeNull();
  });

  test("its step with other words is right in a whole file", async () => {
    const world = await open({ "default.yaml": DEFAULT });
    const kit = await world.workflows.kitOf("workspace");
    const [says] = shown.get(true)!;
    const step = says!.replace(/^/gm, "  ").trimEnd();
    const whole = DEFAULT.replace(/^  implement:\n(?:    .*\n|\n)*/m, `${step}\n`);
    expect(whole).toContain("writes the shop's code");
    expect(readDefinition(kit, whole, "default").steps).toMatchObject({
      implement: { says: { building: "{agent} writes the shop's code" } },
    });
  });

  test("it names every part that an issue brings", async () => {
    for (const part of [...BLOCK, "paws/issue"]) expect(guide).toContain(part);
  });
});

describe.if(!!process.env.PAWS_TEST_DATABASE_URL)("on several control planes", () => {
  test("one issue handed over twice at once gives one work, one run and one agent", async () => {
    const world = await open({ "default.yaml": DEFAULT, "ask-first.yaml": ASK }, 6);
    for (const [key, more] of [
      ["A-1", {}],
      ["A-2", labelled("A-2", "ask first")],
    ] as const) {
      const answers = await Promise.all([
        world.hand(key, more, "bo"),
        world.hand(key, more, "cy"),
        world.hand(key, more, "bo"),
      ]);
      expect(new Set(answers.map(({ kind }) => kind)).size).toBe(1);
    }
    expect(await world.items()).toHaveLength(2);
    expect(await world.runs()).toHaveLength(2);
  });

  test("a press, a new text, a close and a wake at the same moment never lock each other out", async () => {
    const world = await open({ "default.yaml": ASK.replace("with: { label: ask first }", "") }, 8);
    const planes = [await world.plane("two"), await world.plane("three")];
    for (let round = 0; round < 12; round++) {
      const key = `R-${round}`;
      await world.hand(key, { children: [] });
      await world.settle();
      const { id } = await world.itemOf(key);
      const run = await world.runOf(key);
      const { issue: at, brief } = issue(key);
      await Promise.all([
        world.decide(key, "go"),
        refreshWorkFromIssue(
          world.db,
          {
            ...{ instance: "fake", issue: at },
            read: async () => ({ issue: at, brief: { ...brief, description: "Other." } }),
          },
          () => world.clock.now(),
        ),
        world.hand(key, {}, "cy"),
        startWork(world.db, { actor: actor("ada"), itemId: id }),
        planes[0]!.workflows.follow(run.id),
        planes[1]!.workflows.follow(run.id),
        ...(round % 3
          ? []
          : [dismissWork(world.db, { actor: actor("bo"), itemId: id, now: world.clock.now() })]),
      ]);
      await Promise.all(planes.map((plane) => plane.settle()));
      const unended = (await world.runs()).filter((one) => one.itemId === id && !one.endedAt);
      expect(unended.length).toBeLessThanOrEqual(1);
      const { state } = await world.itemOf(key);
      expect(["proposed", "queued", "cancelled"]).toContain(state);
      if (state === "queued")
        expect(statesOf(await world.runOf(key))).toMatchObject({
          go: "done",
          implement: "running",
        });
      if (state === "cancelled") expect(unended).toEqual([]);
    }
  }, 60_000);
});
