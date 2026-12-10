import { afterEach, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { systemClock } from "../src/core";
import { useSettingsStore, writePlanningSettings } from "../src/config";
import { JobLoop, OutboxDispatcher, getTaskSteps, getWorkItem, type Db } from "../src/db";
import { createFakeTracker, type AcceptedLinearEvent } from "../src/linear";
import { attachOrchestrator, type AgentLaunch } from "../src/loop";
import { findOpenQuestion } from "../src/questions";
import { handlePlanningSettingsRequest, type PlanningSettingsOptions } from "../src/settings";
import { workspaceAdmission } from "./fake-workspace";
import { policyFixtureRepo, tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { sectionSettings } from "./saved-settings";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const plan = [
  'One step.\n```json\n{"subIssues":[{"title":"Draft the project","problem":"An idea.",',
  '"evidence":"An empty issue.","change":["decided: Draft it."],"hardCases":"None.",',
  '"acceptance":["Closeout test passes"],"leaveAlone":"Nothing.","sizeBudget":100,"blockedBy":[]}]}\n```',
].join("");

async function storeHome(home: string) {
  const { db, close } = await tempStore();
  const settings = await useSettingsStore(home, sectionSettings(db));
  cleanups.push(close, () => {
    settings.release();
    rmSync(home, { recursive: true, force: true });
  });
  return db;
}

async function instance(description: string | null, planning: boolean | null) {
  const home = tempHome();
  const root = join(home, "paws");
  mkdirSync(root);
  const source = policyFixtureRepo(home);
  const db = await storeHome(home);
  if (planning !== null) await writePlanningSettings(home, { enabled: planning });
  const tracker = createFakeTracker([
    {
      linearIssueId: "parent",
      identifier: "ENG-1",
      title: "Plan a new idea",
      description,
      subIssues: [],
    },
  ]);
  const purposes: string[] = [];
  const launch: AgentLaunch = (input) => {
    purposes.push(input.purpose);
    const script = join(home, `${purposes.length}.script.json`);
    const text =
      input.purpose === "classify"
        ? JSON.stringify({ mode: "answer", repository: false })
        : input.purpose === "plan"
          ? plan
          : "Done.";
    writeFileSync(
      script,
      JSON.stringify({
        steps: [
          {
            type: "update",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
          },
          { type: "end" },
        ],
      }),
    );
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
  const orchestrator = attachOrchestrator({
    store: db,
    admission: workspaceAdmission(db),
    jobs,
    outbox: new OutboxDispatcher(db, systemClock),
    home,
    pawsRoot: root,
    tracker,
    secretsDir: join(root, "secrets"),
    linearTaskModes: true,
    repositories: [{ owner: "acme", repo: "app", remoteUrl: source }],
    repositoryAccess: async () => true,
    launch,
  });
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
  return { db, tracker, purposes, jobs, orchestrator, created, itemId };
}

async function onlyItem(db: Db): Promise<string> {
  const [item] = await db.run((q) =>
    q.all(q.orm.select({ id: q.t.workItem.id }).from(q.t.workItem)),
  );
  return item!.id;
}

for (const [name, description] of [
  ["empty", ""],
  ["missing", null],
  ["blank", "  \n\n   \n"],
] as const)
  test(`with planning on, a ${name} description becomes a project plan without the classifier`, async () => {
    const { db, purposes, itemId } = await instance(description, true);
    expect(await db.run((q) => getTaskSteps(q, itemId))).toEqual({
      mode: "plan",
      planScope: "project",
    });
    expect(purposes).not.toContain("classify");
    expect(purposes).toContain("plan");
  });

test("with planning on, a description with text is classified as today", async () => {
  const { db, purposes, itemId } = await instance("Explain the merge lane.", true);
  expect(purposes[0]).toBe("classify");
  expect(await db.run((q) => getTaskSteps(q, itemId))).toEqual({ mode: "answer", planScope: null });
});

for (const planning of [false, null])
  test(`with planning ${planning === null ? "unset" : "off"}, an empty description is classified as today`, async () => {
    const { db, purposes, itemId } = await instance("", planning);
    expect(purposes[0]).toBe("classify");
    expect(await db.run((q) => getTaskSteps(q, itemId))).toEqual({
      mode: "answer",
      planScope: null,
    });
  });

test("a later edit of the description keeps the project plan scope", async () => {
  const { db, tracker, purposes, jobs, orchestrator, created, itemId } = await instance("", true);
  expect((await getWorkItem(db, itemId))?.state).toBe("awaiting_input");
  tracker.epics.set("parent", {
    linearIssueId: "parent",
    identifier: "ENG-1",
    title: "Plan a new idea",
    description: "Explain the merge lane.",
    subIssues: [],
  });
  const at = ((await findOpenQuestion(db, "session"))?.createdAt ?? Date.now()) + 1;
  await orchestrator.onLinearEvent({
    ...created,
    dedupeKey: "edit",
    action: "prompted",
    activityId: "edit",
    body: "Split the first one",
    payload: JSON.stringify({ agentActivity: { userId: "human" } }),
    updatedAtMs: at,
    activityCreatedAtMs: at,
  });
  await jobs.tick();
  expect(purposes.filter((purpose) => purpose === "plan")).toHaveLength(2);
  expect(purposes).not.toContain("classify");
  expect(await db.run((q) => getTaskSteps(q, itemId))).toEqual({
    mode: "plan",
    planScope: "project",
  });
});

test("members read planning sessions, only admins change them, and a fresh workspace reads off", async () => {
  const home = tempHome();
  await storeHome(home);
  const url = "http://127.0.0.1:8787/api/settings/planning";
  const audits: string[] = [];
  const options = (role: string): PlanningSettingsOptions => ({
    home,
    csrfToken: "csrf",
    role,
    audit: async (action, subject) => {
      audits.push(`${action}: ${subject}`);
    },
  });
  const put = (body: unknown) =>
    new Request(url, {
      method: "PUT",
      headers: { "content-type": "application/json", "x-paws-csrf": "csrf" },
      body: JSON.stringify(body),
    });
  const call = async (request: Request, role: string) =>
    (await handlePlanningSettingsRequest(request, options(role)))!;
  expect(await (await call(new Request(url), "member")).json()).toEqual({ enabled: false });
  expect((await call(put({ enabled: true }), "member")).status).toBe(403);
  expect((await call(put({ enabled: "yes" }), "admin")).status).toBe(400);
  expect(audits).toEqual([]);
  expect(await (await call(put({ enabled: true }), "admin")).json()).toEqual({ enabled: true });
  expect(audits).toEqual(["settings.planning: Set planning sessions (experimental) on"]);
  expect(await (await call(new Request(url), "member")).json()).toEqual({ enabled: true });
});
