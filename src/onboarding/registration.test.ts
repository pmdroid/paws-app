import { expect, test } from "bun:test";
import { appRegistration, trackerRegistration } from "./registration";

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

test("the tracker registers only resolved URLs and shows the two authorization grants separately", () => {
  const callback = origin + "/api/settings/issue-sources/linear/callback";
  const web = hook + "/webhooks/issues/linear";
  const registered = trackerRegistration(callback, web)!;
  const params = new URL(registered.url).searchParams;
  expect(params.get("oauth.redirect_uris")).toBe(callback);
  expect(params.get("webhook.url")).toBe(web);
  expect(params.getAll("webhook.resourceTypes")).toHaveLength(4);
  expect(params.has("scope")).toBe(false);
  expect(registered.grants).toContain("actor=user · read");
  expect(registered.grants).toContain("actor=app · read, write, app:assignable, app:mentionable");
  expect(trackerRegistration(callback, null)?.url).not.toContain("webhook");
  expect(trackerRegistration(callback + "?state=private", web)).toBeNull();
});
