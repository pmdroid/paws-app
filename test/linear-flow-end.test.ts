import { createHmac } from "node:crypto";
import { afterEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  createFakeTracker,
  createLinearIssueProvider,
  createLinearSessionMirror,
  createMemoryLinearMirrorState,
  linearSourceDefinition,
} from "../packages/plugin-linear/src/linear";
import { LINEAR_PROVIDER } from "../src/core";
import {
  addSessionMirrorProviderSteps,
  applyWorkItemEvent,
  changeProjectControlsSteps,
  completeMergedItem,
  JobLoop,
  lockWorkflowRunSteps,
  OutboxDispatcher,
  ProjectEdit,
  recordConfirmedRemoteMerge,
  recordSessionActivitySteps,
  saveWorkflowRunSteps,
  sessionActivitySteps,
  sessionMirrorEventsSteps,
  type Db,
  type SessionDoneSettings,
} from "../src/db";
import { activityDetail, attachOrchestrator } from "../src/loop";
import { finishOpenedSessions } from "../src/loop/session-done";
import { completeWithoutPullSteps } from "../src/loop/nothing-to-publish";
import { sessionPageActs } from "../src/session-mirror";
import { fixtureRepositoryConfig } from "./fixture-agents";
import { issueWorld, labelled, REPOSITORY, START, workOn } from "./issue-flow-world";
import { seed } from "./pglite-fixtures";
import { blocked, postgres, stopAfter } from "./postgres-races";
import { saveTrackerValues, withTrackers } from "./tracker-settings";
import { wireSources } from "./wire-sources";

const SECRET = "fake-linear-webhook-secret";
const LINEAR_SESSION = "linear-session-1";
const COMMIT = "a".repeat(40);
const FLOW = `title: Ship it
repositories: [${REPOSITORY}]
trigger:
  - use: paws/issue
    with: { label: ship }
steps:
  implement: { use: paws/implement, takes: { plan: trigger } }
  closeout: { use: paws/closeout, takes: { change: implement } }
  pr: { use: paws/pull-request, takes: { passed: closeout } }
  merge: { use: paws/merge, takes: { pull: pr } }
  deploy: { use: test/after, takes: { merged: merge } }
`;
const ASKS = `${FLOW}  shop:
    use: paws/decision
    takes: { show: deploy }
    with: { choices: { good: It looks right, bad: It does not } }
  check: { use: test/agent, when: shop.good, takes: { change: closeout } }
`;
const PLAIN = FLOW.replace(/ {2}deploy:.*\n/, "");

const stops: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).toReversed()) await stop();
});

type Done = SessionDoneSettings["sessionDone"];

/* Why: The work of one Linear issue as far as its merge lane, with an open pull request. Linear is a fake that only keeps
 * what it is told. */
async function delegated(
  flow: string,
  {
    chosen,
    project,
    connections = 1,
  }: { chosen?: Done; project?: Exclude<Done, "settled">; connections?: number } = {},
) {
  const world = await issueWorld({ "ops/ship.yaml": flow }, { connections });
  stops.push(() => world.end());
  await world.team("ops");
  await world.write({ "ops/ship.yaml": flow });
  const db = withTrackers(world.db, [linearSourceDefinition]);
  await saveTrackerValues(db, chosen ? { sessionDone: chosen } : {}, {
    definition: linearSourceDefinition,
    workspaceId: "workspace",
  });
  await db.transaction((q) => addSessionMirrorProviderSteps(q, LINEAR_PROVIDER, START));
  const issue = {
    ...{ provider: LINEAR_PROVIDER, externalId: "issue-1", key: "PAS-1" },
    url: "https://linear.example/PAS-1",
  };
  await world.hand("PAS-1", { ...labelled("PAS-1", "ship"), instance: LINEAR_PROVIDER, issue });
  await world.settle();
  const work = await workOn(world, "PAS-1");
  if (project) await chooseFor(db, work.id, project);
  await work.begin();
  await work.commit(COMMIT);
  await work.event("turn_ended");
  await work.pass(COMMIT);
  await work.publish(COMMIT);
  await work.states();
  return { world, db, ...work };
}
type Work = Awaited<ReturnType<typeof delegated>>;

