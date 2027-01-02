import { afterEach, expect, test } from "bun:test";
import { createLiveStatusProvider, parseIssueDetailResponse } from "../src/dashboard";
import { getWorkItem, listWorkItems, workspaceSessionIds, workStartSteps } from "../src/db";
import { setWorkRelationsSteps } from "../src/intake";
import { answerSplitSteps, splitApprove, splitToolsFor } from "../src/loop/issue-split";
import { answerSteps, findOpenQuestion, pawsAnswererId } from "../src/questions";
import { DEFAULT_SPLIT_SETTINGS } from "../src/repository-config";
import { saveAndStartWork, saveWork, startWork } from "../src/work-start";
import {
  actor,
  flowFile,
  issueWorld,
  REPOSITORY,
  workOn,
  type Files,
  type IssueWorld,
} from "./issue-flow-world";
import { seed } from "./pglite-fixtures";

const ASKS = flowFile("ask-first").replace("with: { label: ask first }", "with: {}");
const BO = actor("bo");
const TEXT = { title: "Sort the list", brief: "Sort it by colour.", repository: REPOSITORY };
const part = (title: string) => ({
  ...{ title, problem: "Too big.", evidence: "900 lines.", change: ["decided: Change half."] },
  ...{ hardCases: "n/a, because the halves are independent", acceptance: ["Tests pass"] },
  ...{ leaveAlone: "The rest.", sizeBudget: 500 },
});

const open: IssueWorld[] = [];
afterEach(async () => {
  for (const world of open.splice(0)) await world.end();
});
async function worldWith(files: Files | null, options?: Parameters<typeof issueWorld>[1]) {
  const world = await issueWorld(files, options);
  open.push(world);
  return world;
}

/* Invariant: An agent works on the parent and proposed two parts. `approve` answers the question that is open then. */
async function splitting(world: IssueWorld) {
  const started = await saveAndStartWork(world.db, {
    ...{ ...TEXT, actor: BO, idempotencyKey: "big", now: world.clock.now() },
  });
  if (!started.ok) throw new Error(started.refusal.message);
  const { id, key } = started.item;
  const { run } = await (await workOn(world, key)).begin();
  const item = (await getWorkItem(world.db, id))!;
  const tools = await splitToolsFor({
    ...{ store: world.db, item, runId: run.id, repository: REPOSITORY },
    ...{ settings: DEFAULT_SPLIT_SETTINGS, now: () => world.clock.now(), onProposed: () => {} },
  });
  const subIssues = [part("Sort the first half"), part("Sort the second half")];
  const proposed = await tools!.call("propose_split", { sameFiles: false, subIssues });
  expect(proposed).toMatchObject({ text: expect.stringContaining("posted for approval") });
  return {
    id,
    key,
    async approve() {
      world.clock.advance(1_000);
      const now = world.clock.now();
      const { id: questionId } = (await findOpenQuestion(world.db, item.sessionId))!;
      const reply = { sessionId: item.sessionId, questionId, body: splitApprove(2) };
      const by = { answeredBy: pawsAnswererId("bo"), deliveryId: questionId, now };
      const outcome = await world.db.transaction((q) =>
        answerSteps(
          q,
          { ...reply, ...by },
          { split: (tx, asked) => answerSplitSteps(tx, asked, now) },
        ),
      );
      expect(outcome.status).toBe("answered");
    },
    parts: async () => (await listWorkItems(world.db)).filter((one) => one.id !== id),
  };
}
const openRuns = async (world: IssueWorld, itemId: string) =>
  (await world.runs()).filter((run) => run.itemId === itemId && run.endedAt === null);

const sessions = (world: IssueWorld) => workspaceSessionIds(world.db, "workspace", "bo", "client");

async function shownSplit(world: IssueWorld, key: string) {
  const provider = createLiveStatusProvider(world.db, {
    ...{ env: {}, now: () => new Date(world.clock.now()), viewer: BO, runSights: world.sights },
    sessionIds: await sessions(world),
  });
  const parsed = parseIssueDetailResponse(JSON.parse(JSON.stringify(await provider.issue(key))));
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.response.split!;
}

test("each part of split work gets a run of its own", async () => {
  const world = await worldWith(null);
  const work = await splitting(world);
  await work.approve();
  const parts = await work.parts();
  expect(parts.map(({ state }) => state)).toEqual(["queued", "queued"]);
  for (const { id, key } of parts) {
    expect(await openRuns(world, id)).toHaveLength(1);
    const names = Object.keys((await world.runOf(key)).steps).sort();
    expect(names).toEqual(["closeout", "implement", "merge", "pr"]);
  }
});

