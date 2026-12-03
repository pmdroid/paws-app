import { afterEach, beforeEach, expect, test } from "bun:test";
import { updateSetting } from "../src/db";
import { AGENT_PACKAGES } from "../src/agent-catalog";
import {
  AGENT_UPDATE_SETTINGS_PATH,
  handleAgentUpdateSettingsRequest,
  readAgentUpdateSettings,
} from "../src/settings";
import { tempStore } from "./pglite";

let store: Awaited<ReturnType<typeof tempStore>>;
let audits: string[];
const url = `http://127.0.0.1:8787${AGENT_UPDATE_SETTINGS_PATH}`;
const agentNames = Object.keys(AGENT_PACKAGES);
const defaults = {
  newRunners: true,
  daily: true,
  hourUtc: 10,
  agents: Object.fromEntries(agentNames.map((name) => [name, true])),
};
const changed = {
  ...defaults,
  daily: false,
  hourUtc: 23,
  agents: { ...defaults.agents, codex: false },
};

beforeEach(async () => {
  store = await tempStore();
  audits = [];
});

afterEach(async () => {
  await store.close();
});

function request(body?: unknown, role = "admin", csrf = "csrf") {
  return handleAgentUpdateSettingsRequest(
    body === undefined
      ? new Request(url)
      : new Request(url, {
          method: "PUT",
          headers: { "content-type": "application/json", "x-paws-csrf": csrf },
          body: JSON.stringify(body),
        }),
    {
      store: store.db,
      role,
      csrfToken: "csrf",
      audit: async (action) => {
        audits.push(action);
      },
    },
  );
}

test("GET and the settings reader return defaults before anything is saved", async () => {
  expect(await (await request())!.json()).toEqual({ ...defaults, agentNames, lastDaily: null });
  expect(await readAgentUpdateSettings(store.db)).toEqual(defaults);
});

test("an admin can save settings and read them back", async () => {
  await updateSetting(store.db, "agent-updates.last-daily", () => "2026-12-01");
  expect(
    (await request({ ...changed, agents: { codex: false }, lastDaily: "2026-12-02" }))!.status,
  ).toBe(200);
  expect(await (await request())!.json()).toEqual({
    ...changed,
    agentNames,
    lastDaily: "2026-12-01",
  });
  expect(audits).toEqual(["settings.agent_updates.saved"]);
});

test("members cannot read or write and writes require CSRF", async () => {
  expect((await request(undefined, "member"))!.status).toBe(403);
  expect((await request(changed, "member"))!.status).toBe(403);
  expect((await request(changed, "admin", ""))!.status).toBe(403);
});

test("invalid hours and unknown agent names are rejected", async () => {
  for (const body of [
    { ...changed, hourUtc: 24 },
    { ...changed, hourUtc: 10.5 },
    { ...changed, agents: { ...changed.agents, unknown: true } },
  ]) {
    expect((await request(body))!.status).toBe(400);
  }
  expect(await readAgentUpdateSettings(store.db)).toEqual(defaults);
  expect(audits).toEqual([]);
});
