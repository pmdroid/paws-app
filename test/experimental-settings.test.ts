import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import {
  connectionSwitches,
  experimentalSettings,
  parseExperimentalSettings,
  readSlackAgentGate,
  slackAgentRevisionCurrent,
  storedExperimental,
  useSettingsStore,
} from "../src/config";
import {
  handleExperimentalSettingsRequest,
  handlePlanningSettingsRequest,
  slackAgentRouteClosed,
  type ExperimentalSettingsOptions,
} from "../src/settings";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { sectionSettings } from "./saved-settings";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

test("members read experimental switches, only admins change them, and planning is read-only", async () => {
  const home = tempHome();
  const { db, close } = await tempStore();
  const settings = await useSettingsStore(home, sectionSettings(db));
  cleanups.push(close, () => {
    settings.release();
    rmSync(home, { recursive: true, force: true });
  });
  const origin = "http://127.0.0.1:8787";
  const audits: string[] = [];
  const options = (role: string): ExperimentalSettingsOptions => ({
    home,
    csrfToken: "csrf",
    role,
    audit: async (action, subject) => {
      audits.push(`${action}: ${subject}`);
    },
  });
  const put = (path: string, body: unknown) =>
    new Request(`${origin}${path}`, {
      method: "PUT",
      headers: { "content-type": "application/json", "x-paws-csrf": "csrf" },
      body: JSON.stringify(body),
    });
  const call = async (request: Request, role: string) =>
    (await handleExperimentalSettingsRequest(request, options(role)))!;
  const read = async () =>
    (await call(new Request(`${origin}/api/settings/experimental`), "member")).json();
  const path = "/api/settings/experimental";

  expect(experimentalSettings(home)).toMatchObject({
    prLabelTool: false,
    linkedPullRequests: false,
  });
  expect(await read()).toEqual({
    prLabelTool: false,
    linkedPullRequests: false,
    moveStoredSessions: false,
    mcpServers: false,
    slackAgent: false,
    pullRequestArtifacts: false,
    itemSpendBudget: false,
    agentTurnLimit: false,
    pluginSystem: false,
    planningSessions: false,
  });
  expect((await call(put(path, { prLabelTool: true }), "member")).status).toBe(403);
  expect((await call(put(path, { prLabelTool: "yes" }), "admin")).status).toBe(400);
  expect((await call(put(path, { planningSessions: true }), "admin")).status).toBe(400);
  expect((await call(put(path, {}), "admin")).status).toBe(400);
  expect(await read()).toEqual({
    prLabelTool: false,
    linkedPullRequests: false,
    moveStoredSessions: false,
    mcpServers: false,
    slackAgent: false,
    pullRequestArtifacts: false,
    itemSpendBudget: false,
    agentTurnLimit: false,
    pluginSystem: false,
    planningSessions: false,
  });
  expect(audits).toEqual([]);

  expect(await (await call(put(path, { prLabelTool: true }), "admin")).json()).toEqual({
    prLabelTool: true,
    linkedPullRequests: false,
    moveStoredSessions: false,
    mcpServers: false,
    slackAgent: false,
    pullRequestArtifacts: false,
    itemSpendBudget: false,
    agentTurnLimit: false,
    pluginSystem: false,
    planningSessions: false,
  });
  expect(audits).toEqual([
    "settings.experimental: Set the pull request label tool (experimental) from off to on",
  ]);
  expect(experimentalSettings(home)).toMatchObject({
    prLabelTool: true,
    linkedPullRequests: false,
  });

  const raced = await Promise.all([
    call(put(path, { prLabelTool: false }), "admin"),
    call(put(path, { linkedPullRequests: true }), "admin"),
  ]);
  expect(raced.map((response) => response.status)).toEqual([200, 200]);
  expect(experimentalSettings(home)).toMatchObject({
    prLabelTool: false,
    linkedPullRequests: true,
  });
  expect(audits.slice(1).toSorted()).toEqual([
    "settings.experimental: Set linked pull requests (experimental) from off to on",
    "settings.experimental: Set the pull request label tool (experimental) from on to off",
  ]);
  await call(put(path, { prLabelTool: true, linkedPullRequests: false }), "admin");
  await call(put(path, { moveStoredSessions: true }), "admin");
  expect(audits.at(-1)).toBe(
    "settings.experimental: Set moving stored sessions to a free runner (experimental) from off to on",
  );

  await handlePlanningSettingsRequest(put("/api/settings/planning", { enabled: true }), {
    ...options("admin"),
    audit: async () => {},
  });
  const planning = await handlePlanningSettingsRequest(
    new Request(`${origin}/api/settings/planning`),
    options("member"),
  );
  const { enabled } = (await planning!.json()) as { enabled: boolean };
  expect(await read()).toEqual({
    prLabelTool: true,
    linkedPullRequests: false,
    moveStoredSessions: true,
    mcpServers: false,
    slackAgent: false,
    pullRequestArtifacts: false,
    itemSpendBudget: false,
    agentTurnLimit: false,
    pluginSystem: false,
    planningSessions: enabled,
  });
  expect(enabled).toBe(true);
  expect((await call(put(path, { pluginSystem: true }), "member")).status).toBe(403);
  expect((await call(put(path, { pluginSystem: "true" }), "admin")).status).toBe(400);
  expect(await (await call(put(path, { pluginSystem: true }), "admin")).json()).toMatchObject({
    pluginSystem: true,
  });
  expect(audits.at(-1)).toBe(
    "settings.experimental: Set the plugin system (experimental) from off to on",
  );
  expect(experimentalSettings(home).pluginSystem).toBe(true);
});