const PROJECT = "a4b5ee84-cffd-4a35-ab1e-2c4ed29dd52a";
/* Why: The work belongs to a Linear project that has its own choice. */
async function chooseFor(db: Db, itemId: string, sessionDone: Done) {
  const times = { connectedAt: 1, createdAt: 1, updatedAt: 1 };
  const linear = { source: "linear", instance: LINEAR_PROVIDER, accountId: "org" };
  await seed(
    db,
    (q) =>
      q.orm.insert(q.t.issueSourceInstall).values({
        ...{ id: "linear", workspaceId: "workspace", state: "connected" },
        ...{ ...linear, ...times },
      }),
    (q) =>
      q.orm
        .insert(q.t.linearProjectTeam)
        .values({ workspaceId: "workspace", projectId: PROJECT, teamId: "team", seenAt: 1 }),
    (q) =>
      q.orm.update(q.t.workItem).set({ projectId: PROJECT }).where(eq(q.t.workItem.id, itemId)),
  );
  const edit = {
    revision: 0,
    projectId: PROJECT,
    override: { timing: { sessionDone }, runningLimit: null },
  };
  expect(
    await db.transaction((q) =>
      changeProjectControlsSteps(q, "workspace", "ada", ProjectEdit.parse(edit)),
    ),
  ).toBe("ok");
}

async function say(
  { world, db, id }: Work,
  kind: "thought" | "response",
  body: string,
  about?: "opened" | "ready",
) {
  const { sessionId } = await world.itemOf("PAS-1");
  await db.transaction((q) =>
    recordSessionActivitySteps(q, {
      ...{ sessionId, itemId: id, kind, body, about, now: world.clock.now() },
      sourceKey: `post:${body}:${id}:0`,
    }),
  );
}

const confirm = ({ world, db, id }: Work) =>
  recordConfirmedRemoteMerge(db, {
    ...{ itemId: id, repositoryOwner: "acme", repositoryName: "widgets", pullNumber: 88 },
    ...{ pullUrl: "https://example.test/88", mergeSha: "9c01d7e", confirmedAt: world.clock.now() },
  });
async function merge(work: Work) {
  await confirm(work);
  const { world, db, id } = work;
  const merged = await completeMergedItem(db, { itemId: id, now: world.clock.now() });
  expect(merged?.state).toBe("merged");
}

const MERGED = "Merged #88 into main at 9c01d7e. PAS-1 is Done.";
const OVER = "PAS-1 is finished: the change is merged, and its whole flow is over.";

/* Invariant: What may finish the session, in the order that Paws saved it: each answer, and the end. */
async function closing({ world, db }: Work) {
  const { sessionId } = await world.itemOf("PAS-1");
  const events = await db.run((q) => sessionMirrorEventsSteps(q, sessionId));
  return events.flatMap(({ kind, payload, eventId }) => {
    if (kind === "session_ended") return [eventId.replace(/^ended:.*:/, "ended:")];
    return kind === "response" && !payload.interim ? [payload.body] : [];
  });
}
const ended = async (work: Work) =>
  (await closing(work)).filter((one) => String(one).startsWith("ended:"));

