import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import {
  experimentalSettings,
  parseExperimentalSettings,
  storedExperimental,
  useSettingsStore,
  writeExperimentalSettings,
} from "../src/config";
import {
  handleExperimentalSettingsRequest,
  handlePlanningSettingsRequest,
  type ExperimentalSettingsOptions,
} from "../src/settings";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { savedSettingsText, seedSettings, sectionSettings } from "./saved-settings";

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
      "experimental takes prLabelTool, linkedPullRequests, moveStoredSessions, pullRequestArtifacts, itemSpendBudget, agentTurnLimit or pluginSystem, true or false",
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

test("retired MCP and Connections settings are retained but unavailable through the API", async () => {
  const home = tempHome();
  const { db, close } = await tempStore();
  await seedSettings(
    db,
    "[experimental]\nmcp_servers = true\nconnections = true\nconnections_revision = 5\nslack_agent = true\nslack_agent_revision = 4\n",
  );
  const settings = await useSettingsStore(home, sectionSettings(db));
  cleanups.push(close, () => {
    settings.release();
    rmSync(home, { recursive: true, force: true });
  });
  expect(experimentalSettings(home)).not.toHaveProperty("mcpServers");
  expect(() => parseExperimentalSettings({ mcpServers: true })).toThrow();
  expect(experimentalSettings(home)).not.toHaveProperty("connections");
  expect(() => parseExperimentalSettings({ connections: true })).toThrow();
  await writeExperimentalSettings(home, { prLabelTool: true });
  expect(experimentalSettings(home).prLabelTool).toBe(true);
  const saved = await savedSettingsText(db);
  for (const line of [
    "mcp_servers = true",
    "connections = true",
    "connections_revision = 5",
    "slack_agent = true",
    "slack_agent_revision = 4",
  ])
    expect(saved).toContain(line);
});

test("the plugin switch stays on if the host cannot prove resources are drained", async () => {
  const home = tempHome();
  const { db, close } = await tempStore();
  const settings = await useSettingsStore(home, sectionSettings(db));
  cleanups.push(close, () => {
    settings.release();
    rmSync(home, { recursive: true, force: true });
  });
  await writeExperimentalSettings(home, { pluginSystem: true });
  let blocker: string | null = "Pause provider admission and wait for its VMs to be deleted.";
  let fail = false;
  const options: ExperimentalSettingsOptions = {
    home,
    role: "admin",
    csrfToken: "csrf",
    audit: async () => {},
    pluginDisableBlocker: async () => {
      if (fail) throw new Error("unavailable");
      return blocker;
    },
  };
  const disable = () =>
    handleExperimentalSettingsRequest(
      new Request("http://127.0.0.1:8787/api/settings/experimental", {
        method: "PUT",
        headers: { "content-type": "application/json", "x-paws-csrf": "csrf" },
        body: JSON.stringify({ pluginSystem: false }),
      }),
      options,
    );
  expect((await disable())?.status).toBe(409);
  expect(experimentalSettings(home).pluginSystem).toBe(true);
  fail = true;
  expect((await disable())?.status).toBe(503);
  expect(experimentalSettings(home).pluginSystem).toBe(true);
  fail = false;
  blocker = null;
  expect((await disable())?.status).toBe(200);
  expect(experimentalSettings(home).pluginSystem).toBe(false);
});
