import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  isIssueSourceRateLimit,
  type IssueSource,
  type IssueSourceContext,
  type JsonValue,
} from "../../src/plugins/api";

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
      issue: { id: "issue-0", identifier: "PAS-0", state: { type: "started" }, labels: page() },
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
const TEAM = { id: "team-1", name: "Engineering", key: "ENG" };
const USER = { id: "linear-user-1", name: "Sam", email: null, active: true, app: false };

/* Why: The answers Linear gives, by the name of the query. A query without one fails its check. */
function linearApi(options: { limited?: boolean; accountId?: string } = {}): typeof fetch {
  const attachments = new Map<unknown, unknown>();
  const created = new Map<unknown, Record<string, unknown>>();
  const answers: Record<string, (variables: Record<string, unknown>) => unknown> = {
    PawsSourceInstallation: () => ({
      viewer: {
        ...PAWS,
        organization: { ...PAWS.organization, id: options.accountId ?? PAWS.organization.id },
      },
    }),
    PawsSourceViewer: () => ({ viewer: PAWS }),
    PawsSourceUser: ({ id }) => ({ user: id === USER.id ? USER : null }),
    IntakePoll: ({ since }) => ({
      viewer: PAWS,
      agentSessions: page(),
      issues: page(ISSUE.updatedAt > String(since) ? [ISSUE] : []),
      comments: page(),
      agentActivities: page(),
    }),
    PawsInstallation: () => ({ viewer: PAWS }),
    PawsRepositoryTeams: () => ({ viewer: PAWS, teams: page([TEAM]) }),
    PawsIssueDelegation: ({ id }) => ({ issue: created.get(id) }),
    IssueSnapshot: ({ id }) => ({ issue: created.get(id) ?? ISSUE }),
    IssueRelations: () => ({ issue: ISSUE }),
    IssueBlockers: () => ({ issues: page() }),
    IssueStates: () => ({ issue: ISSUE }),
    NewIssueRead: ({ id }) => ({
      issue: created.get(id) ?? { ...ISSUE, url: "https://linear.app/acme/issue/PAS-1" },
    }),
    NewIssueCreate: ({ input }) => {
      const { id, title, assigneeId, delegateId } = input as Record<string, unknown>;
      assert.deepEqual([assigneeId, delegateId], [null, null]);
      const key = `PAS-${created.size + 2}`;
      const issue = {
        ...{ ...ISSUE, id, title, team: TEAM, state: { type: "backlog" } },
        ...{ identifier: key, url: `https://linear.app/acme/issue/${key}` },
      };
      created.set(id, issue);
      return { issueCreate: { success: true, issue } };
    },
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
    if (options.limited)
      return Response.json(
        {},
        { status: 429, headers: { "retry-after": "45", "x-ratelimit-requests-remaining": "0" } },
      );
    const { query, variables } = JSON.parse(String(init?.body)) as {
      query: string;
      variables: Record<string, unknown>;
    };
    const name = /^\s*(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? "";
    if (
      name === "IssueSnapshot" &&
      ![ISSUE.id, ...created.keys()].includes(String(variables["id"]))
    )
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
    host: { fetch: linearApi() },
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

function delivery(at: number, secret = SECRET, organizationId = "org-1") {
  const body = JSON.stringify({
    type: "AgentSessionEvent",
    action: "created",
    organizationId,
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

async function checkLimit(source: IssueSource) {
  const calls = new Set<string>();
  const lines: string[] = [];
  const limited: IssueSourceContext = {
    ...context(),
    host: {
      fetch: linearApi({ limited: true }),
      log: (line) => lines.push(line),
      count: {
        recordDuration: (name) => calls.add(name),
        incrementCounter: (name) => calls.add(name),
        setGauge: (name) => calls.add(name),
      },
    },
  };
  await source.start(limited, { callbackUrl: CALLBACK, state: "limited" });
  await assert.rejects(
    source.callback(limited, { query: { code: "limited" }, callbackUrl: CALLBACK }),
    (error: unknown) =>
      isIssueSourceRateLimit(error) && error.retryAfterMs >= 45_000 && error.retryAfterMs <= 49_500,
  );
  assert(
    calls.has("tracker.call") &&
      calls.has("linear.rate_limited") &&
      calls.has("linear.rate_remaining"),
  );
  assert(lines.some((line) => line.includes("RATELIMITED")));
  assert(!lines.join(" ").includes("contract-access"));
}

async function checkDeliveries(source: IssueSource) {
  assert(source.receive);
  const receive = source.receive.bind(source);
  const request = ({ body, headers }: ReturnType<typeof delivery>) =>
    new Request("https://paws.example.test/webhooks/linear", { method: "POST", body, headers });
  assert.deepEqual(await receive(request(delivery(NOW))), { accountId: "org-1", session: true });
  assert.equal(await receive(request(delivery(NOW, "wrong"))), null);
  assert.equal(await receive(request(delivery(NOW - 3_600_000))), null);
  assert.equal((await receive(request(delivery(NOW, SECRET, "other"))))?.accountId, null);
  const other: IssueSourceContext = {
    ...context(),
    install: { id: "install-2", workspaceId: "other", instance: "linear-other", webhookUrl: null },
    config: {
      clientId: "client-2",
      clientSecret: "second-client-secret",
      webhookSecret: "second-secret",
    },
    host: { fetch: linearApi({ accountId: "other" }) },
  };
  await source.start(other, { callbackUrl: CALLBACK, state: "other" });
  await source.callback(other, { query: { code: "other" }, callbackUrl: CALLBACK });
  source.provider(other);
  assert.equal(await receive(request(delivery(NOW, SECRET, "other"))), null);
  assert.deepEqual(await receive(request(delivery(NOW, "second-secret", "other"))), {
    accountId: "other",
    session: true,
  });
}

export default async function contract(source: IssueSource) {
  await checkLimit(source);
  const connected = context();
  await source.start(connected, { callbackUrl: CALLBACK, state: "state-1" });
  await source.callback(connected, { query: { code: "code-1" }, callbackUrl: CALLBACK });
  const provider = source.provider(connected);
  await checkDeliveries(source);
  return {
    provider,
    instance: "linear",
    issue: { externalId: ISSUE.id, key: ISSUE.identifier },
    missingExternalId: "issue-missing",
    actor: { id: "linear-user-1" },
    signedWebhook: () => delivery(NOW - 1_000),
    tamperedWebhook: () => delivery(NOW - 1_000, "another-secret"),
    staleWebhook: () => delivery(NOW - 60 * 60_000),
  };
}
