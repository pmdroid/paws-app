import { afterEach, beforeEach, expect, test } from "bun:test";
import { ALERT_KINDS } from "../src/alerts";
import { updateSetting } from "../src/db";
import { ALERT_SETTINGS_PATH, handleAlertSettingsRequest } from "../src/settings";
import { SlackApiError, type SlackCall } from "../src/slack";
import { tempStore } from "./pglite";

let store: Awaited<ReturnType<typeof tempStore>>;
let audits: string[];
const url = `http://127.0.0.1:8787${ALERT_SETTINGS_PATH}`;
const defaults = {
  slack: {
    enabled: false,
    channelId: null,
    channelName: null,
    minSeverity: "critical",
    sendCleared: true,
  },
  muted: [],
};
const changed = {
  slack: {
    enabled: true,
    channelId: "C123",
    channelName: "ops",
    minSeverity: "warning",
    sendCleared: false,
  },
  muted: ["runner_http_4xx"],
};

beforeEach(async () => {
  store = await tempStore();
  audits = [];
});

afterEach(async () => {
  await store.close();
});

async function request(body?: unknown, role = "admin", csrf = "csrf") {
  const response = await handleAlertSettingsRequest(
    new Request(
      url,
      body === undefined
        ? undefined
        : {
            method: "PUT",
            headers: { "content-type": "application/json", "x-paws-csrf": csrf },
            body: JSON.stringify(body),
          },
    ),
    {
      store: store.db,
      role,
      csrfToken: "csrf",
      audit: async (action) => {
        audits.push(action);
      },
    },
  );
  if (!response) throw new Error("Alert settings route did not match");
  return response;
}

test("GET returns alert defaults and supported kinds", async () => {
  const response = await request();
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ...defaults, kinds: ALERT_KINDS });
});

test("an admin can save alert settings and read them back", async () => {
  const response = await request(changed);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ...changed, kinds: ALERT_KINDS });
  expect(await (await request()).json()).toEqual({ ...changed, kinds: ALERT_KINDS });
  expect(audits).toEqual(["settings.alerts.saved"]);
});

test("saved settings drop retired muted kinds and keep active ones", async () => {
  await updateSetting(store.db, "settings.alerts", () =>
    JSON.stringify({ ...changed, muted: ["retired_alert", ...changed.muted] }),
  );
  expect(await (await request()).json()).toEqual({ ...changed, kinds: ALERT_KINDS });
});

test("members cannot read or save alert settings and saves require CSRF", async () => {
  expect((await request(undefined, "member")).status).toBe(403);
  expect((await request(changed, "member")).status).toBe(403);
  expect((await request(changed, "admin", "")).status).toBe(403);
  expect(audits).toEqual([]);
});

test("alert settings reject unknown muted kinds and enabled Slack without a channel", async () => {
  expect((await request({ ...changed, muted: ["unknown"] })).status).toBe(400);
  expect((await request({ ...changed, slack: { ...changed.slack, channelId: null } })).status).toBe(
    400,
  );
  expect(await (await request()).json()).toEqual({ ...defaults, kinds: ALERT_KINDS });
  expect(audits).toEqual([]);
});

test("Slack channels paginate and the test post returns Slack's error code", async () => {
  await request(changed);
  const channel = { id: "C123", name: "ops", is_member: true };
  const cursors: unknown[] = [];
  const call: SlackCall = async (method, body) => {
    if (method === "conversations.list") {
      expect(body).toMatchObject({
        types: "public_channel,private_channel",
        exclude_archived: true,
      });
      cursors.push(body.cursor);
      return {
        channels: [body.cursor ? { id: "C456", name: "private" } : channel],
        response_metadata: { next_cursor: body.cursor ? "" : "next" },
      };
    }
    expect(method).toBe("chat.postMessage");
    expect(body).toMatchObject({
      channel: channel.id,
      text: "*Test* · Paws alerts reach this channel",
    });
    expect(body.thread_ts).toBeUndefined();
    throw new SlackApiError(method, "not_in_channel");
  };
  const channelsPath = `${ALERT_SETTINGS_PATH}/slack-channels`;
  const testPath = `${ALERT_SETTINGS_PATH}/test`;
  const route = (path: string, method: string, role = "admin", csrf = "csrf") =>
    handleAlertSettingsRequest(
      new Request(`http://127.0.0.1:8787${path}`, { method, headers: { "x-paws-csrf": csrf } }),
      {
        store: store.db,
        role,
        csrfToken: "csrf",
        slackCall: async () => call,
        audit: async () => {},
      },
    );

  expect((await route(channelsPath, "GET", "member"))?.status).toBe(403);
  expect((await route(testPath, "POST", "admin", ""))?.status).toBe(403);
  expect(await (await route(channelsPath, "GET"))?.json()).toEqual({
    channels: [
      { id: channel.id, name: channel.name, isMember: true },
      { id: "C456", name: "private", isMember: false },
    ],
  });
  expect(cursors).toEqual([undefined, "next"]);
  expect(await (await route(testPath, "POST"))?.json()).toEqual({
    ok: false,
    error: "not_in_channel",
  });
});
