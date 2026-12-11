import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { experimentalSettings, useSettingsStore } from "../src/config";
import {
  handleExperimentalSettingsRequest,
  handlePlanningSettingsRequest,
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
    planningSessions: false,
  });
  expect(audits).toEqual([]);

  expect(await (await call(put(path, { prLabelTool: true }), "admin")).json()).toEqual({
    prLabelTool: true,
    linkedPullRequests: false,
    moveStoredSessions: false,
    mcpServers: false,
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
    planningSessions: enabled,
  });
  expect(enabled).toBe(true);
});
