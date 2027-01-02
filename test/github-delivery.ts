import { createHmac } from "node:crypto";
import { acceptCodeHostDelivery } from "../src/loop";
import type { CodeHostDelivery } from "../src/plugins";
import { gitHubHost } from "./github-host";

export type GitHubFixture = { deliveryId: string; event: string; payload: string };

export const gitHubHeaders = (secret: string, { deliveryId, event, payload }: GitHubFixture) => ({
  "x-github-event": event,
  "x-github-delivery": deliveryId,
  "x-hub-signature-256": "sha256=" + createHmac("sha256", secret).update(payload).digest("hex"),
});

export async function verifiedFixture(fixture: GitHubFixture): Promise<CodeHostDelivery> {
  const { event, payload } = fixture;
  const secret = "synthetic-delivery";
  const { plugin, context } = gitHubHost(secret);
  const result = await plugin.webhook!(context, {
    headers: gitHubHeaders(secret, fixture),
    body: Buffer.from(payload),
    receivedAtMs: 1,
  });
  if (!result.verified || !result.deliveryId || result.ignored)
    throw new Error("Unaccepted GitHub fixture: " + event);
  return { ...result.delivery, deliveryId: result.deliveryId, connection: result.connection };
}

type Accept = Parameters<typeof acceptCodeHostDelivery>;

export async function deliverGitHub(
  store: Accept[0],
  fixture: GitHubFixture,
  now: number,
  filter?: Accept[3],
  followUp?: Accept[4],
) {
  return acceptCodeHostDelivery(store, await verifiedFixture(fixture), now, filter, followUp);
}
