import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  ensureLinearSessionSteps,
  getWorkItemSteps,
  itemFiledIssuesSteps,
  insertRunSteps,
  recordConnectionReadsSteps,
  recordItemFiledIssueSteps,
  putWorkspaceUserSteps,
  requireLinearTaskDelegationSteps,
  syncWorkspaceMemberSteps,
  type Db,
} from "../db";
import { createFakeTracker, type AgentIssue } from "../linear";
import { LINEAR_TOOLS_NOTE, linearToolsFor } from "./linear-tools";
import { joinHostTools } from "./repositories";
import { insertWorkItemSteps, withoutForeignKeys } from "../../test/pglite-fixtures";
import { runnerTools, validHostToolDefinitions } from "../../test/host-tool-definitions";
import { tempStore } from "../../test/pglite";

const stores: { close(): Promise<void> }[] = [];
afterEach(() => Promise.all(stores.splice(0).map((store) => store.close())));

const issue = (id: string, identifier: string, team: string) => ({
  ...{
    id,
    identifier,
    title: identifier,
    url: null,
    state: null,
    teamKey: identifier.split("-")[0]!,
  },
  ...{ assignee: null, delegate: null, updatedAt: "2026-11-20T00:00:00.000Z", project: null },
  ...{ parent: null, description: "", labels: [], relations: [], comments: [], teamIds: [team] },
});

async function setup(options: { mode?: string | null; creator?: string | null } = {}) {
  const handle = await tempStore();
  stores.push(handle);
  const db: Db = handle.db;
  await withoutForeignKeys(db);
  await db.run(function* (q) {
    yield* q.exec(
      q.orm
        .insert(q.t.workspace)
        .values({ id: "ws", linearOrganizationId: "org", name: "ws", createdAt: 0 }),
    );
    yield* insertWorkItemSteps(q, "item");
    yield* q.exec(
      q.orm.update(q.t.workItem).set({ sessionKey: "session" }).where(eq(q.t.workItem.id, "item")),
    );
    const mode = options.mode === undefined ? "code" : options.mode;
    if (mode) yield* q.exec(q.orm.insert(q.t.workItemTask).values({ itemId: "item", mode }));
    yield* ensureLinearSessionSteps(q, {
      ...{ sessionId: "session", organizationId: "org", appUserId: "app" },
      ...{ issueId: "issue-item", now: 0 },
    });
    const creatorId = options.creator === undefined ? "linear-ann" : options.creator;
    yield* q.exec(
      q.orm
        .update(q.t.linearSession)
        .set({ creatorId })
        .where(eq(q.t.linearSession.sessionId, "session")),
    );
    yield* putWorkspaceUserSteps(q, {
      id: "ann",
      linearUserId: "linear-ann",
      name: "Ann",
      email: "a@x",
    });
    yield* syncWorkspaceMemberSteps(q, {
      ...{ workspaceId: "ws", userId: "ann", role: "member", active: true },
      ...{ teamIds: ["eng"], now: 1 },
    });
    yield* requireLinearTaskDelegationSteps(q, {
      ...{ itemId: "item", issueId: "issue-item", teamId: "pas", appUserId: "app" },
    });
  });
  const tracker = createFakeTracker();
  tracker.agentTeams.push({ id: "pas", key: "PAS", name: "Pascal", private: false });
  tracker.agentIssues.push(
    issue("issue-item", "PAS-1", "pas") as AgentIssue & { teamIds: string[] },
    issue("eng-1", "ENG-1", "eng") as AgentIssue & { teamIds: string[] },
    issue("ops-1", "OPS-1", "ops") as AgentIssue & { teamIds: string[] },
    issue("pas-2", "PAS-2", "pas") as AgentIssue & { teamIds: string[] },
  );
  const run = await db.run((q) => insertRunSteps(q, { itemId: "item", now: 0 }));
  const item = (await db.run((q) => getWorkItemSteps(q, "item")))!;
  const tools = () => linearToolsFor({ store: db, tracker, item });
  return { db, run, tracker, tools };
}

const names = [
  "search_issues",
  "get_issue",
  "list_teams",
  "list_projects",
  "list_labels",
  "list_states",
];
const removed = ["create_issue", "update_issue", "assign_issue"];

