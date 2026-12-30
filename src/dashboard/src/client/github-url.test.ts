import { appRegistration } from "./github-url";
import { expect, test } from "bun:test";

const origin = "https://paws.example.com";
const hook = "https://hooks.example.com";
const app = {
  permissions: { contents: "write", workflows: "write" },
  webhookUrl: hook + "/webhooks/github",
  events: ["push", "check_run"],
};

test("app registration scopes callbacks to the selected owner and keeps workflow writes off", () => {
  const link = appRegistration(origin, app, false, "my-team")!;
  const url = new URL(link.url);
  expect(url.pathname).toBe("/organizations/my-team/settings/apps/new");
  expect(url.searchParams.getAll("callback_urls[]")).toEqual(
    ["/auth/github/callback", "/auth/github-app/callback", "/auth/github-attribution/callback"].map(
      (path) => origin + path,
    ),
  );
  expect(url.searchParams.get("webhook_url")).toBe(app.webhookUrl);
  expect(url.searchParams.getAll("events[]")).toEqual(app.events);
  expect(url.searchParams.has("workflows")).toBe(false);
  expect(appRegistration(origin, app, true, "../invalid")).toBeNull();
  const local = appRegistration(origin, { ...app, webhookUrl: null }, true)!;
  expect(local.callbacks).toHaveLength(2);
  expect(local.url).not.toContain("webhook_url");
});
