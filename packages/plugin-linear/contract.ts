import { createHmac } from "node:crypto";
import type { LinearEngine } from "./src/linear";
import type {
  IssueProviderContractFixture,
  IssueSource,
  IssueSourceContext,
  JsonValue,
} from "../../src/plugins";

const NOW = Date.now();
const SECRET = "contract-webhook-secret";
const CALLBACK = "https://paws.example.test/api/sources/linear/callback";

const page = (nodes: unknown[] = []) => ({
  nodes,
  pageInfo: { hasNextPage: false, endCursor: null },
});

const ISSUE = {
  id: "issue-1",
  identifier: "PAS-1",
  title: "Add widgets",
  description: "Widgets for everyone",
  updatedAt: new Date(NOW - 60_000).toISOString(),
  state: { type: "started" },
  delegate: null,
  labels: page([{ name: "bug" }]),
  children: page(),
  relations: page(),
  inverseRelations: page([
    {
      type: "blocks",
      issue: { id: "issue-0", state: { type: "started" }, labels: page() },
      relatedIssue: { id: "issue-1" },
    },
  ]),
  team: {
    id: "team-1",
    states: page([
      { id: "started", name: "In Progress", type: "started" },
      { id: "completed", name: "Done", type: "completed" },
    ]),
  },
};

const PAWS = { id: "app-user", app: true, organization: { id: "org-1", name: "Acme" } };
const USER = { id: "linear-user-1", name: "Sam", email: null, active: true, app: false };

/* Why: The answers Linear gives, by the name of the query. A query without one fails its check. */
function linearApi(): typeof fetch {
  const attachments = new Map<unknown, unknown>();
  const answers: Record<string, (variables: Record<string, unknown>) => unknown> = {
    PawsSourceInstallation: () => ({ viewer: PAWS }),
    PawsSourceViewer: () => ({ viewer: PAWS }),
    PawsSourceUser: ({ id }) => ({ user: id === USER.id ? USER : null }),
    IntakePoll: ({ since }) => ({
      viewer: PAWS,
      agentSessions: page(),
      issues: page(ISSUE.updatedAt > String(since) ? [ISSUE] : []),
      comments: page(),
      agentActivities: page(),
    }),
    IssueSnapshot: () => ({ issue: ISSUE }),
    IssueRelations: () => ({ issue: ISSUE }),
    IssueBlockers: () => ({ issues: page() }),
    IssueStates: () => ({ issue: ISSUE }),
    IssueUpdate: () => ({ issueUpdate: { success: true } }),
    ArtifactAttachment: ({ id }) => ({
      attachments: page(attachments.has(id) ? [attachments.get(id)] : []),
    }),
    ArtifactAttachmentCreate: ({ input }) => {
      const attachment = { ...(input as { id: string }), issue: ISSUE };
      attachments.set(attachment.id, attachment);
      return { attachmentCreate: { success: true, attachment } };
    },
  };
  const api = async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url) === "https://api.linear.app/oauth/token")
      return Response.json({ access_token: "contract-access", expires_in: 3600, scope: "read" });
    const { query, variables } = JSON.parse(String(init?.body)) as {
      query: string;
      variables: Record<string, unknown>;
    };
    const name = /^\s*(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? "";
    if (name === "IssueSnapshot" && variables["id"] !== ISSUE.id)
      return Response.json({ errors: [{ message: "Entity not found: Issue" }] }, { status: 400 });
    const data = answers[name]?.(variables);
    if (data === undefined) throw new Error(`The contract has no answer for Linear's ${name}`);
    return Response.json({ data });
  };
  return api as typeof fetch;
}

function context(): IssueSourceContext {
  const values = new Map<string, JsonValue>();
  const secrets = new Map<string, string>();
  const ids = new Map<string, string>();
  const put = <T>(map: Map<string, T>, key: string, value: T | null) => {
    if (value === null) map.delete(key);
    else map.set(key, value);
  };
  return {
    install: { id: "install-1", workspaceId: "workspace", instance: "linear", webhookUrl: null },
    config: { clientId: "client-1", clientSecret: "client-secret", webhookSecret: SECRET },
    now: () => NOW,
    state: {
      cursor: async (name) => (values.get(`cursor:${name}`) as string | undefined) ?? null,
      setCursor: async (name, value) => put(values, `cursor:${name}`, value),
      get: async (key) => values.get(key) ?? null,
      set: async (key, value) => put(values, key, value),
      delete: async (key) => put(values, key, null),
      secret: async (name) => secrets.get(name) ?? null,
      setSecret: async (name, value) => put(secrets, name, value),
      mapId: async (kind, externalId, localId) => put(ids, `${kind}:${externalId}`, localId),
      localId: async (kind, externalId) => ids.get(`${kind}:${externalId}`) ?? null,
      externalId: async () => null,
      spend: async (_name, budget) => ({ ok: true, remaining: budget.limit }),
    },
    identities: { member: async () => null, link: async () => {}, unlink: async () => {} },
  };
}

function delivery(at: number, secret = SECRET) {
  const body = JSON.stringify({
    type: "AgentSessionEvent",
    action: "created",
    organizationId: "org-1",
    createdAt: new Date(at).toISOString(),
    agentSession: {
      id: "session-1",
      issue: { id: ISSUE.id, identifier: ISSUE.identifier },
      creatorId: "linear-user-1",
      createdAt: new Date(at).toISOString(),
    },
    webhookTimestamp: at,
  });
  return {
    headers: {
      "content-type": "application/json",
      "linear-delivery": "delivery-1",
      "linear-signature": createHmac("sha256", secret).update(body).digest("hex"),
    },
    body: new TextEncoder().encode(body),
    receivedAtMs: NOW,
  };
}

export default async function contract(
  plugin: IssueSource & { engine: LinearEngine },
): Promise<IssueProviderContractFixture> {
  const source = plugin.engine.createLinearSource({
    fetch: linearApi(),
    wait: async () => {},
  });
  const connected = context();
  await source.start(connected, { callbackUrl: CALLBACK, state: "state-1" });
  await source.callback(connected, { query: { code: "code-1" }, callbackUrl: CALLBACK });
  return {
    provider: source.provider(connected),
    instance: "linear",
    issue: { externalId: ISSUE.id, key: ISSUE.identifier },
    missingExternalId: "issue-missing",
    actor: { id: "linear-user-1" },
    signedWebhook: () => delivery(NOW - 1_000),
    tamperedWebhook: () => delivery(NOW - 1_000, "another-secret"),
    staleWebhook: () => delivery(NOW - 60 * 60_000),
  };
}
