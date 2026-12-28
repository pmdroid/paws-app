import { createLinearSource } from "../packages/plugin-linear/src/linear";
import type { IssueSourceContext, JsonValue } from "../src/plugins";
const NOW = Date.parse("2026-12-21T12:00:00.000Z");
const WEBHOOK_SECRET = "linear-webhook-secret";
const CONFIG = {
  clientId: "client-1",
  clientSecret: "client-secret",
  webhookSecret: WEBHOOK_SECRET,
};

type Stored = {
  values: Map<string, JsonValue>;
  secrets: Map<string, string>;
  ids: Map<string, string>;
  spent: Map<string, { at: number; count: number }>;
  links: Map<string, string>;
};

export function contextOf(
  config: JsonValue = CONFIG,
  workspaceId = "workspace",
  stored: Stored = {
    values: new Map(),
    secrets: new Map(),
    ids: new Map(),
    spent: new Map(),
    links: new Map(),
  },
  now: () => number = () => NOW,
): IssueSourceContext & { stored: Stored } {
  return {
    stored,
    install: { id: "install-1", workspaceId, instance: "linear", webhookUrl: null },
    config,
    now,
    state: {
      cursor: async (name) => (stored.values.get(`cursor:${name}`) as string | undefined) ?? null,
      setCursor: async (name, value) => {
        if (value === null) stored.values.delete(`cursor:${name}`);
        else stored.values.set(`cursor:${name}`, value);
      },
      get: async (key) => stored.values.get(key) ?? null,
      set: async (key, value) => void stored.values.set(key, value),
      delete: async (key) => void stored.values.delete(key),
      secret: async (name) => stored.secrets.get(name) ?? null,
      setSecret: async (name, value) => {
        if (value === null) stored.secrets.delete(name);
        else stored.secrets.set(name, value);
      },
      mapId: async (kind, externalId, localId) =>
        void stored.ids.set(`${kind}:${externalId}`, localId),
      localId: async (kind, externalId) => stored.ids.get(`${kind}:${externalId}`) ?? null,
      externalId: async (kind, localId) => {
        for (const [key, value] of stored.ids)
          if (value === localId && key.startsWith(`${kind}:`)) return key.slice(kind.length + 1);
        return null;
      },
      spend: async (name, budget) => {
        const held = stored.spent.get(name);
        const at = now();
        if (held === undefined || at - held.at >= budget.windowMs) {
          stored.spent.set(name, { at, count: budget.cost ?? 1 });
          return { ok: true, remaining: budget.limit - (budget.cost ?? 1) };
        }
        if (held.count + (budget.cost ?? 1) > budget.limit)
          return { ok: false, retryAtMs: held.at + budget.windowMs };
        held.count += budget.cost ?? 1;
        return { ok: true, remaining: budget.limit - held.count };
      },
    },
    identities: {
      member: async (account) => {
        const userId = stored.links.get(account);
        return userId === undefined ? null : { userId };
      },
      link: async (account, userId) => void stored.links.set(account, userId),
      unlink: async (account) => void stored.links.delete(account),
    },
  };
}

export function receiver(webhookSecret: string | null, now: number) {
  const source = createLinearSource({});
  const context = contextOf({ ...CONFIG, webhookSecret }, "workspace", undefined, () => now);
  context.stored.values.set("installation", {
    organizationId: "org-1",
    organizationName: "Example",
    appUserId: "app",
  });
  source.provider(context);
  return source.receive!.bind(source);
}
