import { attachWithScriptedIntake as attachOrchestrator } from "./scripted-intake";
import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { systemClock } from "../src/core";
import { useSettingsStore } from "../src/config";
import {
  JobLoop,
  OutboxDispatcher,
  getPlanProposal,
  itemFiledIssuesSteps,
  listWorkGroupChildrenSteps,
  listItemBlockerNodesSteps,
  recordPlanProjectProgress,
  enqueueOutbox,
  getWorkItem,
  listOutbox,
  type Db,
} from "../src/db";
import { createFakeTracker, planProjectIssueId, type AcceptedLinearEvent } from "../src/linear";
import { type AgentLaunch } from "../src/loop";
import { findOpenQuestion } from "../src/questions";
import { followUpMember } from "./follow-up-member";
import { workspaceAdmission } from "./fake-workspace";
import { policyFixtureRepo, tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { sectionSettings } from "./saved-settings";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const MOCK = "https://uploads.linear.app/workspace/mock.png";

const issue = (title: string) => ({
  title,
  problem: `${title} is missing.`,
  evidence: "The idea in ENG-1.",
  change: [`decided: ${title}.`],
  hardCases: "A retried filing.",
  acceptance: ["Closeout test passes"],
  leaveAlone: "Everything else.",
  sizeBudget: 200,
});

const issues = [issue("Add the board"), issue("Add the cards"), issue("Add the filters")];

const block = (entries: unknown[]) =>
  `A board in three steps.\n\n\`\`\`json\n${JSON.stringify({
    subIssues: entries.map((entry, index) => ({
      ...(entry as object),
      blockedBy: index ? [index - 1] : [],
    })),
  })}\n\`\`\``;

const PROJECT = { name: "Team board", description: "A board for the team.", mocks: [MOCK] };

async function setup(plans: string[]) {
  const home = tempHome();
  const root = join(home, "paws");
  mkdirSync(root);
  const source = policyFixtureRepo(home);
  const { db, close } = await tempStore();
  const settings = await useSettingsStore(home, sectionSettings(db));
  const tracker = createFakeTracker([
    {
      linearIssueId: "parent",
      identifier: "ENG-1",
      title: "Plan a team board",
      description: "Plan a team board",
      subIssues: [],
    },
  ]);
  const purposes: string[] = [];
  const prompts: string[] = [];
  const launch: AgentLaunch = (input) => {
    purposes.push(input.purpose);
    prompts.push(input.prompt);
    const text =
      input.purpose === "classify"
        ? JSON.stringify({ mode: "plan" })
        : (plans[purposes.filter((purpose) => purpose === "plan").length - 1] ?? plans.at(-1)!);
    const script = join(home, `${purposes.length}.script.json`);
    const update = { sessionUpdate: "agent_message_chunk", content: { type: "text", text } };
    const steps = [{ type: "update", update }];
    writeFileSync(script, JSON.stringify({ steps: [...steps, { type: "end" }] }));
    return {
      command: process.execPath,
      args: [
        resolve(import.meta.dir, "../src/acp/testing/fake-agent.ts"),
        join(home, `${purposes.length}.trace.json`),
        script,
      ],
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home },
    };
  };
  const jobs = new JobLoop(db, systemClock);
  const outbox = new OutboxDispatcher(db, systemClock);
  const orchestrator = attachOrchestrator({
    store: db,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    home,
    pawsRoot: root,
    tracker,
    secretsDir: join(root, "secrets"),
    linearTaskModes: true,
    repositories: [{ owner: "acme", repo: "app", remoteUrl: source }],
    repositoryAccess: async () => true,
    launch,
  });
  cleanups.push(
    close,
    () => {
      settings.release();
      rmSync(home, { recursive: true, force: true });
    },
    async () => {
      await orchestrator.shutdown();
      await outbox.idle();
    },
  );
  const created: AcceptedLinearEvent = {
    dedupeKey: "created",
    deliveryId: null,
    source: "webhook",
    action: "created",
    sessionId: "session",
    issueId: "parent",
    activityId: null,
    actorId: "human",
    body: null,
    signal: null,
    updatedAtMs: 1,
    payload: JSON.stringify({ agentSession: { creatorId: "human" } }),
  };
  await orchestrator.onLinearEvent(created);
  await jobs.tick();
  const itemId = await onlyItem(db);
  await followUpMember(db, "human", source);
  const open = await findOpenQuestion(db, "session");
  if (open?.kind === "plan-approval")
    await db.run((q) =>
      q.exec(
        q.orm
          .update(q.t.planProposal)
          .set({ project: PROJECT, parentIssueId: "parent" })
          .where(eq(q.t.planProposal.questionId, open.id)),
      ),
    );
  const reply = async (key: string, body: string) => {
    const at = ((await findOpenQuestion(db, "session"))?.createdAt ?? Date.now()) + 1;
    await orchestrator.onLinearEvent({
      ...created,
      dedupeKey: key,
      action: "prompted",
      activityId: key,
      body,
      payload: JSON.stringify({ agentActivity: { userId: "human" } }),
      updatedAtMs: at,
      activityCreatedAtMs: at,
    });
  };
  const responses = () =>
    tracker.progress.filter((update) => update.kind === "response").map((update) => update.body);
  return { db, tracker, purposes, prompts, jobs, outbox, itemId, reply, responses };
}

