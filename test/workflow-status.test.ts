import { afterEach, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import {
  addWorkflowRunSteps,
  executionJobKey,
  newestFlowHeadsSteps,
  sayWorkflowStepSteps,
  syncSteps,
  workflowHeadsSteps,
  workflowRunSteps,
  type Db,
  type Q,
  type StatusRunHead,
  type WorkflowSaid,
  type WorkflowStepRow,
} from "../src/db";
import {
  itemDetailedStatusesSteps,
  OWN_TITLES,
  PLAIN,
  runStatusesSteps,
  type StatusReads,
} from "../src/item-phase";
import { dashboardPath } from "../src/dashboard-links";
import { FLOW_RULES, leaveFlowSteps } from "../src/issue-flows";
import { ownWords, runsSeenSteps } from "../src/workflows";
import { personRefusalSteps, seesRunSteps } from "../src/workflows/access";
import type { Definition } from "../src/workflows/definition";
import { ownParts } from "../src/workflows/own-steps";
import { flowFile, issueWorld, labelled, START, workOn, type IssueWorld } from "./issue-flow-world";
import { insertWorkItem, seed } from "./pglite-fixtures";

const worlds: IssueWorld[] = [];
afterEach(async () => {
  for (const world of worlds.splice(0)) await world.end();
});
async function open(files: Record<string, string> | null = null) {
  const world = await issueWorld(files);
  worlds.push(world);
  return world;
}

const readsFor = (userId: string, over: Partial<StatusReads> = {}): StatusReads => ({
  ...{ runnerNames: "all", issues: "all", accessDetail: false },
  ...{ viewer: { userId, admin: userId === "ada" }, flows: FLOW_RULES, path: dashboardPath },
  ...{ words: ownWords, codeHost: "GitHub" },
  runs: (q, runs) => runsSeenSteps(q, runs, userId),
  ...over,
});
const reader =
  (world: IssueWorld, id: string) =>
  async (userId = "ada", over: Partial<StatusReads> = {}) =>
    (
      await world.db.run((q) =>
        itemDetailedStatusesSteps(q, [id], world.clock.now(), readsFor(userId, over)),
      )
    ).get(id)!;

test("Paws' own steps have the names that the run page shows", () => {
  const never = async () => {
    throw new Error("Nobody asked for this.");
  };
  const { steps } = ownParts({ save: never, start: never });
  expect(OWN_TITLES).toEqual(
    Object.fromEntries(Object.entries(steps).map(([name, { title }]) => [`paws/${name}`, title])),
  );
});

test("an issue that waits for a person before its start is not just 'Not started'", async () => {
  const world = await open({ "ask-first.yaml": flowFile("ask-first") });
  await world.hand("A-1", labelled("A-1", "ask first"));
  await world.settle();
  const { id } = await world.itemOf("A-1");
  const run = await world.runOf("A-1");
  const status = reader(world, id);

  expect(await status("bo")).toMatchObject({
    ...{ means: "person", code: "decision", outcome: null, who: { kind: "you" } },
    act: { kind: "open-run", href: `/dashboard/workflows/runs/${run.id}` },
    step: { run: run.id, id: "go", title: "Ask a person", plugin: null },
  });
  expect(await status("ada")).toMatchObject({ who: { kind: "starter" } });
  expect((await status()).steps.map((step) => [step.id, step.means, step.asks])).toEqual([
    ["go", "person", true],
    ["implement", "not_started", false],
    ["closeout", "not_started", false],
    ["pr", "not_started", false],
    ["merge", "not_started", false],
  ]);

  const hidden = await status("cy", { runs: () => syncSteps(() => new Map()) });
  expect(hidden).toMatchObject({
    ...{ means: "person", line: PLAIN.person, steps: [], step: null, who: null, act: null },
  });
});

test("the status follows the work past a step that stands between Closeout and the pull request", async () => {
  const world = await open({ "ask-after.yaml": flowFile("ask-after") });
  await world.hand("A-1", labelled("A-1", "ask after"));
  await world.settle();
  const work = await workOn(world, "A-1");
  const status = reader(world, work.id);
  const now = async () => {
    const { means, step } = await status();
    return [step?.id, means];
  };
  await work.begin();
  expect(await now()).toEqual(["implement", "unknown"]);
  await seed(world.db, (q) =>
    q.orm.insert(q.t.job).values({
      ...{ queue: "item.start", payload: { itemId: work.id }, status: "running" },
      ...{ runAt: START, lockedUntil: world.clock.now() + 60_000, createdAt: START },
    }),
  );
  expect(await now()).toEqual(["implement", "working"]);
  await work.commit("a".repeat(40));
  await work.event("turn_ended");
  /* Invariant: The run didn't take it in yet, and the status is right already. */
  expect((await status()).step?.id).toBe("closeout");
  await work.states();
  await work.pass("a".repeat(40));
  await work.states();
  expect(await now()).toEqual(["ok", "person"]);
  expect((await status()).steps.map(({ id }) => id)).toEqual(
    expect.arrayContaining(["implement", "closeout", "ok", "pr", "land", "merge", "after"]),
  );
  await world.answer("A-1", "ok", "go");
  await world.settle();
  expect((await status()).step?.id).toBe("pr");
});

test("the lines of Paws' four steps come from the workflow file of the run, and only the status has them", async () => {
  const file = flowFile("ask-first").replace(
    "implement: { use: paws/implement,",
    'implement: { use: paws/implement, says: { running: "The shop is opened" },',
  );
  const world = await open({ "ask-first.yaml": file });
  await world.hand("A-1", labelled("A-1", "ask first"));
  await world.settle();
  await world.decide("A-1", "go");
  await world.settle();
  const work = await workOn(world, "A-1");
  await work.begin();
  await seed(world.db, (q) =>
    q.orm.insert(q.t.job).values({
      ...{ queue: "item.start", payload: { itemId: work.id }, status: "running" },
      ...{ runAt: START, lockedUntil: world.clock.now() + 60_000, createdAt: START },
    }),
  );
  expect(await reader(world, work.id)()).toMatchObject({
    ...{ means: "working", code: "paws/implement.running", line: "The shop is opened" },
  });
  /* Invariant: The page of the run would show this line as long as the agent builds. */
  const shown = (await world.page("A-1")).steps.find(({ name }) => name === "implement")!;
  expect(shown.says).toBeNull();
});

test("work whose run was replaced goes on without it, and the old run asks nobody any more", async () => {
  const world = await open({ "ask-first.yaml": flowFile("ask-first") });
  await world.hand("B-1", labelled("B-1", "ask first"));
  await world.settle();
  const { id } = await world.itemOf("B-1");
  const run = await world.runOf("B-1");
  expect(await reader(world, id)()).toMatchObject({ means: "person", step: { run: run.id } });
  await world.db.transaction((q) => leaveFlowSteps(q, id, world.clock.now()));
  const now = await reader(world, id)();
  expect(now).toMatchObject({ means: "not_started", outcome: null, step: null });
  expect(now.steps.map((one) => one.id)).toEqual(["implement", "closeout", "pr", "merge"]);
  const old = (
    await world.db.run((q) => runStatusesSteps(q, [run.id], world.clock.now(), readsFor("bo")))
  ).get(run.id)!;
  expect(old).toMatchObject({ means: "cancelled", code: "replaced", who: null, act: null });
  expect(old.steps[0]).toMatchObject({ id: "go", means: "cancelled", asks: false, act: null });
});

const step = (use: string, over: object = {}) => ({
  ...{ use, with: {}, takes: { from: "trigger" }, optional: false },
  ...over,
});
/* Invariant: Three branches side by side. Only people of the team Web and admins see the run. */
const BRANCHES = {
  ...{ title: "Three branches", trigger: [], repositories: [] },
  steps: {
    scan: step("test/scan", { optional: true }),
    deploy: step("test/deploy"),
    approve: step("paws/decision"),
  },
};
type Seeded = {
  state: WorkflowStepRow["state"];
  execution?: "waiting" | "working";
  lease?: number;
};
let runs = 0;
async function seedRun(
  db: Db,
  team: string | null,
  steps: Record<string, Seeded>,
  itemId?: string,
  input: object = {},
) {
  const subject = `run-${++runs}`;
  return db.transaction(function* (q) {
    const run = (yield* addWorkflowRunSteps(
      q,
      {
        ...{ workspaceId: "workspace", workflow: "branches", team, subject, version: 1 },
        ...{ trigger: "paws/schedule", definition: BRANCHES, commit: null, input },
        ...{ content: subject, itemId: itemId ?? null, why: null },
      },
      Object.fromEntries(Object.entries(steps).map(([id, { state }]) => [id, { state }])),
      START,
    ))!;
    for (const [name, { execution: state, lease }] of Object.entries(steps)) {
      if (!state) continue;
      const id = `${run.id}-${name}`;
      yield* q.exec(
        q.orm.insert(q.t.execution).values({
          ...{ id, workspaceId: "workspace", kind: "step", key: id, number: 1, input: {} },
          ...{ changes: false, limitMs: 1, state, createdAt: START },
          ...{ starts: state === "waiting" ? 0 : 1, reason: "Words of the plugin" },
        }),
      );
      yield* q.exec(linkTo(q, run.id, name, id));
      if (lease !== undefined)
        yield* q.exec(
          q.orm.insert(q.t.job).values({
            ...{ queue: "execution", jobKey: executionJobKey(id), payload: {}, status: "running" },
            ...{ runAt: START, lockedUntil: lease, createdAt: START },
          }),
        );
    }
    return run.id;
  });
}
const linkTo = (q: Q, runId: string, name: string, executionId: string) =>
  q.orm
    .update(q.t.workflowStep)
    .set({ executionId })
    .where(and(eq(q.t.workflowStep.runId, runId), eq(q.t.workflowStep.name, name)));

test("an approval stays the headline while another branch waits and a third is silent", async () => {
  const world = await open();
  await world.team("Web");
  const status = async (id: string, userId = "ada") =>
    (await world.db.run((q) => runStatusesSteps(q, [id], START, readsFor(userId)))).get(id);
  const waiting = { state: "running", execution: "waiting" } as const;
  const silent = { state: "running", execution: "working", lease: START - 1 } as const;
  const healthy = { ...silent, lease: START + 1 } as const;
  const done = { state: "done" } as const;

  const all = await seedRun(world.db, "Web", {
    ...{ approve: { state: "asking" }, scan: silent, deploy: waiting },
  });
  expect(await status(all)).toMatchObject({
    ...{ means: "person", step: { id: "approve" }, silent: 1, who: { kind: "you" } },
    steps: [
      { id: "scan", means: "unknown", silent: true },
      { id: "deploy", means: "waiting", code: "step_queued" },
      { id: "approve", means: "person" },
    ],
  });
  const works = await seedRun(world.db, "Web", { approve: done, scan: silent, deploy: healthy });
  expect(await status(works)).toMatchObject({
    ...{ means: "working", step: { id: "deploy", plugin: "test" }, silent: 1 },
  });
  const quiet = await seedRun(world.db, "Web", { approve: done, scan: silent, deploy: waiting });
  expect(await status(quiet)).toMatchObject({ means: "unknown", step: { id: "scan" }, silent: 1 });
  const ready = await seedRun(world.db, "Web", { approve: done, scan: done, deploy: waiting });
  expect(await status(ready)).toMatchObject({
    ...{ means: "waiting", detail: "Words of the plugin", silent: 0 },
  });
});

test("a step that waits for its plugin shows an admin what to do, before and between two calls", async () => {
  const world = await open();
  await world.team("Web");
  const status = async (id: string, userId = "ada") =>
    (await world.db.run((q) => runStatusesSteps(q, [id], START, readsFor(userId)))).get(id);
  const done = { state: "done" } as const;
  const id = await seedRun(world.db, "Web", {
    ...{ approve: done, scan: done, deploy: { state: "ready" } },
  });
  const held = { setupSince: START - 60_000 };
  await seed(world.db, (q) =>
    q.orm
      .update(q.t.workflowStep)
      .set(held)
      .where(and(eq(q.t.workflowStep.runId, id), eq(q.t.workflowStep.name, "deploy"))),
  );
  const missing = {
    ...{ means: "person", code: "plugin_missing", line: "Its plugin is not set up" },
    ...{ since: new Date(held.setupSince).toISOString(), step: { id: "deploy" } },
  };
  expect(await status(id)).toMatchObject({
    ...{ ...missing, who: { kind: "you" } },
    act: { kind: "plugin-settings", href: "/dashboard/workspace/plugins" },
  });
  expect(await status(id, "bo")).toMatchObject({ ...missing, who: { kind: "admin" }, act: null });

  const between = await seedRun(world.db, "Web", {
    ...{ approve: done, scan: done, deploy: { state: "running", execution: "waiting" } },
  });
  expect(await status(between)).toMatchObject({ code: "step_queued" });
  await seed(world.db, (q) =>
    q.orm
      .update(q.t.execution)
      .set(held)
      .where(eq(q.t.execution.id, `${between}-deploy`)),
  );
  expect(await status(between)).toMatchObject(missing);
});

test("a problem shows its own words in place of 'Failed', with who has to act and where", async () => {
  const world = await open();
  await world.team("Web");
  const read = async (userId: string) =>
    (await world.db.run((q) => runStatusesSteps(q, [id], START, readsFor(userId)))).get(id);
  const ended = { state: "running", execution: "working" } as const;
  const id = await seedRun(world.db, "Web", {
    ...{ approve: { state: "done" }, scan: { state: "done" }, deploy: ended },
  });
  const say = (said: Partial<WorkflowSaid>) =>
    world.db.transaction((q) =>
      sayWorkflowStepSteps(
        q,
        { run: id, step: "deploy", execution: `${id}-deploy` },
        {
          ...{ state: "refused", means: "problem", line: "The server refused the key" },
          ...{ detail: "Error 403", facts: {}, until: null, outside: null, outsideFile: null },
          ...{ who: "admin", act: "plugin-settings", ...said },
        },
        START,
      ),
    );
  const end = (state: "failed" | "unclear") =>
    seed(world.db, (q) =>
      q.orm
        .update(q.t.workflowStep)
        .set({ state, reason: "The server refused the key" })
        .where(and(eq(q.t.workflowStep.runId, id), eq(q.t.workflowStep.name, "deploy"))),
    );
  await end("failed");
  expect(await read("bo")).toMatchObject({ means: "failed", code: "failed", line: "Failed" });
  await say({});
  const words = {
    ...{ means: "failed", code: "test/deploy.refused", line: "The server refused the key" },
    detail: "Error 403",
  };
  expect(await read("ada")).toMatchObject({
    ...{ ...words, who: { kind: "you" } },
    act: { kind: "plugin-settings", href: "/dashboard/workspace/plugins" },
  });
  expect(await read("bo")).toMatchObject({ ...words, who: { kind: "admin" }, act: null });
  const run = { kind: "open-run", href: `/dashboard/workflows/runs/${id}` };
  await say({ who: "team", act: "open-run" });
  expect(await read("bo")).toMatchObject({ ...words, who: { kind: "you" }, act: run });
  await say({ who: "outside", act: null });
  expect(await read("bo")).toMatchObject({ ...words, who: { kind: "outside" }, act: run });
  await say({ who: "team", act: "connections" });
  expect(await read("bo")).toMatchObject({
    act: { kind: "connections", href: "/dashboard/settings/connections" },
  });

  /* Why: It may have changed something, so a person looks there first, whatever the step says. */
  await end("unclear");
  expect(await read("bo")).toMatchObject({
    ...{ code: "unclear", line: "Nobody knows how it ended", act: run },
    detail: "The server refused the key",
  });
});

test("a step speaks for itself in the status, with its title, until Paws has to hold it back", async () => {
  const world = await open();
  await world.team("Web");
  const read = async (id: string, userId: string) =>
    (await world.db.run((q) => runStatusesSteps(q, [id], START, readsFor(userId)))).get(id);
  const say = (run: string, name: string, said: Partial<WorkflowSaid>) =>
    world.db.transaction((q) =>
      sayWorkflowStepSteps(
        q,
        { run, step: name, execution: `${run}-${name}` },
        {
          ...{ state: "scanning", means: "working", line: "Scanned 3 of 9 files", detail: null },
          ...{ facts: { done: 3, all: 9 }, until: null, outside: null, outsideFile: null },
          ...{ who: null, act: null, ...said },
        },
        START - 5_000,
      ),
    );
  const working = { state: "running", execution: "working", lease: START + 1 } as const;
  const id = await seedRun(world.db, "Web", {
    ...{ approve: { state: "done" }, scan: working, deploy: { state: "open" } },
  });
  await seed(world.db, (q) =>
    q.orm
      .update(q.t.workflowStep)
      .set({ title: "Look for secrets" })
      .where(and(eq(q.t.workflowStep.runId, id), eq(q.t.workflowStep.name, "scan"))),
  );
  await say(id, "scan", {});
  expect(await read(id, "bo")).toMatchObject({
    ...{ means: "working", code: "test/scan.scanning", line: "Scanned 3 of 9 files" },
    ...{ facts: { done: 3, all: 9 }, since: new Date(START - 5_000).toISOString() },
    step: { id: "scan", title: "Look for secrets" },
  });

  await say(id, "scan", { state: "quota", means: "waiting", line: "Waits for its quota" });
  const look = async (set: object) => {
    await seed(world.db, (q) =>
      q.orm
        .update(q.t.execution)
        .set(set)
        .where(eq(q.t.execution.id, `${id}-scan`)),
    );
    return read(id, "ada");
  };
  const nextAt = START + 60_000;
  await seed(world.db, (q) =>
    q.orm
      .update(q.t.job)
      .set({ status: "pending", runAt: nextAt, lockedUntil: null })
      .where(eq(q.t.job.jobKey, executionJobKey(`${id}-scan`))),
  );
  expect(await look({ state: "waiting" })).toMatchObject({
    ...{ means: "waiting", code: "test/scan.quota", until: new Date(nextAt).toISOString() },
  });
  expect(await look({ errors: 1 })).toMatchObject({ means: "waiting", code: "step_retry" });

  await say(id, "scan", { state: "clean", means: "result", line: "No secrets found" });
  await seed(world.db, (q) =>
    q.orm.update(q.t.workflowStep).set({ state: "done" }).where(eq(q.t.workflowStep.runId, id)),
  );
  expect((await read(id, "ada"))!.steps.find((one) => one.id === "scan")).toMatchObject({
    ...{ means: "done", code: "test/scan.clean", line: "No secrets found" },
  });
});

test("a run without work has a status, and one that somebody may not see has none", async () => {
  const world = await open();
  await seed(world.db, (q) =>
    q.orm.insert(q.t.workflowTeam).values({
      ...{ workspaceId: "workspace", name: "Web", people: ["bo"], repositories: [] },
    }),
  );
  const id = await seedRun(world.db, "Web", {
    ...{ approve: { state: "asking" }, scan: { state: "done" }, deploy: { state: "done" } },
  });
  const read = (userId: string) =>
    world.db.run((q) => runStatusesSteps(q, [id], START, readsFor(userId)));
  expect((await read("bo")).get(id)).toMatchObject({ means: "person", who: { kind: "you" } });
  expect((await read("cy")).size).toBe(0);
  /* Why: Without its team nobody can answer, so the reason for that shows first and the question stays. */
  await seed(world.db, (q) => q.orm.delete(q.t.workflowTeam));
  expect((await read("ada")).get(id)).toMatchObject({
    ...{ means: "waiting", code: "team_access", steps: [{}, {}, { asks: true }] },
  });
});

test("many runs at once are seen by exactly the people who see each one alone", async () => {
  const world = await open({ "ask-first.yaml": flowFile("ask-first") });
  await world.hand("A-1", labelled("A-1", "ask first"));
  await world.settle();
  await seed(world.db, (q) =>
    q.orm.insert(q.t.workflowTeam).values([
      { workspaceId: "workspace", name: "Web", people: ["bo"], repositories: [] },
      { workspaceId: "workspace", name: "Shop", people: ["cy"], repositories: [] },
    ]),
  );
  const steps = { approve: { state: "asking" } } as const;
  const ids = [
    await seedRun(world.db, "Web", steps),
    await seedRun(world.db, "Shop", steps),
    await seedRun(world.db, "Gone", steps),
    await seedRun(world.db, null, steps),
  ];
  const { id: itemId } = await world.itemOf("A-1");
  await insertWorkItem(world.db, "other");
  await seed(world.db, (q) =>
    q.orm.delete(q.t.workflowRun).where(eq(q.t.workflowRun.itemId, "other")),
  );
  ids.push(await seedRun(world.db, "Web", steps, "other", { repository: "acme/api" }));
  ids.push(await seedRun(world.db, "Web", steps, undefined, { repository: "acme/api" }));
  const heads = await world.db.run(function* (q) {
    const of = yield* newestFlowHeadsSteps(q, [itemId]);
    return [...of.values(), ...(yield* workflowHeadsSteps(q, ids))] as StatusRunHead[];
  });
  expect(heads).toHaveLength(7);
  const ofBo = await world.db.run((q) => runsSeenSteps(q, heads, "bo"));
  expect(ids.map((id) => ofBo.get(id)?.stopped)).toEqual([
    ...[null, undefined, undefined, undefined],
    ...["The team Web may not use acme/api. An admin can allow it.", null],
  ]);
  for (const userId of ["ada", "bo", "cy", "nobody"]) {
    const seen = await world.db.run((q) => runsSeenSteps(q, heads, userId));
    for (const { id } of heads) {
      const alone = await world.db.run(function* (q) {
        const run = (yield* workflowRunSteps<Definition>(q, id))!;
        const sees = yield* seesRunSteps(q, run, userId);
        const refusal = yield* personRefusalSteps(q, run, userId);
        return sees ? { sees, presses: refusal === null } : { sees };
      });
      const sight = seen.get(id);
      expect(sight ? { sees: true, presses: sight.presses } : { sees: false }).toEqual(alone);
    }
  }
});
