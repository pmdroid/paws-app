import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { McpServer as FakeMcp } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import type { FakeResult } from "../src/acp/testing/script";
import { systemClock } from "../src/core";
import { useSettingsStore, writeExperimentalSettings, writePlanningSettings } from "../src/config";
import {
  JobLoop,
  OutboxDispatcher,
  getPlanProposal,
  getWorkItem,
  listOutbox,
  type Db,
} from "../src/db";
import { createFakeTracker, type AcceptedLinearEvent } from "../src/linear";
import { attachOrchestrator, type AgentLaunch } from "../src/loop";
import { writeMcpServers } from "../src/mcp-servers";
import { findOpenQuestion } from "../src/questions";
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
    project: { name: "Team board", description: "A board for the team." },
    issues: entries,
    mocks: [MOCK],
  })}\n\`\`\``;

async function fakeMcp(url: string | URL, init?: RequestInit) {
  const server = new FakeMcp({ name: "fake", version: "1" });
  server.registerTool(
    "search",
    { inputSchema: { query: z.string() }, annotations: { readOnlyHint: true } },
    async ({ query }) => ({ content: [{ type: "text" as const, text: `found ${query}` }] }),
  );
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  await server.connect(transport);
  return transport.handleRequest(new Request(String(url), init));
}