async function drain(outbox: OutboxDispatcher) {
  for (let round = 0; round < 20; round++) {
    await outbox.idle();
    if ((await outbox.tick()).length === 0) return;
  }
}

async function onlyItem(db: Db): Promise<string> {
  const [item] = await db.run((q) =>
    q.all(q.orm.select({ id: q.t.workItem.id }).from(q.t.workItem)),
  );
  return item!.id;
}

test("Create on a saved project proposal saves a group in Paws in blocks order", async () => {
  const { db, tracker, outbox, itemId, reply, responses } = await setup([block(issues)]);
  const question = (await findOpenQuestion(db, "session"))!;
  expect(question.kind).toBe("plan-approval");
  expect((await getWorkItem(db, itemId))?.state).toBe("awaiting_input");

  await reply("create", "Create project with 3 issues");
  await drain(outbox);
  expect((await getWorkItem(db, itemId))?.state).toBe("completed");
  expect((await listOutbox(db)).filter((row) => row.target !== "linear")).toEqual([]);
  expect(tracker).not.toHaveProperty("createPlanProject");
  expect([...tracker.epics.keys()]).toEqual(["parent"]);
  expect(tracker.epics.get("parent")?.subIssues).toEqual([]);
  expect(tracker).not.toHaveProperty("createSubIssues");
  expect(tracker).not.toHaveProperty("delegatePlanIssue");
  const children = await db.run((q) => listWorkGroupChildrenSteps(q, itemId));
  expect((await db.run((q) => itemFiledIssuesSteps(q, itemId))).map((c) => c.title)).toEqual(
    issues.map((i) => i.title),
  );
  for (const [index, child] of children.entries()) {
    const blockers = await db.run((q) => listItemBlockerNodesSteps(q, child));
    expect(blockers.map((b) => b.ref)).toEqual(index ? [children[index - 1]!.id] : []);
  }
  expect(responses()).toHaveLength(1);
  expect(responses()[0]).toContain("/dashboard/issues/");
}, 30_000);

test("an old delegate answer saves the plan once without delegating or filing", async () => {
  const { db, tracker, outbox, itemId, reply, responses } = await setup([block(issues)]);
  await reply("create", "Create and delegate the first issue");
  await drain(outbox);
  expect((await getWorkItem(db, itemId))?.state).toBe("completed");
  expect(tracker).not.toHaveProperty("createPlanProject");
  expect(tracker).not.toHaveProperty("delegatePlanIssue");
  await reply("create", "Create and delegate the first issue");
  await drain(outbox);
  expect((await db.run((q) => listWorkGroupChildrenSteps(q, itemId))).map((c) => c.state)).toEqual([
    "proposed",
    "proposed",
    "proposed",
  ]);
  expect(responses()).toHaveLength(1);
}, 30_000);

test.each(["open", "completed", "canceled"] as const)(
  "replaying a queued project keeps the %s filed prerequisite and saves only the remaining steps",
  async (state) => {
    const { db, tracker, outbox, itemId } = await setup([block(issues)]);
    const question = (await findOpenQuestion(db, "session"))!;
    const filed = {
      id: "old",
      url: null,
      issues: [{ id: "filed", identifier: "ENG-2", url: null }],
    };
    await db.run((q) =>
      q.exec(
        q.orm
          .update(q.t.question)
          .set({ status: "answered", answer: "Create", answeredBy: "human", answeredAt: 1 })
          .where(eq(q.t.question.id, question.id)),
      ),
    );
    await recordPlanProjectProgress(db, question.id, filed);
    const ref = planProjectIssueId(question.id, 1);
    if (state === "open")
      tracker.epics.set(ref, { ...tracker.epics.get("parent")!, linearIssueId: ref });
    else
      tracker.issueClosures.set(ref, {
        issueId: ref,
        organizationId: null,
        identifier: "ENG-3",
        stateType: state,
        closedAtMs: 1,
      });
    for (const attempt of [1, 2]) {
      await enqueueOutbox(db, {
        target: "linear",
        op: "linear.plan_project",
        orderingKey: "session",
        idempotencyKey: "legacy:" + attempt,
        payload: { questionId: question.id, itemId, sessionId: "session", issueId: "parent" },
        now: 1,
      });
      await drain(outbox);
    }
    expect((await getPlanProposal(db, question.id))?.projectFiled).toEqual(filed);
    expect(tracker).not.toHaveProperty("createPlanProject");
    const steps = await db.run((q) => itemFiledIssuesSteps(q, itemId));
    expect(steps.map((c) => c.title)).toEqual(issues.slice(2).map((i) => i.title));
    expect(await db.run((q) => listItemBlockerNodesSteps(q, { id: steps[0]!.sourceRef }))).toEqual(
      state === "completed" ? [] : [{ kind: "linear", ref }],
    );
  },
  30_000,
);

test("Discard files no project and completes the item", async () => {
  const { db, tracker, outbox, itemId, reply, responses } = await setup([block(issues)]);
  await reply("discard", "Discard");
  await outbox.idle();
  expect((await getWorkItem(db, itemId))?.state).toBe("completed");
  expect(tracker).not.toHaveProperty("createPlanProject");
  expect(tracker).not.toHaveProperty("delegatePlanIssue");
  expect(tracker.epics.get("parent")?.subIssues).toEqual([]);
  expect(responses()).toEqual(["Discarded the proposal. Nothing was filed."]);
}, 30_000);
