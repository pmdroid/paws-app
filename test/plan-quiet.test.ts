import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { FakeClock } from "../src/core";
import { useSettingsStore, writePlanningSettings } from "../src/config";
import { JobLoop, OutboxDispatcher, getWorkItem, type Db } from "../src/db";
import { createFakeTracker, type AcceptedLinearEvent } from "../src/linear";
import { attachOrchestrator, type AgentLaunch } from "../src/loop";
import { findOpenQuestion } from "../src/questions";
import { workspaceAdmission } from "./fake-workspace";
import { policyFixtureRepo, tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { sectionSettings } from "./saved-settings";
import { waitFor } from "./wait-for";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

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

const PROJECT = `A board.\n\n\`\`\`json\n${JSON.stringify({
  project: { name: "Team board", description: "A board for the team." },
  issues,
  mocks: [],
})}\n\`\`\``;

const SUB_ISSUES = `Two steps.\n\n\`\`\`json\n${JSON.stringify({ subIssues: issues.slice(0, 2) })}\n\`\`\``;

type Turn = { text: string; delayMs?: number; ask?: string };

async function setup(turns: Turn[], mode = "planning") {
  const home = tempHome();
  const root = join(home, "paws");
  mkdirSync(root);
  const source = policyFixtureRepo(home);
  const { db, close } = await tempStore();
  const settings = await useSettingsStore(home, sectionSettings(db));
  await writePlanningSettings(home, { enabled: true });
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
  const launch: AgentLaunch = (input) => {
    purposes.push(input.purpose);
    const plan = purposes.filter((purpose) => purpose === "plan").length - 1;
    const turn = input.purpose === "plan" ? (turns[plan] ?? turns.at(-1)!) : null;
    const text = turn ? turn.text : JSON.stringify({ mode });
    const script = join(home, `${purposes.length}.script.json`);
    const update = { sessionUpdate: "agent_message_chunk", content: { type: "text", text } };
    const steps = [
      ...(turn?.ask ? [{ type: "ask_team", question: turn.ask }] : []),
      { type: "update", update, ...(turn?.delayMs ? { delayMs: turn.delayMs } : {}) },
      { type: "end" },
    ];
    writeFileSync(script, JSON.stringify({ steps }));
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
  const clock = new FakeClock(1_000_000);
  const jobs = new JobLoop(db, clock);
  const outbox = new OutboxDispatcher(db, clock);
  const orchestrator = attachOrchestrator({
    store: db,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    clock,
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
    updatedAtMs: clock.now(),
    payload: JSON.stringify({ agentSession: { creatorId: "human" } }),
  };
  await orchestrator.onLinearEvent(created);
  const reply = async (key: string, body: string) => {
    clock.advance(1);
    const at = clock.now();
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
  const responses = async () => {
    await outbox.idle();
    while ((await outbox.tick()).length) await outbox.idle();
    return tracker.progress
      .filter((update) => update.kind === "response")
      .map((update) => update.body);
  };
  const prompts = () =>
    readdirSync(home)
      .filter((name) => name.endsWith(".trace.json"))
      .flatMap((name) => {
        const trace = JSON.parse(readFileSync(join(home, name), "utf8")) as { prompts?: unknown[] };
        return (trace.prompts ?? []).map((prompt: unknown) => JSON.stringify(prompt));
      });
  const promptSent = (launchIndex: number) => () => {
    const path = join(home, `${launchIndex}.trace.json`);
    if (!existsSync(path)) return false;
    try {
      return Boolean((JSON.parse(readFileSync(path, "utf8")) as { prompts?: unknown[] }).prompts);
    } catch {
      return false;
    }
  };
  return { db, tracker, clock, jobs, purposes, reply, responses, prompts, promptSent };
}

async function onlyItem(db: Db): Promise<string> {
  const [item] = await db.run((q) =>
    q.all(q.orm.select({ id: q.t.workItem.id }).from(q.t.workItem)),
  );
  return item!.id;
}

async function resumes(db: Db) {
  const rows = await db.run((q) => q.all(q.orm.select().from(q.t.job)));
  return rows
    .filter((job) => job.queue === "run.resume")
    .map((job) => ({
      key: job.jobKey ?? "",
      handoff: (job.payload as { handoff?: string }).handoff,
    }));
}

test("three quick replies to a project proposal start one round with all three in order", async () => {
  const { db, clock, jobs, reply, purposes } = await setup([{ text: PROJECT }]);
  await jobs.tick();
  const itemId = await onlyItem(db);
  expect((await findOpenQuestion(db, "session"))?.kind).toBe("plan-approval");
  await reply("one", "Drop the filters.");
  clock.advance(10_000);
  await reply("two", "Add a calendar.");
  clock.advance(20_000);
  await reply("three", "Name it Planner.");
  clock.advance(59_000);
  await jobs.tick();
  expect(await resumes(db)).toEqual([]);
  expect((await getWorkItem(db, itemId))?.state).toBe("awaiting_input");

  clock.advance(1_000);
  await jobs.tick();
  const rounds = await resumes(db);
  expect(rounds.map((round) => round.key.split(":")[0])).toEqual(["plan-edit"]);
  expect(rounds[0]!.handoff).toContain(
    "Requested change: Drop the filters.\n\nAdd a calendar.\n\nName it Planner.",
  );
  while ((await jobs.tick()) !== null);
  expect(purposes.filter((purpose) => purpose === "plan")).toHaveLength(2);
}, 30_000);

test("a reply during a running round reaches the running agent and restarts nothing", async () => {
  const { db, jobs, reply, promptSent, prompts, purposes } = await setup([
    { text: PROJECT, delayMs: 2_000 },
  ]);
  const ticking = jobs.tick();
  await waitFor(() => purposes.includes("plan"), { timeoutMs: 15_000 });
  await waitFor(promptSent(purposes.length), { timeoutMs: 15_000 });
  await reply("during", "Also add a calendar.");
  await ticking;
  expect(prompts().filter((prompt) => prompt.includes("Also add a calendar."))).toHaveLength(1);
  expect(await resumes(db)).toEqual([]);
  expect((await findOpenQuestion(db, "session"))?.kind).toBe("plan-approval");
}, 30_000);

test("Discard during a running round stops it and files nothing", async () => {
  const { db, tracker, jobs, reply, promptSent, purposes, responses } = await setup([
    { text: PROJECT, delayMs: 2_000 },
  ]);
  const ticking = jobs.tick();
  await waitFor(() => purposes.includes("plan"), { timeoutMs: 15_000 });
  await waitFor(promptSent(purposes.length), { timeoutMs: 15_000 });
  await reply("discard", "Discard");
  await ticking;
  const item = await getWorkItem(db, await onlyItem(db));
  expect(item?.state).not.toBe("running");
  expect(await findOpenQuestion(db, "session")).toBeNull();
  expect(tracker.planProjectRequests).toEqual([]);
  expect(await responses()).toContain("Discarded the proposal. Nothing was filed.");
}, 30_000);

test("Create before any proposal gets the no-proposal reply and changes nothing", async () => {
  const { db, tracker, jobs, reply, promptSent, prompts, purposes, responses } = await setup([
    { text: PROJECT, delayMs: 2_000 },
  ]);
  const ticking = jobs.tick();
  await waitFor(() => purposes.includes("plan"), { timeoutMs: 15_000 });
  await waitFor(promptSent(purposes.length), { timeoutMs: 15_000 });
  await reply("create", "Create project with 3 issues");
  await ticking;
  expect(await responses()).toContain(
    "There is no proposal to create yet. Paws posts one when the plan is ready; reply Discard to end the session.",
  );
  expect(prompts().some((prompt) => prompt.includes("Create project with 3 issues"))).toBe(false);
  expect(tracker.planProjectRequests).toEqual([]);
  expect(await resumes(db)).toEqual([]);
  expect((await findOpenQuestion(db, "session"))?.kind).toBe("plan-approval");
}, 30_000);

test("two quick answers to the agent's question reach the run as one answer", async () => {
  const { db, clock, jobs, reply } = await setup([
    { text: PROJECT, ask: "Which teams use the board?" },
    { text: PROJECT },
  ]);
  await jobs.tick();
  const question = (await findOpenQuestion(db, "session"))!;
  expect(question.kind).toBe("agent");
  await reply("first", "Design and support.");
  clock.advance(5_000);
  await reply("second", "Sales later.");
  await jobs.tick();
  expect(await resumes(db)).toEqual([]);
  clock.advance(60_000);
  await jobs.tick();
  const rounds = await resumes(db);
  const answers = rounds.filter((round) => round.key === `resume:answer:${question.id}`);
  expect(answers).toHaveLength(1);
  expect(answers[0]!.handoff).toContain("Answer: Design and support.\n\nSales later.");
  expect(rounds.some((round) => round.key.startsWith("plan-edit:"))).toBe(false);
}, 30_000);

test("a plain plan still restarts on the first edit reply", async () => {
  const { db, jobs, reply } = await setup([{ text: SUB_ISSUES }], "plan");
  await jobs.tick();
  expect((await findOpenQuestion(db, "session"))?.kind).toBe("plan-approval");
  await reply("edit", "Drop the cards.");
  const rounds = await resumes(db);
  expect(rounds.map((round) => round.key.split(":")[0])).toEqual(["plan-edit"]);
  expect(rounds[0]!.handoff).toContain("Requested change: Drop the cards.");
}, 30_000);

test("Discard as an answer to the agent's question answers it and cancels nothing", async () => {
  const { db, clock, jobs, reply, tracker } = await setup([
    { text: PROJECT, ask: "Should the old board stay?" },
    { text: PROJECT },
  ]);
  await jobs.tick();
  const question = (await findOpenQuestion(db, "session"))!;
  expect(question.kind).toBe("agent");
  await reply("discard", "Discard");
  expect((await getWorkItem(db, await onlyItem(db)))?.state).toBe("awaiting_input");
  clock.advance(60_000);
  await jobs.tick();
  const answers = (await resumes(db)).filter(
    (round) => round.key === `resume:answer:${question.id}`,
  );
  expect(answers[0]!.handoff).toContain("Answer: Discard");
  expect(tracker.planProjectRequests).toEqual([]);
}, 30_000);

test("Create after a held edit joins the edit round instead of filing", async () => {
  const { db, clock, jobs, reply, tracker } = await setup([{ text: PROJECT }]);
  await jobs.tick();
  expect((await findOpenQuestion(db, "session"))?.kind).toBe("plan-approval");
  await reply("edit", "Also add a docs issue.");
  clock.advance(10_000);
  await reply("create", "Create");
  expect(tracker.planProjectRequests).toEqual([]);
  clock.advance(60_000);
  await jobs.tick();
  const rounds = await resumes(db);
  expect(rounds.map((round) => round.key.split(":")[0])).toEqual(["plan-edit"]);
  expect(rounds[0]!.handoff).toContain("Requested change: Also add a docs issue.\n\nCreate");
  expect(tracker.planProjectRequests).toEqual([]);
}, 30_000);