test("the Slack agent switch is off by default, gates its routes and work, and survives a restart", async () => {
  const home = tempHome();
  const other = tempHome();
  const { db, close } = await tempStore();
  let settings = await useSettingsStore(home, sectionSettings(db));
  const otherProcess = await useSettingsStore(other, sectionSettings(db));
  cleanups.push(close, () => {
    settings.release();
    otherProcess.release();
    rmSync(home, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
  });
  const origin = "http://127.0.0.1:8787";
  const path = "/api/settings/experimental";
  const audits: string[] = [];
  const call = async (body: unknown, role: string, headers: Record<string, string> = {}) =>
    (await handleExperimentalSettingsRequest(
      new Request(`${origin}${path}`, {
        method: "PUT",
        headers: { "content-type": "application/json", "x-paws-csrf": "csrf", ...headers },
        body: JSON.stringify(body),
      }),
      {
        home,
        csrfToken: "csrf",
        role,
        audit: async (action, subject) => {
          audits.push(`${action}: ${subject}`);
        },
      },
    ))!;

  expect(experimentalSettings(home).slackAgent).toBe(false);
  expect(await readSlackAgentGate(home)).toEqual({ enabled: false, revision: 0 });
  expect((await slackAgentRouteClosed(home))?.status).toBe(404);

  expect((await call({ slackAgent: true }, "member")).status).toBe(403);
  expect((await call({ slackAgent: true }, "admin", { "x-paws-csrf": "wrong" })).status).toBe(403);
  expect(
    (await call({ slackAgent: true }, "admin", { origin: "https://evil.example" })).status,
  ).toBe(403);
  expect(experimentalSettings(home).slackAgent).toBe(false);
  expect(audits).toEqual([]);

  const on = await call({ slackAgent: true }, "admin");
  expect(((await on.json()) as { slackAgent: boolean }).slackAgent).toBe(true);
  expect(audits).toEqual([
    "settings.experimental: Set the Slack agent and connections (experimental) from off to on",
  ]);
  expect(experimentalSettings(home)).toMatchObject({ slackAgent: true, mcpServers: false });
  expect(await slackAgentRouteClosed(home)).toBeNull();
  const started = await readSlackAgentGate(home);
  expect(started).toEqual({ enabled: true, revision: 1 });
  expect(await slackAgentRevisionCurrent(home, started.revision)).toBe(true);

  await call({ mcpServers: true }, "admin");
  expect(await slackAgentRevisionCurrent(home, started.revision)).toBe(true);

  expect(experimentalSettings(other).slackAgent).toBe(false);
  expect(await readSlackAgentGate(other)).toEqual(started);

  await call({ slackAgent: false }, "admin");
  expect(experimentalSettings(other).slackAgent).toBe(false);
  expect(await slackAgentRevisionCurrent(other, started.revision)).toBe(false);
  expect((await slackAgentRouteClosed(other))?.status).toBe(404);
  await call({ slackAgent: true }, "admin");
  expect(await slackAgentRevisionCurrent(home, started.revision)).toBe(false);
  expect(await readSlackAgentGate(home)).toEqual({ enabled: true, revision: 3 });
  expect(experimentalSettings(home).mcpServers).toBe(true);
  expect(audits.at(-1)).toBe(
    "settings.experimental: Set the Slack agent and connections (experimental) from off to on",
  );

  settings.release();
  settings = await useSettingsStore(home, sectionSettings(db));
  expect(experimentalSettings(home)).toMatchObject({ slackAgent: true, mcpServers: true });
  expect(await readSlackAgentGate(home)).toEqual({ enabled: true, revision: 3 });
});

test("MCP tools follow their own switch, native connections need the Slack agent, custom MCP needs both", () => {
  const combinations = [false, true].flatMap((slackAgent) =>
    [false, true].map((mcpServers) => ({
      slackAgent,
      mcpServers,
      ...connectionSwitches({ slackAgent, mcpServers }),
    })),
  );
  expect(combinations).toEqual([
    {
      slackAgent: false,
      mcpServers: false,
      mcpTools: false,
      nativeConnections: false,
      customMcpConnections: false,
    },
    {
      slackAgent: false,
      mcpServers: true,
      mcpTools: true,
      nativeConnections: false,
      customMcpConnections: false,
    },
    {
      slackAgent: true,
      mcpServers: false,
      mcpTools: false,
      nativeConnections: true,
      customMcpConnections: false,
    },
    {
      slackAgent: true,
      mcpServers: true,
      mcpTools: true,
      nativeConnections: true,
      customMcpConnections: true,
    },
  ]);
});

test("the pull request artifacts switch is off unless stored as true, and the route saves and audits it", async () => {
  expect(storedExperimental({}).pullRequestArtifacts).toBe(false);
  expect(storedExperimental({ experimental: {} }).pullRequestArtifacts).toBe(false);
  expect(
    storedExperimental({ experimental: { pull_request_artifacts: "true" } }).pullRequestArtifacts,
  ).toBe(false);
  expect(
    storedExperimental({ experimental: { pull_request_artifacts: 1 } }).pullRequestArtifacts,
  ).toBe(false);
  expect(
    storedExperimental({ experimental: { pull_request_artifacts: true } }).pullRequestArtifacts,
  ).toBe(true);
  expect(parseExperimentalSettings({ pullRequestArtifacts: true })).toEqual({
    pullRequestArtifacts: true,
  });
  expect(() => parseExperimentalSettings({ pullRequestArtifacts: "yes" })).toThrow(
    "pullRequestArtifacts",
  );

  const home = tempHome();
  const { db, close } = await tempStore();
  const settings = await useSettingsStore(home, sectionSettings(db));
  cleanups.push(close, () => {
    settings.release();
    rmSync(home, { recursive: true, force: true });
  });
  const audits: string[] = [];
  const put = async (body: unknown) =>
    (await handleExperimentalSettingsRequest(
      new Request("http://127.0.0.1:8787/api/settings/experimental", {
        method: "PUT",
        headers: { "content-type": "application/json", "x-paws-csrf": "csrf" },
        body: JSON.stringify(body),
      }),
      {
        home,
        csrfToken: "csrf",
        role: "admin",
        audit: async (action, subject) => {
          audits.push(`${action}: ${subject}`);
        },
      },
    ))!;

  expect((await put({ pullRequestArtifacts: 1 })).status).toBe(400);
  const on = await put({ pullRequestArtifacts: true });
  expect(on.status).toBe(200);
  expect(await on.json()).toMatchObject({ pullRequestArtifacts: true, prLabelTool: false });
  expect(experimentalSettings(home).pullRequestArtifacts).toBe(true);
  expect(audits).toEqual([
    "settings.experimental: Set pull request artifacts (experimental) from off to on",
  ]);
  await put({ pullRequestArtifacts: false });
  expect(experimentalSettings(home).pullRequestArtifacts).toBe(false);
  expect(audits.at(-1)).toBe(
    "settings.experimental: Set pull request artifacts (experimental) from on to off",
  );
});

test("the item spend budget and agent turn limit switches are off unless stored as true, and the route saves and audits each", async () => {
  for (const sections of [{}, { experimental: {} }])
    expect(storedExperimental(sections)).toMatchObject({
      itemSpendBudget: false,
      agentTurnLimit: false,
    });
  expect(
    storedExperimental({ experimental: { item_spend_budget: true, agent_turn_limit: "true" } }),
  ).toMatchObject({ itemSpendBudget: true, agentTurnLimit: false });
  for (const key of ["itemSpendBudget", "agentTurnLimit"])
    expect(() => parseExperimentalSettings({ [key]: "yes" })).toThrow(
      "experimental takes prLabelTool, linkedPullRequests, moveStoredSessions, mcpServers, slackAgent, pullRequestArtifacts, itemSpendBudget, agentTurnLimit or pluginSystem, true or false",
    );

  const home = tempHome();
  const { db, close } = await tempStore();
  const settings = await useSettingsStore(home, sectionSettings(db));
  cleanups.push(close, () => {
    settings.release();
    rmSync(home, { recursive: true, force: true });
  });
  const audits: string[] = [];
  const put = async (body: unknown) =>
    (await handleExperimentalSettingsRequest(
      new Request("http://127.0.0.1:8787/api/settings/experimental", {
        method: "PUT",
        headers: { "content-type": "application/json", "x-paws-csrf": "csrf" },
        body: JSON.stringify(body),
      }),
      {
        home,
        csrfToken: "csrf",
        role: "admin",
        audit: async (action, subject) => {
          audits.push(`${action}: ${subject}`);
        },
      },
    ))!;

  expect((await put({ itemSpendBudget: 1 })).status).toBe(400);
  expect((await put({ agentTurnLimit: null })).status).toBe(400);
  expect(await (await put({ itemSpendBudget: true })).json()).toMatchObject({
    itemSpendBudget: true,
    agentTurnLimit: false,
  });
  expect(await (await put({ agentTurnLimit: true })).json()).toMatchObject({
    itemSpendBudget: true,
    agentTurnLimit: true,
  });
  await put({ prLabelTool: true });
  expect(experimentalSettings(home)).toMatchObject({
    itemSpendBudget: true,
    agentTurnLimit: true,
    prLabelTool: true,
  });
  await put({ itemSpendBudget: false, agentTurnLimit: false });
  expect(experimentalSettings(home)).toMatchObject({
    itemSpendBudget: false,
    agentTurnLimit: false,
  });
  expect(audits).toEqual([
    "settings.experimental: Set the item spend budget (experimental) from off to on",
    "settings.experimental: Set the agent turn limit (experimental) from off to on",
    "settings.experimental: Set the pull request label tool (experimental) from off to on",
    "settings.experimental: Set the item spend budget (experimental) from on to off",
    "settings.experimental: Set the agent turn limit (experimental) from on to off",
  ]);
});
