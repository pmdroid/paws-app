import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

type Client = {
  id: string;
  name: string;
  secret: string;
  redirectUris: string[];
  scopes: string[];
  webhook: { url: string; secret: string; resourceTypes: string[]; agentSessionEvents: boolean };
};

type FinearModule = {
  createApplication(options: {
    databasePath: string;
    hostname: string;
    port: number;
    inbox: boolean;
    clients: Client[];
  }): Promise<{ url: URL; drain(): Promise<void>; close(): Promise<void> }>;
  fixtureApiKeys: { primary: string };
  fixtureIds: { primary: { organization: string; user: string; team: string } };
};

async function loadFinear(directory: string): Promise<FinearModule> {
  const packed = Bun.file(join(import.meta.dir, "fixtures/finear/finear.js.gz"));
  const file = join(directory, "finear.js");
  await Bun.write(file, gunzipSync(await packed.arrayBuffer()));
  return (await import(file)) as FinearModule;
}

export const FINEAR = {
  callbackUrl: "https://paws.example/api/sources/linear/callback",
  clientId: "30000000-0000-4000-8000-00000000000f",
  clientSecret: "finear-paws-client-secret",
  webhookSecret: "finear-paws-webhook-secret",
};

type Activity = { type: string; body: string };

/* Why: Finear is a local Linear server: real sign-in, GraphQL checks, signed webhooks and agent sessions. Paws keeps Linear's own addresses, so its requests are sent on from there. */
export async function startFinear() {
  const directory = mkdtempSync(join(tmpdir(), "paws-finear-"));
  const { createApplication, fixtureApiKeys, fixtureIds } = await loadFinear(directory);
  let receive: (request: Request) => Promise<Response> = async () =>
    new Response(null, { status: 503 });
  const receiver = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => receive(request),
  });
  const app = await createApplication({
    databasePath: join(directory, "finear.sqlite"),
    hostname: "127.0.0.1",
    port: 0,
    inbox: false,
    clients: [
      {
        id: FINEAR.clientId,
        name: "Paws",
        secret: FINEAR.clientSecret,
        redirectUris: [FINEAR.callbackUrl],
        scopes: [
          "read",
          "write",
          "issues:create",
          "comments:create",
          "app:assignable",
          "app:mentionable",
        ],
        webhook: {
          url: new URL("/webhooks/linear", receiver.url).href,
          secret: FINEAR.webhookSecret,
          resourceTypes: ["Issue", "Comment"],
          agentSessionEvents: true,
        },
      },
    ],
  });

  async function asPerson<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    const response = await fetch(new URL("/graphql", app.url), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: fixtureApiKeys.primary },
      body: JSON.stringify({ query, variables }),
    });
    const { data, errors } = (await response.json()) as { data: T; errors?: unknown };
    if (errors) throw new Error(JSON.stringify(errors));
    return data;
  }

  return {
    organization: fixtureIds.primary.organization,
    person: fixtureIds.primary.user,
    fetch: ((input: string | URL | Request, init?: RequestInit) => {
      const { hostname, pathname } = new URL(input instanceof Request ? input.url : input);
      if (hostname !== "api.linear.app") throw new Error(`Paws called ${hostname}`);
      return fetch(new URL(pathname, app.url), init);
    }) as typeof fetch,
    deliverTo(handler: (request: Request) => Promise<Response>) {
      receive = handler;
    },
    settle: () => app.drain(),
    async approve(authorizeUrl: string): Promise<string> {
      const asked = new URL(authorizeUrl);
      const page = await fetch(new URL(asked.pathname + asked.search, app.url));
      const consent = /name="consent" value="([^"]+)"/.exec(await page.text())?.[1];
      if (!consent) throw new Error(`Finear refused the sign-in: ${page.status}`);
      const approved = await fetch(new URL("/oauth/authorize", app.url), {
        method: "POST",
        redirect: "manual",
        body: new URLSearchParams({
          consent,
          decision: "allow",
          user_id: fixtureIds.primary.user,
          workspace_id: fixtureIds.primary.organization,
          team_id: fixtureIds.primary.team,
        }),
      });
      return new URL(approved.headers.get("location")!).searchParams.get("code")!;
    },
    async createIssue(title: string) {
      const { issueCreate } = await asPerson<{
        issueCreate: { issue: { id: string; identifier: string } };
      }>(
        `mutation($input: IssueCreateInput!) { issueCreate(input: $input) { issue { id identifier } } }`,
        { input: { teamId: fixtureIds.primary.team, title } },
      );
      return issueCreate.issue;
    },
    async delegate(issueId: string) {
      const { users } = await asPerson<{ users: { nodes: { id: string; app: boolean }[] } }>(
        `query { users { nodes { id app } } }`,
      );
      const appUserId = users.nodes.find((user) => user.app)!.id;
      await asPerson(
        `mutation($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }`,
        { id: issueId, input: { delegateId: appUserId } },
      );
    },
    async sessions() {
      const { agentSessions } = await asPerson<{
        agentSessions: {
          nodes: {
            id: string;
            status: string;
            summary: string | null;
            plan: string | null;
            appUser: { id: string };
            activities: { nodes: { content: Activity }[] };
          }[];
        };
      }>(
        `query { agentSessions { nodes { id status summary plan appUser { id } activities(first: 50) { nodes { content {
          ... on AgentActivityThoughtContent { type body }
          ... on AgentActivityResponseContent { type body }
          ... on AgentActivityErrorContent { type body }
          ... on AgentActivityElicitationContent { type body }
          ... on AgentActivityPromptContent { type body }
        } } } } } }`,
      );
      return agentSessions.nodes.map((session) => ({
        ...session,
        plan: JSON.parse(session.plan ?? "[]") as { content: string; status: string }[],
      }));
    },
    async close() {
      await app.close();
      await receiver.stop(true);
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
