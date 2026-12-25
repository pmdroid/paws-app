import type { FakeIssueSource, IssueProviderContractFixture } from "../../../src/plugins";

const NOW = Date.now();

export default function contract(source: FakeIssueSource): IssueProviderContractFixture {
  const secrets = new Map([["webhook", "sample-secret"]]);
  const values = new Map<string, unknown>([["account", { id: "acme", name: "Acme" }]]);
  const instance = "sample";
  const remote = source.remote(instance);
  remote.secret = "sample-secret";
  remote.addIssue({ externalId: "issue-1", key: "SAMPLE-1", title: "Add widgets" });
  remote.users.set("user-1", { id: "user-1", name: "Sam", email: null });
  const event = remote.record({
    externalId: "issue-1",
    event: "start_requested",
    actorId: "user-1",
  });
  const signed = () => remote.deliver([event], { deliveryId: "delivery-1", at: NOW }).raw;
  return {
    provider: source.provider({
      install: { id: "install-1", workspaceId: "workspace-1", instance, webhookUrl: null },
      config: { site: "acme" },
      state: {
        get: async (key: string) => values.get(key) ?? null,
        secret: async (key: string) => secrets.get(key) ?? null,
      },
      identities: {},
      now: () => NOW,
    } as unknown as Parameters<FakeIssueSource["provider"]>[0]),
    instance,
    issue: { externalId: "issue-1", key: "SAMPLE-1" },
    missingExternalId: "issue-missing",
    actor: { id: "user-1" },
    signedWebhook: signed,
    tamperedWebhook: () => ({ ...signed(), body: new TextEncoder().encode("{}") }),
  };
}