test("a code-mode item gets only reads, and answer, plan and unresolved delegators get none", async () => {
  expect((await (await setup()).tools())?.definitions.map((tool) => tool.name)).toEqual(names);
  expect(await (await setup({ mode: null })).tools()).toBeDefined();
  expect(await (await setup({ mode: "answer" })).tools()).toBeUndefined();
  expect(await (await setup({ mode: "plan" })).tools()).toBeUndefined();
  expect(await (await setup({ creator: null })).tools()).toBeUndefined();
  expect(await (await setup({ creator: "linear-stranger" })).tools()).toBeUndefined();
});

const described = (
  definitions: readonly { name: string; description: string; inputSchema: unknown }[],
) =>
  Object.fromEntries(
    definitions.map((tool) => {
      const { properties } = tool.inputSchema as {
        properties: Record<string, { description?: string }>;
      };
      const params = Object.entries(properties).map(([key, value]) => [key, value.description]);
      return [tool.name, [tool.description, Object.fromEntries(params)]];
    }),
  );

test("each tool and every parameter is described, within the host tool limits", async () => {
  const definitions = (await (await setup()).tools())!.definitions;
  expect(validHostToolDefinitions(definitions)).toBe(true);
  const id = "The issue's identifier, such as ENG-123, or its Linear id.";
  expect(described(definitions)).toEqual({
    search_issues: [
      "Search Linear issues by text or issue identifier within the delegating person's teams.",
      {
        query: "Search text or a Linear issue identifier, such as ENG-123.",
        limit: "Maximum number of results: 10 by default, at most 25.",
      },
    ],
    get_issue: ["Read a Linear issue, including its relations and recent comments.", { id }],
    list_teams: ["List the Linear teams the delegating person belongs to.", {}],
    list_projects: ["List the projects of the delegating person's Linear teams.", {}],
    list_labels: ["List the labels of the delegating person's Linear teams.", {}],
    list_states: ["List the workflow states of the delegating person's Linear teams.", {}],
  });
});

test("search_issues returns only issues of the delegating person's teams", async () => {
  const tools = (await (await setup()).tools())!;
  const found = await tools.call("search_issues", { query: "-1" });
  expect(JSON.parse(found.text).map((row: { identifier: string }) => row.identifier)).toEqual([
    "ENG-1",
  ]);
  expect((await tools.call("get_issue", { id: "OPS-1" })).text).toBe(
    "No issue OPS-1 in your teams.",
  );
});

test("create_issue cannot file or delegate, including on retry after restart", async () => {
  const { db, tracker, tools } = await setup();
  const before = structuredClone(tracker.agentIssues);
  for (const set of [(await tools())!, (await tools())!]) {
    for (const start of [false, true]) {
      const result = await set.call("create_issue", {
        title: "Follow-up",
        description: "Do it.",
        start,
      });
      expect(result.isError).toBe(true);
      expect(result.text).toContain("Left for later");
    }
  }
  expect(tracker.agentIssues).toEqual(before);
  expect(tracker.agentIssueCalls).toEqual([]);
  expect(await db.run((q) => itemFiledIssuesSteps(q, "item"))).toEqual([]);
});

test("a retry preserves the original link to a previously filed issue", async () => {
  const { db, run, tracker, tools } = await setup();
  const row = {
    itemId: "item",
    sourceKind: "linear",
    sourceRef: "pas-2",
    identifier: "PAS-2",
    title: "Follow-up",
    url: "https://linear.app/x/issue/PAS-2",
    started: true,
    runId: run.id,
    filedAt: 1,
  };
  await db.run((q) => recordItemFiledIssueSteps(q, row));
  const call = { title: "Follow-up", description: "Do it.", start: true };
  for (const set of [(await tools())!, (await tools())!])
    expect((await set.call("create_issue", call)).isError).toBe(true);
  expect(await db.run((q) => itemFiledIssuesSteps(q, "item"))).toEqual([
    expect.objectContaining(row),
  ]);
  expect(tracker.agentIssueCalls).toEqual([]);
});

test("update_issue and assign_issue change neither the current issue nor another one", async () => {
  const { tracker, tools } = await setup();
  const set = (await tools())!;
  const before = structuredClone(tracker.agentIssues);
  for (const id of ["PAS-1", "PAS-2", "ENG-1"]) {
    for (const name of ["update_issue", "assign_issue"]) {
      const result = await set.call(name, {
        id,
        title: "Renamed",
        state: "Done",
        labels: ["Review"],
      });
      expect(result.isError).toBe(true);
      expect(result.text).toContain("Edit issues in Linear.");
    }
  }
  expect(tracker.agentIssues).toEqual(before);
  expect(tracker.agentIssueCalls).toEqual([]);
});