async function setup(plans: string[], mcp?: { switchOn: boolean; mode: string }) {
  const home = tempHome();
  const root = join(home, "paws");
  mkdirSync(root);
  const source = policyFixtureRepo(home);
  const { db, close } = await tempStore();
  const settings = await useSettingsStore(home, sectionSettings(db));
  await writePlanningSettings(home, { enabled: true });
  if (mcp?.switchOn) await writeExperimentalSettings(root, { mcpServers: true });
  const search = { name: "search", description: "Search", inputSchema: { type: "object" } };
  if (mcp)
    await writeMcpServers(db, () => [
      {
        id: "sentry",
        name: "Sentry",
        url: "https://mcp.sentry.example/mcp",
        headerNames: [],
        allowedTools: ["search"],
        readOnlyTools: [],
        slackChannel: false,
        enabled: true,
        catalog: { tools: [{ ...search, readOnlyHint: true }], fetchedAt: 1 },
      },
    ]);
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
        ? JSON.stringify({ mode: mcp?.mode ?? "planning" })
        : (plans[purposes.filter((purpose) => purpose === "plan").length - 1] ?? plans.at(-1)!);
    const script = join(home, `${purposes.length}.script.json`);
    const update = { sessionUpdate: "agent_message_chunk", content: { type: "text", text } };
    const call = { type: "host_tool", name: "sentry__search", arguments: { query: "boom" } };
    const steps = [...(mcp && input.purpose === "plan" ? [call] : []), { type: "update", update }];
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
    ...(mcp ? { mcpConnection: { fetch: fakeMcp, timeoutMs: 5_000 } } : {}),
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
  const trace = (turn: number): FakeResult =>
    JSON.parse(readFileSync(join(home, `${turn}.trace.json`), "utf8"));
  return { db, tracker, purposes, prompts, jobs, outbox, itemId, reply, responses, trace };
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

test("a project plan asks to create the project, and Create files it with its issues in blocks order", async () => {
  const { db, tracker, prompts, outbox, itemId, reply, responses } = await setup([block(issues)]);
  expect(prompts.at(-1)).toContain('{"project":{"name":"...","description":"..."},"issues":[');
  const question = (await findOpenQuestion(db, "session"))!;
  expect(question).toMatchObject({
    kind: "plan-approval",
    options: ["Create project with 3 issues", "Create and delegate the first issue", "Discard"],
  });
  expect(question.body).toContain("Proposed project for ENG-1: **Team board**");
  expect(question.body).toContain(`![Mock 1](<${MOCK}>)`);
  expect((await getWorkItem(db, itemId))?.state).toBe("awaiting_input");

  await reply("create", "Create project with 3 issues");
  await drain(outbox);
  expect((await getWorkItem(db, itemId))?.state).toBe("completed");
  expect((await listOutbox(db)).filter((row) => row.target !== "linear")).toEqual([]);
  expect(tracker.planProjects).toHaveLength(1);
  const [project] = tracker.planProjects;
  expect(project).toMatchObject({ name: "Team board", key: question.id });
  expect(project!.content).toBe(`A board for the team.\n\n![Mock 1](${MOCK})`);
  expect(tracker.planProjectIssues.map((entry) => [entry.title, entry.projectId])).toEqual(
    issues.map((entry) => [entry.title, project!.id]),
  );
  const ids = tracker.planProjectIssues.map((entry) => entry.id);
  expect(tracker.repositoryLabels).toEqual(
    ids.map((id) => ({ issueId: id, repository: "acme/app" })),
  );
  expect(tracker.planProjectRelations).toEqual([
    { issueId: ids[0]!, relatedIssueId: ids[1]! },
    { issueId: ids[1]!, relatedIssueId: ids[2]! },
  ]);
  expect(tracker.completedPlaceholders).toEqual([{ issueId: "parent", projectId: project!.id }]);
  expect(tracker.subIssueRequests).toEqual([]);
  expect(tracker.planProjectDelegations).toEqual([]);
  expect(responses()).toEqual([
    [
      `Created the project [Team board](<${project!.url}>) with 3 issues in blocks order:`,
      ...tracker.planProjectIssues.map(
        (entry, index) => `${index + 1}. [${entry.identifier}](<${entry.url}>)`,
      ),
      "Nothing was delegated; delegate the first one to start.",
    ].join("\n"),
  ]);
}, 30_000);

test("Create and delegate the first issue delegates only the first issue, after the relations, once", async () => {
  const { db, tracker, outbox, itemId, reply, responses } = await setup([block(issues)]);
  await reply("create", "Create and delegate the first issue");
  await drain(outbox);
  expect((await getWorkItem(db, itemId))?.state).toBe("completed");
  expect(tracker.planProjects).toHaveLength(1);
  expect(tracker.planProjectIssues).toHaveLength(3);
  expect(tracker.completedPlaceholders).toHaveLength(1);
  const [first] = tracker.planProjectIssues;
  expect(tracker.planProjectDelegations).toEqual([{ issueId: first!.id, relations: 2 }]);
  expect(responses()).toHaveLength(1);
  expect(responses()[0]!.split("\n").at(-1)).toBe(`Delegated ${first!.identifier} to Paws.`);

  await db.run((q) =>
    q.exec(
      q.orm
        .update(q.t.outbox)
        .set({ status: "pending", notBefore: 0, lockedBy: null, lockedUntil: null })
        .where(eq(q.t.outbox.op, "linear.plan_project")),
    ),
  );
  await drain(outbox);
  expect(tracker.planProjectDelegations).toHaveLength(1);
  expect(tracker.planProjectIssues).toHaveLength(3);
  expect(responses()).toHaveLength(1);
}, 30_000);

test("a filing that fails after the project and one issue reuses both on retry", async () => {
  const { db, tracker, outbox, reply, responses } = await setup([block(issues)]);
  const question = (await findOpenQuestion(db, "session"))!;
  tracker.planProjectFailures.set(1, new Error("Linear is down"));
  await reply("create", "Create");
  await drain(outbox);
  expect(tracker.planProjects).toHaveLength(1);
  expect(tracker.planProjectIssues).toHaveLength(1);
  const saved = (await getPlanProposal(db, question.id))!;
  expect(saved.projectFiled).toMatchObject({ id: tracker.planProjects[0]!.id });
  expect(saved.projectFiled?.issues.map((entry) => entry.id)).toEqual([
    tracker.planProjectIssues[0]!.id,
  ]);
  expect(saved.filed).toBeNull();

  await db.run((q) =>
    q.exec(
      q.orm
        .update(q.t.outbox)
        .set({ status: "pending", notBefore: 0, lockedBy: null, lockedUntil: null })
        .where(eq(q.t.outbox.op, "linear.plan_project")),
    ),
  );
  await drain(outbox);
  expect(tracker.planProjectRequests.at(-1)?.filed?.issues).toHaveLength(1);
  expect(tracker.planProjects).toHaveLength(1);
  expect(tracker.planProjectIssues.map((entry) => entry.title)).toEqual(
    issues.map((entry) => entry.title),
  );
  expect(tracker.planProjectRelations).toHaveLength(2);
  expect((await getPlanProposal(db, question.id))?.filed).toHaveLength(3);
  expect(responses()).toHaveLength(1);
}, 30_000);

test("an issue missing a section gets the format retry", async () => {
  const broken = issues.map((entry, index) => (index === 1 ? { ...entry, evidence: "" } : entry));
  const { db, itemId, tracker } = await setup([block(broken)]);
  expect((await getWorkItem(db, itemId))?.state).toBe("queued");
  expect(await findOpenQuestion(db, "session")).toBeNull();
  const jobs = await db.run((q) =>
    q.all(q.orm.select().from(q.t.job).where(eq(q.t.job.queue, "run.resume"))),
  );
  expect(jobs.map((job) => [job.jobKey?.split(":")[0], job.payload])).toEqual([
    [
      "plan-format",
      expect.objectContaining({
        reason: "follow_up",
        handoff:
          "Return the complete plan with these problems fixed:\n\nSub-issue 2: evidence must be non-empty text.",
      }),
    ],
  ]);
  expect(tracker.planProjectRequests).toEqual([]);
}, 30_000);

test("Discard files no project and completes the item", async () => {
  const { db, tracker, outbox, itemId, reply, responses } = await setup([block(issues)]);
  await reply("discard", "Discard");
  await outbox.idle();
  expect((await getWorkItem(db, itemId))?.state).toBe("completed");
  expect(tracker.planProjectRequests).toEqual([]);
  expect(tracker.planProjects).toEqual([]);
  expect(tracker.completedPlaceholders).toEqual([]);
  expect(responses()).toEqual(["Discarded the proposal. Nothing was filed."]);
}, 30_000);

test("a project plan turn is offered the allowlisted MCP tools, and a call answers", async () => {
  const { purposes, trace } = await setup([block(issues)], { switchOn: true, mode: "planning" });
  const plan = trace(purposes.indexOf("plan") + 1);
  expect(plan.tools).toContain("sentry__search");
  expect(plan.hostTools).toEqual([{ name: "sentry__search", ok: true, text: "found boom" }]);
}, 30_000);

for (const [mode, switchOn] of [
  ["plan", true],
  ["planning", false],
] as const)
  test(`a ${mode} turn with the switch ${switchOn ? "on" : "off"} has no MCP tools`, async () => {
    const { purposes, trace } = await setup([block(issues)], { switchOn, mode });
    const plan = trace(purposes.indexOf("plan") + 1);
    expect(plan.tools?.length).toBeGreaterThan(0);
    expect(plan.tools).not.toContain("sentry__search");
    expect(plan.hostTools?.[0]?.ok).toBe(false);
  }, 30_000);