test("a part that waits for its flow is not shown as started, and links to its run", async () => {
  const world = await worldWith(null);
  const work = await splitting(world);
  await seed(world.db, (q) =>
    q.orm.insert(q.t.workflowSource).values({ workspaceId: "workspace", repository: "acme/mono" }),
  );
  await world.write({ "default.yaml": ASKS });
  await work.approve();
  world.clock.advance(1_000);
  await world.settle();
  const [first, second] = await work.parts();
  expect([first!.state, second!.state]).toEqual(["proposed", "proposed"]);
  expect(await world.decide(second!.key, "go")).toEqual({ kind: "saved" });

  const filed = await world.db.run((q) => q.all(q.orm.select().from(q.t.itemFiledIssue)));
  expect(filed.some(({ started }) => started)).toBe(false);
  const [run] = await openRuns(world, first!.id);
  const { children } = await shownSplit(world, work.key);
  expect(children.map(({ identifier, flow }) => [identifier, flow?.run])).toEqual([
    [first!.key, run!.id],
    [second!.key, undefined],
  ]);
});

test("a refused part leaves no part behind, the parent asks again and says why", async () => {
  const world = await worldWith(null);
  const work = await splitting(world);
  await seed(world.db, (q) =>
    q.orm.insert(q.t.workflowSource).values({ workspaceId: "workspace", repository: "acme/mono" }),
  );
  await work.approve();
  expect(await work.parts()).toEqual([]);
  const parent = (await getWorkItem(world.db, work.id))!;
  expect(parent.state).toBe("awaiting_input");
  const question = await findOpenQuestion(world.db, parent.sessionId);
  expect(question).toMatchObject({
    kind: "split",
    context: expect.stringMatching(/can't start\. Paws could not read the workflows/),
  });
  expect(await shownSplit(world, work.key)).toMatchObject({ status: "asked", stale: false });

  await world.write({ "default.yaml": flowFile("default") });
  await work.approve();
  const parts = await work.parts();
  expect(parts.map(({ state }) => state)).toEqual(["queued", "queued"]);
  for (const { id } of parts) expect(await openRuns(world, id)).toHaveLength(1);
  expect((await getWorkItem(world.db, work.id))!.state).toBe("completed");
});

test("work without an issue that gets a parent waits with it and begins again with it", async () => {
  const world = await worldWith({ "default.yaml": ASKS });
  const saved = async (idempotencyKey: string) => {
    const input = {
      ...TEXT,
      title: idempotencyKey,
      actor: BO,
      idempotencyKey,
      now: world.clock.now(),
    };
    const work = await saveWork(world.db, input);
    if (!work.ok) throw new Error(work.refusal.message);
    await startWork(world.db, { actor: BO, itemId: work.item.id, now: world.clock.now() });
    return work.item;
  };
  const parent = await saved("parent");
  const child = await saved("child");
  await world.settle();
  const { version } = (await world.db.run((q) => workStartSteps(q, child.id)))!;
  const sessionIds = await sessions(world);
  const joined = await world.db.transaction(function* (q) {
    return yield* setWorkRelationsSteps(q, {
      ...{ ...BO, key: child.key, version, dependsOn: [], parentKey: parent.key },
      sessionIds,
      now: world.clock.now(),
    });
  });
  expect(joined).toMatchObject({ ok: true, parentKey: parent.key });
  expect(await openRuns(world, child.id)).toEqual([]);
  expect(await startWork(world.db, { actor: BO, itemId: child.id })).toMatchObject({
    refusal: { message: "This belongs to work that waits for its flow." },
  });
  world.clock.advance(1_000);
  expect(await world.decide(parent.key, "go")).toEqual({ kind: "saved" });
  await world.settle();
  expect((await getWorkItem(world.db, parent.id))!.state).toBe("queued");
  expect((await getWorkItem(world.db, child.id))!.state).toBe("proposed");
  expect(await openRuns(world, child.id)).toHaveLength(1);
  expect(await world.decide(child.key, "go")).toEqual({ kind: "saved" });
  expect((await getWorkItem(world.db, child.id))!.state).toBe("queued");
});

test("the parts of a split stay in Paws while a tracker takes new issues", async () => {
  let connected = false;
  const world = await worldWith(null, {
    // oxlint-disable-next-line require-yield
    *newIssues() {
      return connected;
    },
  });
  const split = await splitting(world);
  connected = true;
  await split.approve();
  const parts = await split.parts();
  expect(parts.map(({ state, issue }) => [state, issue])).toEqual([
    ["queued", null],
    ["queued", null],
  ]);
  expect(await world.db.run((q) => q.all(q.orm.select().from(q.t.workIssue)))).toEqual([]);
});