/* Why: The Linear plugin with its real mirror, and the same way back into Paws that a reply takes. */
async function linearOf({ world, db }: Work) {
  const now = () => world.clock.now();
  const tracker = createFakeTracker();
  const mirror = createLinearSessionMirror({
    instance: LINEAR_PROVIDER,
    sessions: tracker,
    state: createMemoryLinearMirrorState(),
    settings: async () => ({ mirror: true, detail: "quiet" }),
    activityDetail: (kind, key) => activityDetail(kind, key.replace(/^(outbox|post):/, "")),
    now,
  });
  await mirror.delegated({
    ...{ linearSessionId: LINEAR_SESSION, issueId: "issue-1", createdAtMs: START - 1 },
  });
  const orchestrator = attachOrchestrator({
    readRepositoryConfig: fixtureRepositoryConfig,
    store: db,
    jobs: new JobLoop(db, world.clock),
    outbox: new OutboxDispatcher(db, world.clock),
    pawsRoot: "/tmp/paws-linear-flow-end",
    clock: world.clock,
  });
  const { intake, sessionMirror } = await wireSources(db, {
    issueProviders: [
      {
        instance: LINEAR_PROVIDER,
        definition: linearSourceDefinition,
        provider: createLinearIssueProvider({
          ...{ tracker, mirror, now, webhookSecret: async () => SECRET },
          users: async (id) => ({ id, name: "Bo", email: "bo@example.test" }),
          connection: async () => ({ connected: true }),
        }),
        sessionMirror: mirror,
      },
    ],
    now,
    acts: sessionPageActs({
      db,
      send: () => (input) => orchestrator.sendFromPaws(input),
      submit: () => (input) => orchestrator.answerFromPaws(input),
      stop: () => null,
      now,
    }),
  });
  stops.push(
    () => sessionMirror.stop(),
    () => intake.stop(),
  );
  let replies = 0;
  return {
    /* Invariant: Everything that the Linear session shows since the last look, in Linear's own kinds. */
    async shown() {
      const before = tracker.progress.length;
      await sessionMirror.deliver();
      return tracker.progress.slice(before).map(({ kind, body }) => [kind, body]);
    },
    async reply(body: string) {
      const at = new Date(now()).toISOString();
      const text = JSON.stringify({
        ...{ type: "AgentSessionEvent", action: "prompted", organizationId: "org", createdAt: at },
        agentSession: { id: LINEAR_SESSION, issue: { id: "issue-1", identifier: "PAS-1" } },
        agentActivity: {
          ...{ id: `reply-${++replies}`, createdAt: at, userId: "linear-bo" },
          content: { type: "prompt", body },
        },
        webhookTimestamp: now(),
      });
      const headers = {
        "content-type": "application/json",
        "linear-delivery": `delivery-${replies}`,
        "linear-signature": createHmac("sha256", SECRET).update(text).digest("hex"),
      };
      const url = "https://paws.example/webhooks/linear";
      const request = new Request(url, { method: "POST", headers, body: text });
      expect((await intake.handleWebhook(LINEAR_PROVIDER, request)).status).toBe(200);
      await sessionMirror.apply();
    },
  };
}

