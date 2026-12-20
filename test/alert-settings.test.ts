import { afterEach, beforeEach, expect, test } from "bun:test";
import { ALERT_KINDS } from "../src/alerts";
import { updateSetting } from "../src/db";
import { ALERT_SETTINGS_PATH, handleAlertSettingsRequest } from "../src/settings";
import { tempStore } from "./pglite";

let store: Awaited<ReturnType<typeof tempStore>>;
let audits: string[];
const url = `http://127.0.0.1:8787${ALERT_SETTINGS_PATH}`;
const defaults = { muted: [] };
const changed = { muted: ["runner_http_4xx"] };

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
    JSON.stringify({
      slack: { enabled: true, channelId: "C123" },
      muted: ["retired_alert", ...changed.muted],
    }),
  );
  expect(await (await request()).json()).toEqual({ ...changed, kinds: ALERT_KINDS });
});

test("members cannot read or save alert settings and saves require CSRF", async () => {
  expect((await request(undefined, "member")).status).toBe(403);
  expect((await request(changed, "member")).status).toBe(403);
  expect((await request(changed, "admin", "")).status).toBe(403);
  expect(audits).toEqual([]);
});

test("alert settings reject unknown muted kinds", async () => {
  expect((await request({ ...changed, muted: ["unknown"] })).status).toBe(400);
  expect(await (await request()).json()).toEqual({ ...defaults, kinds: ALERT_KINDS });
  expect(audits).toEqual([]);
});

test("retired Slack notification routes are not handled", async () => {
  for (const [path, method] of [
    ["slack-channels", "GET"],
    ["test", "POST"],
  ] as const) {
    expect(
      await handleAlertSettingsRequest(new Request(`${url}/${path}`, { method }), {
        store: store.db,
        role: "admin",
        csrfToken: "csrf",
        audit: async () => {},
      }),
    ).toBeNull();
  }
});
