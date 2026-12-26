import { expect, test } from "bun:test";
import { postGitHubWebhook } from "../../test/github-host";
import { throttleWebhookSecretRefresh } from "./webhook-secret-refresh";

test("bad GitHub signatures can refresh stored secrets only once per five seconds", async () => {
  let now = 0;
  let refreshes = 0;
  const refresh = throttleWebhookSecretRefresh(
    () => now,
    async () => {
      refreshes += 1;
    },
  );
  const send = async () => {
    const request = new Request("http://localhost/webhooks/github", {
      method: "POST",
      body: "{}",
      headers: { "x-hub-signature-256": `sha256=${"0".repeat(64)}` },
    });
    const response = await postGitHubWebhook(request, "known", undefined, refresh);
    expect(response.status).toBe(401);
  };
  for (let attempt = 0; attempt < 20; attempt += 1) {
    now = attempt * 250;
    await send();
  }
  expect(refreshes).toBe(1);
  now = 5_001;
  await send();
  expect(refreshes).toBe(2);
});

test("concurrent GitHub deliveries wait for the same refresh", async () => {
  const pending = Promise.withResolvers<void>();
  let refreshes = 0;
  const refresh = throttleWebhookSecretRefresh(
    () => 0,
    () => {
      refreshes += 1;
      return pending.promise;
    },
  );
  const first = refresh();
  const second = refresh();
  expect(refreshes).toBe(1);
  const error = new Error("secret refresh failed");
  pending.reject(error);
  expect(await Promise.allSettled([first, second])).toEqual([
    { status: "rejected", reason: error },
    { status: "rejected", reason: error },
  ]);
  await refresh();
  expect(refreshes).toBe(1);
});