describe("a Linear session ends with the whole flow", () => {
  test("it stays open over a failed deploy, Retry, a question and an approval", async () => {
    const work = await delegated(ASKS);
    const { world, states } = work;
    const linear = await linearOf(work);
    await linear.shown();
    await say(work, "response", "Opened #88.", "opened");
    expect(await linear.shown()).toEqual([["thought", "Opened #88."]]);

    world.afterFails(true);
    await merge(work);
    expect(await states()).toMatchObject({ merge: "done", deploy: "failed", shop: "open" });
    expect(await linear.shown()).toEqual([["thought", MERGED]]);
    expect(await closing(work)).toEqual([]);

    world.afterFails(false);
    expect(await world.retry("PAS-1", "deploy")).toEqual({ kind: "saved" });
    expect(await states()).toMatchObject({ deploy: "done", shop: "asking" });
    await linear.reply("It looks right");
    await linear.reply("good");
    expect(await states()).toMatchObject({ shop: "asking", check: "open" });

    expect(await world.answer("PAS-1", "shop", "good")).toEqual({ kind: "saved" });
    expect(await states()).toMatchObject({ shop: "done", check: "asking" });
    await linear.reply("Yes, start the machine");
    expect(await states()).toMatchObject({ check: "asking" });
    await linear.shown();
    expect(await closing(work)).toEqual([]);

    expect(await world.startMachine("PAS-1", "check")).toEqual({ kind: "saved" });
    expect(await states()).toMatchObject({ check: "running" });
    const { execution } = (await world.runOf("PAS-1")).steps.check!;
    await world.agentSays(execution!, COMMIT);
    expect(await states()).toMatchObject({ check: "done" });
    expect((await world.runOf("PAS-1")).state).toBe("done");

    const { version } = await world.itemOf("PAS-1");
    expect(await closing(work)).toEqual([OVER, `ended:${version}`]);
    expect(await linear.shown()).toEqual([["response", OVER]]);
    await states();
    expect(await closing(work)).toHaveLength(2);
  });

  test("the merge closes it when no step is left, and the run only adds the end", async () => {
    const work = await delegated(PLAIN);
    await say(work, "response", "Opened #88.", "opened");
    await merge(work);
    expect(await closing(work)).toEqual([MERGED]);
    await work.states();
    const { version } = await work.world.itemOf("PAS-1");
    expect(await closing(work)).toEqual([MERGED, `ended:${version}`]);
  });

  test("a person who stops the steps after the merge ends it too", async () => {
    const work = await delegated(ASKS);
    await merge(work);
    expect(await work.states()).toMatchObject({ shop: "asking" });
    expect(await work.world.stop("PAS-1")).toEqual({ kind: "saved" });
    expect(await closing(work)).toEqual([
      "PAS-1 is finished: the change is merged, and its other steps were stopped.",
      expect.stringMatching(/^ended:/),
    ]);
  });

  test("work that is completed without a change waits for its run too", async () => {
    const work = await delegated(FLOW);
    await applyWorkItemEvent(work.db, work.id, "blocking_question", { now: START });
    await work.db.transaction((q) => completeWithoutPullSteps(q, work.id, START));
    expect(await closing(work)).toEqual([]);
    await work.states();
    expect(await closing(work)).toEqual([
      "PAS-1 is finished: its whole flow is over.",
      expect.stringMatching(/^ended:/),
    ]);
  });

  test("a pull request that waits never finishes it on its own", async () => {
    const work = await delegated(PLAIN);
    await say(work, "response", "Opened #88.", "opened");
    const reads: string[] = [];
    const read = async (name: string) => void reads.push(name);
    await finishOpenedSessions(work.db, {
      now: () => START + 365 * 24 * 60 * 60_000,
      readPullCi: async () => (await read("ci"), { state: "green", checks: [] }),
      readPull: async () => (await read("pull"), { head: COMMIT, open: true }),
    });
    expect([reads, await closing(work)]).toEqual([[], []]);
  });
});

describe("work that ends before its flow does", () => {
  test.each([
    ["work_failed", "failed"],
    ["cancel", "cancelled"],
  ] as const)("%s ends the session at once, and its run adds nothing", async (event, outcome) => {
    const work = await delegated(ASKS);
    await applyWorkItemEvent(work.db, work.id, event, { now: START });
    const { version, sessionId } = await work.world.itemOf("PAS-1");
    expect(await closing(work)).toEqual([`ended:${version}`]);
    await work.states();
    expect(await closing(work)).toEqual([`ended:${version}`]);
    const events = await work.db.run((q) => sessionMirrorEventsSteps(q, sessionId));
    expect(events.findLast(({ kind }) => kind === "session_ended")?.payload).toMatchObject({
      outcome,
    });
  });

  test("work that starts again gets a new start, and then one more end", async () => {
    const work = await delegated(FLOW);
    await say(work, "response", "Opened #88.", "opened");
    await work.event("work_failed");
    const failed = (await work.world.itemOf("PAS-1")).version;
    await work.event("restart");
    await work.begin();
    const { sessionId } = await work.world.itemOf("PAS-1");
    const events = await work.db.run((q) => sessionMirrorEventsSteps(q, sessionId));
    expect(events.filter(({ kind }) => kind === "session_started")).toHaveLength(2);
    await work.event("turn_ended");
    await work.pass(COMMIT);
    await work.publish(COMMIT);
    await work.states();
    await merge(work);
    await work.states();
    const { version } = await work.world.itemOf("PAS-1");
    expect(await closing(work)).toEqual([`ended:${failed}`, OVER, `ended:${version}`]);
  });
});

