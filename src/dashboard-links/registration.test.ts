import { expect, test } from "bun:test";
import { trackerRegistration, trackerSetupRegistration } from "./registration";

const origin = "https://paws.example.com";
const hook = "https://hooks.example.com";
test("the tracker registers only resolved URLs and shows the two authorization grants separately", () => {
  const callback = origin + "/api/settings/issue-sources/linear/callback";
  const web = hook + "/webhooks/issues/linear";
  const registered = trackerRegistration(
    "https://linear.app/settings/api/applications/new",
    callback,
    web,
  )!;
  const params = new URL(registered.url).searchParams;
  expect(params.get("oauth.redirect_uris")).toBe(callback);
  expect(params.get("webhook.url")).toBe(web);
  expect(params.getAll("webhook.resourceTypes")).toHaveLength(4);
  expect(params.has("scope")).toBe(false);
  expect(registered.grants).toContain("actor=user · read");
  expect(registered.grants).toContain("actor=app · read, write, app:assignable, app:mentionable");
  expect(
    trackerRegistration("https://linear.app/settings/api/applications/new", callback, null)?.url,
  ).not.toContain("webhook");
  expect(
    trackerRegistration(
      "https://linear.app/settings/api/applications/new",
      callback + "?state=private",
      web,
    ),
  ).toBeNull();
});

test("new app follows a dedicated receiver without overriding an existing polling choice", () => {
  const register = (saved: Record<string, unknown>, address: string | null = hook) =>
    trackerSetupRegistration(
      "https://tracker.example/register",
      origin + "/callback",
      address,
      saved,
    );
  expect(register({})?.includesWebhook).toBe(true);
  expect(register({}, null)?.includesWebhook).toBe(false);
  expect(register({}, origin + "/webhook")?.includesWebhook).toBe(false);
  expect(register({ webhooks: false })?.includesWebhook).toBe(false);
  expect(register({ clientId: "existing" })?.includesWebhook).toBe(false);
  expect(register({ clientId: "existing", webhooks: true })?.includesWebhook).toBe(true);
});