async function readFromConnection(db: Db, runId: string) {
  await db.run((q) =>
    recordConnectionReadsSteps(q, [
      {
        ...{ runId, readRunId: runId, itemId: "item", workspaceId: "ws", memberId: "ann" },
        ...{ destination: "code", grantId: "grant", connectionId: "conn" },
        ...{ operation: "issues.get", resource: "project-1", createdAt: 1 },
      },
    ]),
  );
}

test("create_issue after a historical Connections read files and delegates nothing", async () => {
  const { db, run, tracker, tools } = await setup();
  await readFromConnection(db, run.id);
  const set = (await tools())!;
  const refused = await set.call("create_issue", { title: "Next", description: "", start: true });
  expect(refused.isError).toBe(true);
  expect(tracker.agentIssueCalls).toEqual([]);
  expect(await db.run((q) => itemFiledIssuesSteps(q, "item"))).toEqual([]);
});

test("without Connections reads, an agent still gets only the six read methods", async () => {
  const { tracker, tools } = await setup();
  for (const method of ["createAgentIssue", "updateAgentIssue", "assignAgentIssue"])
    Reflect.deleteProperty(tracker, method);
  const set = (await tools())!;
  expect((await set.call("create_issue", { title: "Next", description: "" })).isError).toBe(true);
  for (const name of names)
    expect((await set.call(name, { query: "ENG", id: "ENG-1" })).isError).toBeUndefined();
  expect(tracker.agentIssueCalls.map((call) => call.operation)).toEqual([
    "searchAgentIssues",
    "readAgentIssue",
    "listAgentTeams",
    "listAgentProjects",
    "listAgentLabels",
    "listAgentStates",
  ]);
  expect(LINEAR_TOOLS_NOTE).toContain("Left for later");
  expect(LINEAR_TOOLS_NOTE).toContain("remaining");
  for (const name of removed) expect(LINEAR_TOOLS_NOTE).not.toContain(name);
});

test.each(["claude", "codex", "opencode"] as const)(
  "a running %s turn can continue reading after a retired tool call",
  async (agent) => {
    const { tracker, tools } = await setup();
    const set = (await tools())!;
    const joined = joinHostTools(set, {
      definitions: [{ name: "notebook", description: "Write a note.", inputSchema: {} }],
      async call() {
        throw new Error("Unexpected call");
      },
    })!;
    const current = runnerTools(agent, joined);
    expect(current.definitions.map((d) => d.name)).toEqual([...names, "notebook"]);
    const legacy = runnerTools(agent, joined, removed);
    for (const name of removed) {
      const result = await legacy.call(name, {
        id: "PAS-1",
        title: "Do not file",
        description: "Old",
        start: true,
      });
      expect(result.isError).toBe(true);
      expect(result.text).toContain(name + " is no longer available");
      expect(result.text).toContain("Left for later");
    }
    expect(tracker.agentIssueCalls).toEqual([]);
    expect(JSON.parse((await legacy.call("get_issue", { id: "ENG-1" })).text).identifier).toBe(
      "ENG-1",
    );
  },
);

test("a change in team membership takes effect during a turn", async () => {
  const { db, tracker, tools } = await setup();
  const set = (await tools())!;
  await db.run((q) =>
    syncWorkspaceMemberSteps(q, {
      workspaceId: "ws",
      userId: "ann",
      role: "member",
      active: true,
      teamIds: ["ops"],
      now: 2,
    }),
  );
  expect((await set.call("get_issue", { id: "ENG-1" })).text).toContain("No issue");
  expect(JSON.parse((await set.call("get_issue", { id: "OPS-1" })).text).identifier).toBe("OPS-1");
  await db.run((q) =>
    syncWorkspaceMemberSteps(q, {
      workspaceId: "ws",
      userId: "ann",
      role: "member",
      active: false,
      teamIds: [],
      now: 3,
    }),
  );
  expect((await set.call("list_teams", {})).isError).toBe(true);
  expect(tracker.agentIssueCalls).toHaveLength(2);
});