describe("a choice that somebody saved", () => {
  test.each(["pull_request", "ci_green", "settled"] as const)(
    "%s keeps its closing answer, and only the end waits for the flow",
    async (chosen) => {
      const work = await delegated(FLOW, { chosen });
      const ready = chosen === "pull_request";
      await say(work, ready ? "response" : "thought", "Opened #88.", ready ? "ready" : "opened");
      work.world.afterFails(true);
      await merge(work);
      expect(await work.states()).toMatchObject({ deploy: "failed" });
      const answers = ready ? ["Opened #88.", MERGED] : [MERGED];
      expect(await closing(work)).toEqual(answers);
      work.world.afterFails(false);
      await work.world.retry("PAS-1", "deploy");
      await work.states();
      expect(await closing(work)).toEqual([...answers, expect.stringMatching(/^ended:/)]);
    },
  );

  test.each(["pull_request", "ci_green"] as const)(
    "%s of a project counts there, and the workspace keeps the whole flow",
    async (project) => {
      const work = await delegated(FLOW, { project });
      await merge(work);
      expect(await closing(work)).toEqual([MERGED]);
      await work.states();
      expect(await closing(work)).toEqual([MERGED, expect.stringMatching(/^ended:/)]);
    },
  );

  test("a project can choose the whole flow in a workspace that chose otherwise", async () => {
    const work = await delegated(FLOW, { chosen: "ci_green", project: "flow" });
    await merge(work);
    expect(await closing(work)).toEqual([]);
    await work.states();
    expect(await closing(work)).toEqual([OVER, expect.stringMatching(/^ended:/)]);
  });

  test("a change of the choice on the way gives no second closing answer", async () => {
    const before = await delegated(FLOW, { chosen: "pull_request" });
    const choose = (db: Db, sessionDone: Done) =>
      saveTrackerValues(
        db,
        { sessionDone },
        { definition: linearSourceDefinition, workspaceId: "workspace" },
      );
    await say(before, "response", "Opened #88.", "ready");
    await choose(before.db, "flow");
    await merge(before);
    await before.states();
    expect(await closing(before)).toEqual(["Opened #88.", MERGED, expect.any(String)]);

    const after = await delegated(FLOW);
    await merge(after);
    await choose(after.db, "pull_request");
    await after.states();
    expect(await closing(after)).toEqual([OVER, expect.any(String)]);
  });
});

describe("the work and its run end in either order", () => {
  test("a run that ends first leaves the end to the work", async () => {
    const work = await delegated(PLAIN);
    await work.db.run((q) =>
      q.exec(q.orm.update(q.t.workflowRun).set({ state: "done", endedAt: START })),
    );
    expect(await ended(work)).toEqual([]);
    await merge(work);
    expect(await ended(work)).toHaveLength(1);
    expect(await closing(work)).toEqual([MERGED, expect.stringMatching(/^ended:/)]);
  });

  /* Invariant: A race needs real PostgreSQL with several connections. */
  test.skipIf(!postgres).each(["work", "run"] as const)(
    "two servers that end both at once send one end, the %s first",
    async (first) => {
      const work = await delegated(FLOW, { connections: 4 });
      work.world.afterFails(true);
      await work.states();
      const { id: run } = await work.world.runOf("PAS-1");
      const endRun = (db: Db) =>
        db.transaction(function* (q) {
          const before = (yield* lockWorkflowRunSteps(q, run))!;
          yield* saveWorkflowRunSteps(q, before, { ...before, state: "done" }, START);
        });
      const endWork = (db: Db) => completeMergedItem(db, { itemId: work.id, now: START });
      await confirm(work);
      const [one, other] = first === "work" ? [endWork, endRun] : [endRun, endWork];
      const held = stopAfter(work.db, (text) => text.includes("for update"));
      const winner = one(held.db);
      await held.seen;
      const loser = other(work.db);
      expect(await blocked(work.db, loser)).toBe(true);
      held.go();
      await Promise.all([winner, loser]);
      expect(await ended(work)).toHaveLength(1);
      const said = await work.db.run((q) =>
        sessionActivitySteps(q, { itemId: work.id, sessionIds: [] }),
      );
      expect(said.filter(({ kind }) => kind === "response")).toHaveLength(1);
    },
  );
});
