import { MAX_EVENT_ATTEMPTS, type IssueIntake } from "../src/issue-intake";
import { createHash, createHmac } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { sealSecret } from "../src/credentials";
import {
  beginImplementRun,
  applyWorkItemEvent,
  changeWorkspaceRevocation,
  getWorkItem,
  getWorkItemSteps,
  standaloneWorkspaceSteps,
  applyWorkItemEventSteps,
  recordSessionActivitySteps,
  setSyncCursor,
  writeSecretSteps,
  type Db,
} from "../src/db";
import {
  createFakeTracker,
  createLinearIssueProvider,
  createLinearSource,
  linearSourceDefinition,
  linearSourceSettings,
  type LinearSourceOptions,
} from "../packages/plugin-linear/src/linear";
import { type IssueWebhookRequest } from "../src/plugins";
import { startServer } from "../src/server";
import type { createSourceWiring } from "../src/source-wiring";
import {
  createWorkspaceAccess,
  issueWorkspaceSession,
  requestWorkspaceSession,
  WORKSPACE_COOKIE,
} from "../src/workspace";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { waitFor } from "./wait-for";
import { packagedPlugin } from "./packaged-plugin";
import type { EpicSnapshot } from "../src/core";
import type { IssueSource, JsonValue } from "../src/plugins";
import { saveTrackerValues } from "./tracker-settings";
import { wireSourceHost } from "./wire-sources";
import { saveAndStartWork } from "../src/work-start";
import { seed } from "./pglite-fixtures";
import { answerQuestionPg, askPg } from "./questions";
import { checkNewWorkIssue } from "./source-new-work";
import { checkSourceFreshStart, setState } from "./source-fresh-start";

const NOW = Date.parse("2026-12-21T12:00:00.000Z");
const CALLBACK = "https://paws.example/api/sources/linear/callback";
const WEBHOOK_SECRET = "linear-webhook-secret";
const CONFIG = {
  clientId: "client-1",
  clientSecret: "client-secret",
  webhookSecret: WEBHOOK_SECRET,
};

import { contextOf } from "./source-context";
type FakeLinear = {
  fetch: typeof fetch;
  tokenRequests: URLSearchParams[];
  queries: { query: string; variables: Record<string, unknown>; token: string }[];
  revoked: string[];
  delegateId: string | null;
  delegationUnavailable: boolean;
  closed: boolean;
  polledIssues: Record<string, unknown>[];
  issueSessions: Record<string, unknown>[];
  refused: Set<string>;
  refreshStatus: number;
  grantedScope: string;
};

function fakeLinear(childTeamAccess?: string): FakeLinear {
  let issued = 0;
  const linear: FakeLinear = {
    tokenRequests: [],
    queries: [],
    delegateId: "app-user",
    delegationUnavailable: false,
    closed: false,
    polledIssues: [],
    issueSessions: [],
    revoked: [],
    refused: new Set(),
    refreshStatus: 200,
    grantedScope: "read write app:assignable app:mentionable",
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const token = (headers.get("authorization") ?? "").replace(/^Bearer /, "");
      if (url === "https://api.linear.app/oauth/token") {
        const body = new URLSearchParams(String(init?.body));
        linear.tokenRequests.push(body);
        if (body.get("grant_type") === "refresh_token" && linear.refreshStatus !== 200)
          return new Response("{}", { status: linear.refreshStatus });
        issued += 1;
        return Response.json({
          access_token: `access-${issued}`,
          refresh_token: `refresh-${issued}`,
          expires_in: 3600,
          scope: linear.grantedScope,
        });
      }
      if (url === "https://api.linear.app/oauth/revoke") {
        linear.revoked.push(token);
        return new Response(null, { status: 200 });
      }
      if (url !== "https://api.linear.app/graphql") return new Response(null, { status: 404 });
      const { query, variables } = JSON.parse(String(init?.body)) as {
        query: string;
        variables: Record<string, unknown>;
      };
      linear.queries.push({ query, variables, token });
      if (linear.refused.has(token)) return Response.json({ errors: [] }, { status: 401 });
      if (query.includes("mutation AgentSessionCreateOnIssue"))
        return Response.json({
          data: {
            agentSessionCreateOnIssue: { success: true, agentSession: { id: "replacement" } },
          },
        });
      if (query.includes("mutation StartLinearSession")) {
        const { commentId } = variables["input"] as { commentId?: string };
        const operation = commentId ? "agentSessionCreateOnComment" : "agentSessionCreateOnIssue";
        return Response.json({
          data: {
            [operation]: {
              success: true,
              agentSession: {
                id: "session-1",
                updatedAt: new Date().toISOString(),
                createdAt: new Date().toISOString(),
                appUser: { id: "app-user", organization: { id: "org" } },
                issue: { id: "issue-1", identifier: "ENG-1" },
                creator: { id: "linear-ada" },
                ...(commentId
                  ? { sourceComment: { id: commentId, body: "Use the small one." } }
                  : {}),
              },
            },
          },
        });
      }
      if (query.includes("PawsIssueDelegation")) {
        if (linear.delegationUnavailable) return Response.json({ errors: [] }, { status: 503 });
        return Response.json({
          data: {
            issue: {
              delegate:
                variables["id"] === "child" || linear.delegateId === null
                  ? null
                  : { id: linear.delegateId },
              state: { type: linear.closed ? "completed" : "started" },
            },
          },
        });
      }
      if (query.includes("PawsIdentifyMember"))
        return Response.json({
          data: {
            viewer: { id: "linear-ada", active: true, app: false, organization: { id: "org" } },
          },
        });
      if (query.includes("PawsSourceInstallation"))
        return Response.json({
          data: {
            viewer: { id: "app-user", app: true, organization: { id: "org", name: "Acme" } },
          },
        });
      if (query.includes("PawsSourceViewer"))
        return Response.json({ data: { viewer: { id: "app-user", app: true } } });
      if (query.includes("PawsTeamAccess"))
        return Response.json({ data: { team: childTeamAccess ? { id: childTeamAccess } : null } });
      if (query.includes("PawsSourceTeam"))
        return Response.json({
          data: { team: variables["id"] === "ENG" ? { id: "team-1", key: "ENG" } : null },
        });
      if (query.includes("PawsSourceUser"))
        return Response.json({
          data: {
            user: {
              id: variables["id"],
              name: "Ada",
              email: "ada@example.com",
              active: true,
              app: false,
            },
          },
        });
      if (query.includes("IssueAgentSessions"))
        return Response.json({
          data: { issue: { agentSessions: { nodes: linear.issueSessions } } },
        });
      const none = { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
      if (query.includes("query IntakePoll("))
        return Response.json({
          data: {
            viewer: { id: "app-user" },
            issues: { ...none, nodes: linear.polledIssues },
            comments: none,
            agentSessions: { ...none, nodes: linear.issueSessions },
            agentActivities: none,
          },
        });
      if (childTeamAccess !== undefined && query.includes("IssueSnapshot")) {
        const child = {
          id: "child",
          identifier: "ART-2",
          title: "Draw",
          team: { id: "art" },
          children: none,
        };
        const parent = {
          id: "issue-1",
          identifier: "ENG-1",
          title: "Build",
          team: { id: "eng" },
          children: { ...none, nodes: [child] },
        };
        return Response.json({ data: { issue: variables["id"] === "child" ? child : parent } });
      }
      if (/\bissue\(id/.test(query))
        return Response.json({
          data: {
            issue: {
              id: variables["id"],
              identifier: "ENG-1",
              title: "Do it",
              description: null,
              children: none,
              relations: none,
              inverseRelations: none,
            },
          },
        });
      if (query.includes("AgentActivityByCallerId"))
        return Response.json({ data: { agentActivities: none } });
      if (query.startsWith("mutation Agent")) {
        const activity = variables["input"] as { id?: string };
        return Response.json({
          data: {
            agentActivityCreate: { success: true, agentActivity: { id: activity.id } },
            agentSessionUpdate: { success: true, agentSession: { id: variables["id"] } },
          },
        });
      }
      return Response.json({ data: {} });
    }) as typeof fetch,
  };
  return linear;
}

function sourceWith(linear: FakeLinear, options: Partial<LinearSourceOptions> = {}) {
  return createLinearSource({ fetch: linear.fetch, wait: async () => {}, ...options });
}

async function connected(linear: FakeLinear, options: Partial<LinearSourceOptions> = {}) {
  const source = sourceWith(linear, options);
  const context = contextOf(options.env ? {} : CONFIG);
  const started = await source.start(context, { callbackUrl: CALLBACK, state: "state-1" });
  expect(started.kind).toBe("redirect");
  await source.callback(context, { query: { code: "code-1" }, callbackUrl: CALLBACK });
  return { source, context, provider: source.provider(context) };
}

function delivery(
  payload: Record<string, unknown>,
  deliveryId: string,
  secret = WEBHOOK_SECRET,
): IssueWebhookRequest {
  const body = JSON.stringify({ webhookTimestamp: NOW, ...payload });
  return {
    headers: {
      "content-type": "application/json",
      "linear-delivery": deliveryId,
      "linear-signature": createHmac("sha256", secret).update(body).digest("hex"),
    },
    body: new TextEncoder().encode(body),
    receivedAtMs: NOW,
  };
}

describe("Linear source settings", () => {
  test("only the saved settings supply the OAuth client and signing secret", () => {
    const settings = linearSourceSettings(
      { ...CONFIG, team: "SAVED", webhooks: false },
      {
        LINEAR_CLIENT_ID: "env-client",
        LINEAR_CLIENT_SECRET: "env-secret",
        LINEAR_WEBHOOK_SECRET: "env-webhook",
        LINEAR_TEAM: "ENG",
        LINEAR_TEAM_ID: "team-id",
        PAWS_WEBHOOKS: "1",
      },
    );
    expect(settings).toMatchObject({
      ...CONFIG,
      client: "settings",
      webhook: "settings",
      webhooks: true,
      team: "team-id",
    });
  });

  test("PAWS_WEBHOOKS alone turns webhooks on, as it does for the webhook routes", () => {
    const webhooks = (env: Record<string, string>, saved = false) =>
      linearSourceSettings({ ...CONFIG, webhooks: saved }, env).webhooks;
    for (const on of ["1", "true"]) expect(webhooks({ PAWS_WEBHOOKS: on })).toBe(true);
    for (const off of ["0", "false"]) expect(webhooks({ PAWS_WEBHOOKS: off }, true)).toBe(false);
    expect(webhooks({ LINEAR_WEBHOOKS: "true" })).toBe(false);
    expect(webhooks({ LINEAR_WEBHOOKS: "true", PAWS_WEBHOOKS: "false" })).toBe(false);
    expect(webhooks({ LINEAR_WEBHOOKS: "false", PAWS_WEBHOOKS: "true" })).toBe(true);
  });

  test("saved settings apply when the environment sets none", () => {
    expect(linearSourceSettings({ ...CONFIG, team: "ENG", webhooks: true }, {})).toMatchObject({
      clientId: "client-1",
      client: "settings",
      webhook: "settings",
      webhooks: true,
      team: "ENG",
      appUserId: null,
    });
    expect(linearSourceSettings({}, {})).toMatchObject({ client: "unset", webhook: "unset" });
  });

  test("environment credentials cannot configure an empty install", () => {
    expect(
      linearSourceSettings(
        {},
        {
          LINEAR_CLIENT_ID: "old-id",
          LINEAR_CLIENT_SECRET: "old-secret",
          LINEAR_WEBHOOK_SECRET: "old-signature",
        },
      ),
    ).toMatchObject({ clientId: null, clientSecret: null, webhookSecret: null });
  });
});

describe("Linear source connect flow", () => {
  test("identifying a member uses their own read grant once and leaves the app install alone", async () => {
    const linear = fakeLinear();
    const { source, context } = await connected(linear);
    const identify = source.identify!;
    const saved = new Map(context.stored.secrets);
    const request = { state: "member-state", callbackUrl: CALLBACK };
    const params = new URL((await identify.start(context, request)).url).searchParams;
    expect(params.get("actor")).toBe("user");
    expect(params.get("scope")).toBe("read");
    expect(params.get("state")).toBe(request.state);
    await identify.start(context, { ...request, state: "another" });
    const callback = { ...request, query: { code: "member-code" } };
    expect(await identify.callback(context, callback)).toBe("linear-ada");
    const verifier = linear.tokenRequests[1]!.get("code_verifier")!;
    expect(params.get("code_challenge")).toBe(
      createHash("sha256").update(verifier).digest("base64url"),
    );
    expect(linear.queries.map((q) => q.token)).toEqual(["access-1", "access-2"]);
    expect(context.stored.secrets).toEqual(saved);
    await expect(
      identify.callback(context, { ...request, query: { error: "denied" } }),
    ).rejects.toThrow("not completed");
    expect(linear.tokenRequests).toHaveLength(2);
    await context.state.set("installation", {
      organizationId: "another",
      organizationName: "Other",
      appUserId: "other",
    });
    await expect(identify.callback(context, callback)).rejects.toThrow(
      "connected Linear workspace",
    );
  });

  test("an install needs its own OAuth client", async () => {
    const linear = fakeLinear();
    const context = contextOf({});
    const request = { state: "state", callbackUrl: CALLBACK };
    for (const env of [{}, { LINEAR_CLIENT_ID: "env-client" }]) {
      const source = sourceWith(linear, { env });
      await expect(source.identify!.start(context, request)).rejects.toThrow(
        "OAuth client is not set",
      );
    }
  });

  test("connecting installs the app with PKCE and keeps the token in the install", async () => {
    const linear = fakeLinear();
    const source = sourceWith(linear);
    const context = contextOf();
    const started = await source.start(context, { callbackUrl: CALLBACK, state: "state-1" });
    if (started.kind !== "redirect") throw new Error("expected a redirect");
    const url = new URL(started.url);
    expect(url.origin + url.pathname).toBe("https://linear.app/oauth/authorize");
    expect(url.searchParams.get("client_id")).toBe("client-1");
    expect(url.searchParams.get("redirect_uri")).toBe(CALLBACK);
    expect(url.searchParams.get("state")).toBe("state-1");
    expect(url.searchParams.get("actor")).toBe("app");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");

    expect(
      await source.callback(context, { query: { code: "code-1" }, callbackUrl: CALLBACK }),
    ).toEqual({ account: { id: "org", name: "Acme" } });
    const exchange = linear.tokenRequests[0]!;
    expect(exchange.get("grant_type")).toBe("authorization_code");
    expect(exchange.get("code")).toBe("code-1");
    expect(exchange.get("redirect_uri")).toBe(CALLBACK);
    expect(exchange.get("code_verifier")).toBeTruthy();
    expect(context.stored.secrets.has("pkce")).toBe(false);
    expect(JSON.parse(context.stored.secrets.get("token")!)).toMatchObject({
      accessToken: "access-1",
      refreshToken: "refresh-1",
      clientId: "client-1",
    });
    expect(await source.provider(context).connection()).toEqual({ connected: true });
  });

  test("connecting without an OAuth client or after a refused install says why", async () => {
    const linear = fakeLinear();
    const source = sourceWith(linear);
    await expect(
      source.start(contextOf({}), { callbackUrl: CALLBACK, state: "state" }),
    ).rejects.toThrow("Save the Linear OAuth client ID and secret first");
    const context = contextOf();
    await source.start(context, { callbackUrl: CALLBACK, state: "state" });
    await expect(
      source.callback(context, { query: { error: "access_denied" }, callbackUrl: CALLBACK }),
    ).rejects.toThrow("The Linear app was not installed.");
    expect(linear.tokenRequests).toEqual([]);
  });

  test("a token from the environment connects without the browser", async () => {
    const linear = fakeLinear();
    const source = sourceWith(linear, { env: { LINEAR_ACCESS_TOKEN: "from-env" } });
    expect(await source.start(contextOf({}), { callbackUrl: CALLBACK, state: "state" })).toEqual({
      kind: "connected",
      account: { id: "org", name: "Acme" },
    });
    expect(linear.queries[0]!.token).toBe("from-env");
  });

  test("an expired token refreshes once, however many reads wait on it", async () => {
    const linear = fakeLinear();
    let now = NOW;
    const source = sourceWith(linear);
    const stored = contextOf().stored;
    const context = contextOf(CONFIG, "workspace", stored, () => now);
    await source.start(context, { callbackUrl: CALLBACK, state: "state" });
    await source.callback(context, { query: { code: "code" }, callbackUrl: CALLBACK });
    now += 2 * 3_600_000;
    const provider = source.provider(context);
    const [first, second] = await Promise.all([
      provider.resolveActor({ id: "linear-ada" }),
      provider.resolveActor({ id: "linear-ada" }),
    ]);
    expect([first?.id, second?.id]).toEqual(["linear-ada", "linear-ada"]);
    const refreshes = linear.tokenRequests.filter(
      (body) => body.get("grant_type") === "refresh_token",
    );
    expect(refreshes.map((body) => body.get("refresh_token"))).toEqual(["refresh-1"]);
    expect(JSON.parse(stored.secrets.get("token")!).accessToken).toBe("access-2");
  });

  test("a refused refresh asks for a reconnect", async () => {
    const linear = fakeLinear();
    const { context, provider } = await connected(linear);
    linear.refused.add("access-1");
    linear.refreshStatus = 400;
    await expect(provider.resolveActor({ id: "linear-ada" })).rejects.toThrow(
      "Linear refused the token refresh",
    );
    expect(await provider.connection()).toEqual({
      connected: false,
      reason: "Linear refused the token refresh (HTTP 400). Disconnect and connect Linear again.",
    });
    expect(context.stored.values.has("reconnect")).toBe(true);
  });

  test("a changed OAuth client needs a new connection", async () => {
    const linear = fakeLinear();
    const { source, context } = await connected(linear);
    const rotated = contextOf({ ...CONFIG, clientId: "client-2" }, "workspace", context.stored);
    expect(await source.provider(rotated).connection()).toEqual({
      connected: false,
      reason:
        "The Linear OAuth client changed since Linear was connected. Disconnect and connect Linear again.",
    });
  });

  test("disconnecting revokes the token", async () => {
    const linear = fakeLinear();
    const { source, context } = await connected(linear);
    await source.disconnect(context);
    expect(linear.revoked).toEqual(["access-1"]);
    expect(await source.webhookReady!()).toBe(false);
  });
});

describe("Linear source access", () => {
  test("the source provides account linking and webhook verification without Paws sign-in", async () => {
    const { source } = await connected(fakeLinear());
    expect(source.definition.name).toBe("linear");
    expect(source.identify).toBeDefined();
    expect(source).not.toHaveProperty("signIn");
    expect(source).not.toHaveProperty("signedIn");
    expect(await source.webhookReady!()).toBe(true);
  });

  test("the provider resolves a delegator from Linear", async () => {
    const linear = fakeLinear();
    const { provider } = await connected(linear);
    expect(await provider.resolveActor({ id: "linear-ada" })).toEqual({
      id: "linear-ada",
      name: "Ada",
      email: "ada@example.com",
    });
  });

  test("new issues can go to every team, or only to the one that the settings name", async () => {
    const linear = fakeLinear();
    const viewer = { id: "app-user", app: true, organization: { id: "org" } };
    const teams = ["ENG", "ART"].map((key) => ({ id: `id-${key}`, name: `Team ${key}`, key }));
    const places = async (config: JsonValue) => {
      const source = createLinearSource({
        wait: async () => {},
        fetch: (async (url: string, init?: RequestInit) =>
          /PawsInstallation|PawsRepositoryTeams/.test(String(init?.body))
            ? Response.json({
                data: { viewer, teams: { nodes: teams, pageInfo: { hasNextPage: false } } },
              })
            : linear.fetch(url, init)) as typeof fetch,
      });
      const context = contextOf(config);
      await source.start(context, { callbackUrl: CALLBACK, state: "state-1" });
      await source.callback(context, { query: { code: "code-1" }, callbackUrl: CALLBACK });
      return source.provider(context).places!(null);
    };
    const art = { id: "id-ART", name: "Team ART (ART)" };
    expect(await places(CONFIG)).toEqual({
      items: [{ id: "id-ENG", name: "Team ENG (ENG)" }, art],
      next: null,
    });
    expect(await places({ ...CONFIG, team: "ART" })).toEqual({ items: [art], next: null });
  });

  test("work that begins in Paws gets its issue in the team, and starts from it", async () => {
    const tracker = createFakeTracker();
    let lost = false;
    const provider = createLinearIssueProvider({
      tracker: {
        ...tracker,
        async createIssue({ id, place, title, body }) {
          const identifier = "ENG-8";
          if (!tracker.epics.has(id)) {
            const project = { ...{ projectId: null, projectName: null }, labels: [] };
            tracker.epics.set(id, {
              ...{ linearIssueId: id, identifier, title, description: body, subIssues: [] },
              ...{ url: `https://linear.app/acme/issue/${identifier}`, teamId: place!, ...project },
            } as unknown as EpicSnapshot);
            if (lost) throw new Error("socket closed");
          }
          const url = `https://linear.app/acme/issue/${identifier}`;
          return { kind: "created", externalId: id, key: identifier, url };
        },
      },
      webhookSecret: async () => WEBHOOK_SECRET,
      connection: async () => ({ connected: true }),
    });
    for (const text of ["eng-8", "https://linear.app/acme/issue/ENG-8/sort-the-list"])
      expect(provider.named!(text)).toBe("ENG-8");
    for (const text of ["ENG", "8", "https://example.test/issue/ENG-8"])
      expect(provider.named!(text)).toBeNull();
    const source = { instance: "linear", definition: linearSourceDefinition, provider };
    const { key, issue } = await checkNewWorkIssue(source, "id-ENG", {
      ...{ at: NOW, lose: () => (lost = true), count: () => tracker.epics.size },
    });
    expect([key, issue!.externalId]).toEqual(["ENG-8", tracker.epics.keys().next().value!]);
  });

  test("removing the app and changing team access tell core", async () => {
    const linear = fakeLinear();
    const { provider, context } = await connected(linear);
    const scope = { organizationId: "org", oauthClientId: "client-1", appUserId: "app-user" };
    const createdAt = new Date(NOW).toISOString();
    const teams = await provider.webhook(
      delivery(
        {
          ...scope,
          type: "PermissionChange",
          action: "teamAccessChanged",
          createdAt,
          canAccessAllPublicTeams: false,
          addedTeamIds: ["team-1"],
          removedTeamIds: [],
        },
        "delivery-teams",
      ),
    );
    expect(teams).toMatchObject({
      verified: true,
      connectionChanges: [
        { eventId: "delivery-teams", change: "access_changed", occurredAtMs: NOW },
      ],
    });
    const other = await provider.webhook(
      delivery(
        {
          ...scope,
          organizationId: "someone-else",
          type: "OAuthApp",
          action: "revoked",
          createdAt,
        },
        "delivery-other",
      ),
    );
    expect(other.verified).toBe(true);
    expect(other).not.toHaveProperty("connectionChanges");
    expect(context.stored.values.has("reconnect")).toBe(false);
    const revoked = await provider.webhook(
      delivery(
        { ...scope, appUserId: undefined, type: "OAuthApp", action: "revoked", createdAt },
        "delivery-revoked",
      ),
    );
    const member = await provider.webhook(
      delivery(
        {
          type: "TeamMembership",
          action: "create",
          organizationId: "org",
          createdAt,
          data: { userId: "linear-ada" },
        },
        "delivery-member",
      ),
    );
    expect(revoked).toMatchObject({
      connectionChanges: [{ eventId: "delivery-revoked", change: "revoked", occurredAtMs: NOW }],
    });
    expect(member.verified).toBe(true);
    expect(member).not.toHaveProperty("connectionChanges");
    expect(await provider.connection()).toEqual({
      connected: false,
      reason: "Linear app access was revoked. Disconnect and connect Linear again.",
    });
  });

  test("an unsigned delivery changes nothing", async () => {
    const linear = fakeLinear();
    const { provider } = await connected(linear);
    const request = delivery({ type: "OAuthApp", action: "revoked", organizationId: "org" }, "d");
    const result = await provider.webhook({
      ...request,
      headers: { ...request.headers, "linear-signature": "0".repeat(64) },
    });
    expect(result.verified).toBe(false);
    expect(result).not.toHaveProperty("connectionChanges");
    expect(await provider.connection()).toEqual({ connected: true });
  });
});

describe("Linear source Doctor rows", () => {
  test("a connected install reads as Doctor reads it today", async () => {
    const linear = fakeLinear();
    const source = sourceWith(linear);
    const context = contextOf({ ...CONFIG, team: "ENG", webhooks: true });
    await source.start(context, { callbackUrl: CALLBACK, state: "state" });
    await source.callback(context, { query: { code: "code" }, callbackUrl: CALLBACK });
    const rows = await source.provider(context).health!();
    expect(rows.map(({ id, ok, detail }) => [id, ok, detail])).toEqual([
      ["linear-client", true, "OAuth client from settings"],
      ["linear", true, "viewer app-user"],
      ["linear-scopes", true, "read, write, app:assignable, app:mentionable"],
      ["linear-workspace", true, "Acme"],
      ["linear-team", true, "ENG"],
      ["linear-webhook", true, "secret configured (settings)"],
    ]);
    expect(rows.map((row) => row.label)).toEqual([
      "OAuth client",
      "Linear",
      "Granted scopes",
      "Linear workspace",
      "Linear team",
      "Webhook signing secret",
    ]);
    expect(rows.every((row) => row.fix === undefined)).toBe(true);
  });

  test("a token without a scope Paws asks for names the scope and how to get it", async () => {
    const linear = fakeLinear();
    linear.grantedScope = "read,write";
    const source = sourceWith(linear);
    const context = contextOf(CONFIG);
    await source.start(context, { callbackUrl: CALLBACK, state: "state" });
    await source.callback(context, { query: { code: "code" }, callbackUrl: CALLBACK });
    const row = (await source.provider(context).health!()).find(({ id }) => id === "linear-scopes");
    expect(row).toMatchObject({
      ok: false,
      detail: "the token lacks app:assignable, app:mentionable",
      fix: expect.stringContaining("accept every permission"),
    });
  });

  test("failing rows carry what to do", async () => {
    const linear = fakeLinear();
    const source = sourceWith(linear);
    const context = contextOf({ team: "NOPE", webhooks: true });
    const rows = await source.provider(context).health!();
    expect(rows.map(({ id, ok, detail }) => [id, ok, detail])).toEqual([
      ["linear-client", false, "no Linear OAuth client"],
      ["linear", false, "Linear is not connected."],
      ["linear-workspace", false, "no Linear organization is recorded"],
      ["linear-team", false, "Linear could not be reached"],
      ["linear-webhook", false, "no webhook signing secret saved"],
    ]);
    expect(rows.filter((row) => !row.ok).every((row) => (row.fix ?? "").length > 0)).toBe(true);
  });

  test("a team the app can't read is named", async () => {
    const linear = fakeLinear();
    const source = sourceWith(linear);
    const context = contextOf({ ...CONFIG, team: "NOPE" });
    await source.start(context, { callbackUrl: CALLBACK, state: "state" });
    await source.callback(context, { query: { code: "code" }, callbackUrl: CALLBACK });
    const rows = await source.provider(context).health!();
    expect(rows.find((row) => row.id === "linear-team")).toMatchObject({
      ok: false,
      detail: "team was not found",
    });
    expect(rows.some((row) => row.id === "linear-webhook")).toBe(false);
  });
});

describe("the Linear webhook's health", () => {
  const HOUR = 60 * 60_000;
  const id = { id: "linear-webhook-delivery", label: "Webhook deliveries" };

  async function healthWith(
    config: JsonValue,
    deliveries: { lastAt: number | null; openWork: boolean } = { lastAt: null, openWork: false },
    state: Record<string, JsonValue> = {},
  ) {
    const context = contextOf(config);
    for (const [key, value] of Object.entries(state)) await context.state.set(key, value);
    const host = { webhookDeliveries: async () => deliveries };
    const linear = fakeLinear();
    const row = await sourceWith(linear).provider({ ...context, host }).webhookHealth!();
    expect(linear.queries).toEqual([]);
    return row;
  }

  test("a Paws without webhooks has none", async () => {
    expect(await healthWith({ ...CONFIG, webhooks: false })).toBeNull();
  });

  test("a session that only polling found means webhooks aren't arriving", async () => {
    const lastAt = NOW - 2 * HOUR;
    const missed = { "webhook-session-at": NOW - 10, "webhook-missed-at": NOW - 5 };
    expect(
      await healthWith({ ...CONFIG, webhooks: true }, { lastAt, openWork: true }, missed),
    ).toEqual({
      ...id,
      ok: false,
      detail: "Linear session webhooks aren't arriving; Paws is polling every minute",
      fix: expect.stringContaining("Linear"),
      lastOkAt: lastAt,
    });
    const back = { "webhook-session-at": NOW, "webhook-missed-at": NOW - 5 };
    expect(
      await healthWith({ ...CONFIG, webhooks: true }, { lastAt: NOW, openWork: true }, back),
    ).toEqual({ ...id, ok: true, detail: "no sign Linear disabled the webhook" });
  });

  test("hours without webhooks are no warning while work is open", async () => {
    const deliveries = { lastAt: NOW - HOUR - 1, openWork: true };
    const row = await healthWith({ ...CONFIG, webhooks: true }, deliveries);
    expect(row).toEqual({ ...id, ok: true, detail: "no sign Linear disabled the webhook" });
  });

  async function polling() {
    const linear = fakeLinear();
    let now = NOW;
    const context = contextOf({ ...CONFIG, webhooks: true }, undefined, undefined, () => now);
    const source = sourceWith(linear);
    await source.start(context, { callbackUrl: CALLBACK, state: "state-1" });
    await source.callback(context, { query: { code: "code-1" }, callbackUrl: CALLBACK });
    const provider = source.provider(context);
    const createdAt = new Date(NOW).toISOString();
    linear.issueSessions = [
      {
        ...{ id: "session-1", status: "active", createdAt, updatedAt: createdAt },
        appUser: { id: "app-user" },
        issue: { id: "issue-1", team: { id: "team-1", key: "ENG" } },
      },
    ];
    const pollAt = async (at: number) => {
      now = at;
      const { events } = await provider.poll(null);
      expect(events.map(({ eventId }) => eventId)).toContain("session:session-1:created");
      return context.stored.values.get("webhook-missed-at");
    };
    return { provider, createdAt, pollAt };
  }

  test("a start from an assignment notification counts as arrived by webhook", async () => {
    const { provider, createdAt, pollAt } = await polling();
    const action = "issueAssignedToYou";
    const issue = { id: "issue-1", teamId: "team-1" };
    const notification = { id: "n-1", type: action, userId: "app-user", issueId: issue.id, issue };
    const scope = { organizationId: "org", oauthClientId: "client-1", appUserId: "app-user" };
    const payload = { ...scope, type: "AppUserNotification", action, createdAt, notification };
    const result = await provider.webhook(delivery(payload, "delivery-n-1"));
    const events = [{ eventId: "session:session-1:created" }];
    expect(result).toMatchObject({ connectionChanges: [{ externalId: issue.id }], events });
    expect(await pollAt(NOW + HOUR)).toBeUndefined();
    expect(await provider.webhookHealth!()).toMatchObject({ ok: true });
  });

  test("a missed session counts once, and the next session webhook clears it", async () => {
    const { provider, createdAt, pollAt } = await polling();
    const missedAt = NOW + 3 * 60_000;
    expect(await pollAt(NOW + 60_000)).toBeUndefined();
    expect(await pollAt(missedAt)).toBe(missedAt);
    expect(await pollAt(missedAt + 60_000)).toBe(missedAt);
    expect(await provider.webhookHealth!()).toMatchObject({ ok: false });
    const at = missedAt + 90_000;
    const issue = { id: "issue-2", identifier: "ENG-2" };
    const agentSession = { id: "session-2", creatorId: "linear-ada", createdAt, issue };
    const scope = { type: "AgentSessionEvent", action: "created", organizationId: "org" };
    const payload = { ...scope, createdAt, webhookTimestamp: at, agentSession };
    await provider.webhook({ ...delivery(payload, "delivery-2"), receivedAtMs: at });
    expect(await pollAt(missedAt + 120_000)).toBe(missedAt);
    expect(await provider.webhookHealth!()).toMatchObject({ ok: true });
  });
});

describe("Linear source in the source host", () => {
  test("a workspace connects with the token from the environment, and its rows reach Doctor", async () => {
    const store = await tempStore();
    const linear = fakeLinear();
    let intake: IssueIntake | undefined;
    try {
      await seed(store.db, (q) =>
        q.orm
          .insert(q.t.workspace)
          .values({ id: "workspace", linearOrganizationId: "org", name: "Acme", createdAt: 1 }),
      );
      const wired = await wireSourceHost(store.db, {
        env: { LINEAR_ACCESS_TOKEN: "existing" },
        ...(await installedSource(linear)),
        secrets: {
          seal: (_name: string, value: string) => `sealed:${value}`,
          open: (_name: string, text: string) => text.slice("sealed:".length),
        },
        now: () => NOW,
      });
      intake = wired.intake;
      const { host } = wired;
      expect((await host.saveSettings("workspace", "linear", { ...CONFIG, team: "" })).ok).toBe(
        true,
      );
      expect(
        await host.connect("workspace", "linear", { userId: null, callbackUrl: CALLBACK }),
      ).toEqual({ ok: true, kind: "connected" });
      const rows = await host.health("workspace");
      expect(rows.map((row) => [row.id, row.ok, row.detail])).toEqual([
        ["linear-client", true, "OAuth client from settings"],
        ["linear", true, "viewer app-user"],
        ["linear-scopes", true, "read, write, app:assignable, app:mentionable"],
        ["linear-workspace", true, "Acme"],
        ["linear-team", true, "all teams Paws is delegated in"],
      ]);
      expect(rows.every((row) => row.fix === null)).toBe(true);

      expect(
        (await host.saveSettings("workspace", "linear", { clientId: "client-2", team: "" })).ok,
      ).toBe(true);
      const linearRow = (await host.health("workspace")).find((row) => row.id === "linear")!;
      expect(linearRow.ok).toBe(false);
      expect(linearRow.fix).toContain("connect it again");
      await host.stop();
    } finally {
      await intake?.stop();
      await store.close();
    }
  });

  let createSource: (() => IssueSource) | undefined;
  async function installedSource(linear: FakeLinear) {
    createSource ??= (await packagedPlugin("linear")).default as () => IssueSource;
    return { installedIssueSources: [createSource()], sourceFetch: linear.fetch };
  }

  const startFromPaws = (
    starts: Awaited<ReturnType<typeof createSourceWiring>>["issueStarts"],
    target = "ENG-1",
  ) => starts.start("workspace", { source: "linear", target }, "https://paws.example/dashboard/");

  async function wireLinear(
    db: Db,
    linear: FakeLinear,
    email = "ada@example.com",
    options: Partial<Parameters<typeof wireSourceHost>[1]> = {},
  ) {
    await seed(
      db,
      (q) =>
        q.orm.insert(q.t.workspace).values({
          id: "workspace",
          linearOrganizationId: null,
          name: "Acme",
          createdAt: 1,
        }),
      (q) =>
        q.orm.insert(q.t.workspaceUser).values({
          id: "ada",
          linearUserId: null,
          githubId: 123,
          name: "Ada",
          email,
        }),
      (q) =>
        q.orm.insert(q.t.workspaceMember).values({
          workspaceId: "workspace",
          userId: "ada",
          role: "admin",
          source: "manual",
          active: 1,
          checkedAt: Date.now(),
          revokedAt: null,
        }),
    );
    const wiring = await wireSourceHost(db, {
      env: {},
      ...(await installedSource(linear)),
      linearWebhooks: true,

      secrets: {
        seal: (_name: string, value: string) => `sealed:${value}`,
        open: (_name: string, text: string) => text.slice("sealed:".length),
      },
      ...options,
    });
    const { clientId, clientSecret } = CONFIG;
    await wiring.host.saveSettings("workspace", "linear", {
      clientId,
      clientSecret,
      webhookSecret: WEBHOOK_SECRET,
    });
    const connect = () =>
      wiring.host.connect("workspace", "linear", { userId: "ada", callbackUrl: CALLBACK });
    const connectApp = async () => {
      const signIn = await connect();
      if (!signIn.ok || signIn.kind !== "redirect")
        throw new Error("Expected a Linear authorization redirect.");
      const state = new URL(signIn.url).searchParams.get("state")!;
      expect(
        await wiring.host.callback("linear", {
          query: { state, code: "code" },
          callbackUrl: CALLBACK,
          userId: "ada",
        }),
      ).toMatchObject({ ok: true });
    };
    const linkAccount = async () => {
      const args = ["workspace", "ada", "linear", CALLBACK] as const;
      const link = await wiring.host.identity(...args, "link");
      if (typeof link !== "string") throw new Error("Expected member redirect");
      const state = new URL(link).searchParams.get("state")!;
      expect(
        await wiring.host.identity(...args, new URLSearchParams({ state, code: "member-code" })),
      ).toBe(true);
    };
    const connectAndLink = async () => {
      await connectApp();
      await linkAccount();
    };
    const post = async ({ headers, body }: IssueWebhookRequest, installUrl?: string) => {
      const request = new Request(installUrl ?? "https://paws.example/webhooks/linear", {
        method: "POST",
        headers,
        body: Buffer.from(body),
      });
      const response = installUrl
        ? await wiring.intakeWebhooks!.handleWebhook(installUrl.split("/").at(-1)!, request)
        : await wiring.linearPath!.route(request);
      await wiring.intake.drain();
      return response.status;
    };

    const deliver = async (number: number, secret = WEBHOOK_SECRET, installUrl?: string) => {
      const at = new Date().toISOString();
      const request = delivery(
        {
          type: "AgentSessionEvent",
          action: "created",
          organizationId: "org",
          createdAt: at,
          webhookTimestamp: Date.now(),
          agentSession: {
            id: `session-${number}`,
            issue: { id: `issue-${number}`, identifier: `ENG-${number}` },
            creatorId: "linear-ada",
            createdAt: at,
          },
        },
        `delivery-${number}`,
        secret,
      );
      return post(request, installUrl);
    };

    const delegate = async (number: number, installUrl?: string) => {
      expect(await deliver(number, WEBHOOK_SECRET, installUrl)).toBe(200);
      return db.run((q) =>
        q.all(
          q.orm
            .select({ key: q.t.workItem.issueKey, owner: q.t.workItem.ownerUserId })
            .from(q.t.workItem),
        ),
      );
    };
    return { ...wiring, connect, connectApp, linkAccount, connectAndLink, post, deliver, delegate };
  }

  test("GitHub sign-in keeps native work separate when an admin connects and disconnects Linear", async () => {
    const store = await tempStore();
    const { db } = store;
    const { host, intake, connectApp, linkAccount, delegate } = await wireLinear(db, fakeLinear());
    try {
      await seed(db, (q) =>
        q.orm.insert(q.t.repositoryCatalog).values({
          repository: "acme/widgets",
          owner: "acme",
          repo: "widgets",
          remoteUrl: "https://github.com/acme/widgets.git",
          defaultBranch: "main",
          refreshedAt: 1,
        }),
      );
      const start = (idempotencyKey: string) =>
        saveAndStartWork(db, {
          actor: { workspaceId: "workspace", userId: "ada" },
          title: "Sort widgets",
          brief: "Sort by colour",
          acceptanceCriteria: "Grey last",
          repository: "acme/widgets",
          idempotencyKey,
          now: Date.now(),
        });
      const native = await start("before-connect");
      if (!native.ok) throw new Error(native.refusal.message);
      const { item } = await beginImplementRun(db, native.item.id, Date.now());
      await connectApp();
      expect(await db.run(standaloneWorkspaceSteps)).toMatchObject({
        id: "workspace",
        organizationId: null,
      });
      expect(await delegate(1)).toHaveLength(1);
      await linkAccount();
      const shown = await host.addresses("workspace", "linear", "https://paws.example.test");
      expect(shown["webhook-url"]).toEndWith("/webhooks/issues/linear");
      expect(await delegate(2, shown["webhook-url"]!)).toContainEqual({
        key: "ENG-1",
        owner: "ada",
      });
      const delegated = await db.run((q) =>
        q.one(
          q.orm
            .select({ id: q.t.workItem.id })
            .from(q.t.workItem)
            .where(eq(q.t.workItem.issueKey, "ENG-1")),
        ),
      );
      await beginImplementRun(db, delegated!.id, Date.now());
      await host.disconnect("workspace", "linear");
      expect((await db.run((q) => getWorkItemSteps(q, delegated!.id)))?.state).toBe("running");
      expect(await db.run((q) => getWorkItemSteps(q, item.id))).toMatchObject({
        state: item.state,
        issue: null,
        currentRunId: item.currentRunId,
      });
      await db.transaction((q) => applyWorkItemEventSteps(q, item.id, "answer_completed"));
      expect((await start("after-disconnect")).ok).toBe(true);
    } finally {
      await host.stop();
      await intake.stop();
      await store.close();
    }
  });

  test("a standalone workspace cannot take another workspace's Linear organization", async () => {
    const store = await tempStore();
    const { host, intake, connect } = await wireLinear(store.db, fakeLinear());
    try {
      await seed(store.db, (q) =>
        q.orm
          .insert(q.t.workspace)
          .values({ id: "second", linearOrganizationId: "org", name: "Other", createdAt: 2 }),
      );
      const signIn = await connect();
      if (!signIn.ok || signIn.kind !== "redirect") throw new Error("Expected sign-in");
      const state = new URL(signIn.url).searchParams.get("state")!;
      expect(
        await host.callback("linear", {
          query: { state, code: "code" },
          callbackUrl: CALLBACK,
          userId: "ada",
        }),
      ).toMatchObject({ ok: false });
      expect(await host.list("workspace")).toMatchObject([{ state: "disconnected" }]);
      expect(await store.db.run(standaloneWorkspaceSteps)).toMatchObject({ id: "workspace" });
    } finally {
      await host.stop();
      await intake.stop();
      await store.close();
    }
  });

  test("dashboard API binds plugin starts to the signed-in workspace and its CSRF token", async () => {
    const store = await tempStore();
    const { db } = store;
    const linear = fakeLinear();
    const wired = await wireLinear(db, linear);
    const { token, session } = await issueWorkspaceSession(db, {
      workspaceId: "workspace",
      userId: "ada",
      now: Date.now(),
    });
    const ready = Promise.withResolvers<ReturnType<typeof createWorkspaceAccess>>();
    const server = startServer({
      port: 0,
      hostname: "127.0.0.1",
      db,
      workspaceAccess: ready.promise,
      issueStarts: wired.issueStarts,
    });
    const origin = `http://127.0.0.1:${server.port}`;
    const access = createWorkspaceAccess({
      store: db,
      publicUrl: origin,
      clientId: "fixture",
    });
    ready.resolve(access);
    const post = (csrf = session.csrfToken, workspace = "workspace") =>
      fetch(origin + "/api/issue-starts", {
        method: "POST",
        headers: {
          origin,
          "content-type": "application/json",
          "x-paws-csrf": csrf,
          "x-paws-workspace": workspace,
          cookie: `${WORKSPACE_COOKIE}=${token}`,
        },
        body: JSON.stringify({ source: "linear", target: "ENG-1" }),
      });
    try {
      expect((await post()).status).toBe(409);
      await wired.connectAndLink();
      expect((await post("invalid")).status).toBe(403);
      expect((await post(session.csrfToken, "other")).status).toBe(403);
      const result = await post();
      expect(result.status).toBe(201);
      expect(await result.json()).toMatchObject({ id: "session-1" });
      expect(
        linear.queries.filter(({ query }) => query.includes("mutation StartLinearSession")),
      ).toHaveLength(1);
      await wired.intake.drain();
    } finally {
      await server.stop(true);
      await access.stop();
      await wired.host.stop();
      await wired.intake.stop();
      await store.close();
    }
  });

  for (const kind of ["issue", "comment"] as const)
    test("dashboard starts a plugin session on a Linear " + kind + " once", async () => {
      const store = await tempStore();
      const linear = fakeLinear();
      const wired = await wireLinear(store.db, linear);
      try {
        const comment = "bac3f259-220f-4671-a193-42c764c92f23";
        const id = kind === "issue" ? "ENG-1" : comment;
        const target =
          kind === "issue" ? id : `https://linear.app/team/issue/ENG-1/title#comment-${id}`;
        expect(await wired.issueStarts.trackers("workspace")).toEqual([]);
        expect(await startFromPaws(wired.issueStarts, target)).toEqual({
          refused: expect.stringContaining("Linear is not connected."),
        });
        await wired.connectAndLink();
        expect(await wired.issueStarts.trackers("workspace")).toMatchObject([
          { source: "linear", label: "Linear" },
        ]);
        expect(await startFromPaws(wired.issueStarts, target)).toMatchObject({ id: "session-1" });
        await wired.intake.drain();
        const items = await store.db.run((q) =>
          q.all(
            q.orm
              .select({ key: q.t.workItem.issueKey, owner: q.t.workItem.ownerUserId })
              .from(q.t.workItem),
          ),
        );
        expect(items).toEqual([{ key: "ENG-1", owner: "ada" }]);
        expect(await wired.delegate(1)).toEqual(items);
        expect(
          linear.queries.find((entry) => entry.query.includes("mutation StartLinearSession")),
        ).toMatchObject({ token: "access-1", variables: { input: { [kind + "Id"]: id } } });
      } finally {
        await wired.host.stop();
        await wired.intake.stop();
        await store.close();
      }
    });

  test("a linked member starts work from a delegated issue", async () => {
    const store = await tempStore();
    const { host, intake, connectAndLink, delegate } = await wireLinear(store.db, fakeLinear());
    try {
      await connectAndLink();
      expect(await delegate(1)).toEqual([{ key: "ENG-1", owner: "ada" }]);
    } finally {
      await host.stop();
      await intake.stop();
      await store.close();
    }
  });

  test.each(["art", "", "wrong-team"])(
    "delegating a parent checks access to the child's team with the connected app (%s)",
    async (access) => {
      const store = await tempStore();
      const linear = fakeLinear(access);
      const { host, intake, connectAndLink, delegate } = await wireLinear(store.db, linear);
      try {
        await connectAndLink();
        const items = await delegate(1);
        expect(items.map((item) => item.key).sort()).toEqual(
          access === "art" ? ["ART-2", "ENG-1"] : [],
        );
        expect(
          linear.queries
            .filter(({ query }) => query.includes("PawsIssueDelegation"))
            .map(({ variables }) => variables["id"]),
        ).toEqual(["issue-1"]);
        const checks = linear.queries.filter(({ query }) => query.includes("PawsTeamAccess"));
        expect(checks).toHaveLength(1);
        expect(checks[0]).toMatchObject({ variables: { id: "art" }, token: "access-1" });
        if (access === "wrong-team") {
          const event = await store.db.run((q) =>
            q.one(q.orm.select().from(q.t.issueProviderEvent)),
          );
          expect(event?.lastError).toContain("another team during access verification");
          expect(event?.nextAttemptAt).not.toBeNull();
        }
      } finally {
        await host.stop();
        await intake.stop();
        await store.close();
      }
    },
  );

  test("the built source routes a linked person's answer and stop to the delegated session", async () => {
    const store = await tempStore();
    const { db } = store;
    const linear = fakeLinear();
    const actions: unknown[] = [];
    const wired = await wireLinear(db, linear, undefined, {
      acts: {
        async message() {
          throw new Error("Expected an answer");
        },
        async answer({ itemId, person, questionId, body }) {
          actions.push({ itemId, userId: person.userId, questionId, body });
          return { outcome: "applied" };
        },
        async stop({ itemId, person }) {
          actions.push({ itemId, userId: person.userId, stop: true });
          return { outcome: "applied" };
        },
      },
    });
    try {
      await wired.connectAndLink();
      await wired.delegate(1);
      const [item] = await db.run((q) => q.all(q.orm.select().from(q.t.workItem)));
      const itemId = item!.id;
      await beginImplementRun(db, itemId, Date.now());
      await applyWorkItemEvent(db, itemId, "blocking_question");
      const { question } = await askPg(
        db,
        { itemId, runId: null, sessionId: item!.sessionId },
        "agent",
        "Use the new label?",
        { options: ["Yes", "No"], now: Date.now() },
      );
      await wired.sessionMirror.deliver();
      expect(JSON.stringify(linear.queries)).toContain("Use the new label?");
      for (const [id, body] of [
        ["reply", "Yes"],
        ["cancel", "Stop"],
      ] as const) {
        const now = Date.now();
        const createdAt = new Date(now).toISOString();
        const status = await wired.post(
          delivery(
            {
              type: "AgentSessionEvent",
              action: "prompted",
              organizationId: "org",
              webhookTimestamp: now,
              createdAt,
              agentSession: { id: "session-1", issue: { id: "issue-1", identifier: "ENG-1" } },
              agentActivity: {
                id,
                createdAt,
                userId: "linear-ada",
                content: { type: "prompt", body },
                ...(id === "cancel" ? { signal: "stop" } : {}),
              },
            },
            id,
          ),
        );
        expect(status).toBe(200);
        await wired.sessionMirror.apply();
      }
      expect(actions).toEqual([
        { itemId, userId: "ada", questionId: question.id, body: "Yes" },
        { itemId, userId: "ada", stop: true },
      ]);
    } finally {
      await wired.host.stop();
      await wired.intake.stop();
      await wired.sessionMirror.stop();
      await store.close();
    }
  });

  test("a session whose webhook never arrived shows on Health and the overview alike", async () => {
    const store = await tempStore();
    const wired = await wireLinear(store.db, fakeLinear(), undefined, {
      env: { PAWS_WEBHOOKS: "1" },
    });
    const { host } = wired;
    try {
      await wired.connectAndLink();
      await wired.delegate(1);
      const webhookRow = async () =>
        (await host.health("workspace")).find(({ id }) => id === "linear-webhook-delivery");
      expect(await webhookRow()).toMatchObject({ ok: true, fix: null });
      expect(await host.alerts("workspace")).toEqual([]);

      const lastOkAt = Date.now() - 2 * 60 * 60_000;
      await setSyncCursor(store.db, "linear:webhook", lastOkAt);
      expect(await webhookRow()).toMatchObject({ ok: true, fix: null });
      await seed(store.db, (q) =>
        q.orm
          .update(q.t.issueSourceState)
          .set({ key: "webhook-missed-at", value: { v: Date.now() + 1 } })
          .where(eq(q.t.issueSourceState.key, "webhook-session-at")),
      );
      const row = await webhookRow();
      expect(row).toMatchObject({ ok: false });
      expect(await host.alerts("workspace")).toEqual([
        {
          id: "issue-provider:linear",
          label: "Linear",
          text: row!.detail!,
          fix: row!.fix,
          lastOkAt,
        },
      ]);
    } finally {
      await host.stop();
      await wired.intake.stop();
      await wired.sessionMirror.stop();
      await store.close();
    }
  });

  test("mirroring questions, turned off in another Paws process, counts for the next question", async () => {
    const store = await tempStore();
    const { db } = store;
    const linear = fakeLinear();
    const wired = await wireLinear(db, linear);
    try {
      await wired.connectAndLink();
      await wired.delegate(1);
      const [item] = await db.run((q) => q.all(q.orm.select().from(q.t.workItem)));
      await beginImplementRun(db, item!.id, Date.now());
      await applyWorkItemEvent(db, item!.id, "blocking_question");
      const asked = async (body: string) => {
        const by = { itemId: item!.id, runId: null, sessionId: item!.sessionId };
        const { question } = await askPg(db, by, "agent", body, { now: Date.now() });
        await wired.sessionMirror.deliver();
        await answerQuestionPg(db, question.id, {
          answer: "Yes",
          answeredBy: "ada",
          now: Date.now(),
        });
        return JSON.stringify(linear.queries).includes(body);
      };
      const save = (mirrorQuestions: boolean) =>
        saveTrackerValues(
          db,
          { mirrorQuestions },
          { definition: linearSourceDefinition, workspaceId: "workspace" },
        );
      await save(false);
      expect(await asked("Which label?")).toBe(false);
      await save(true);
      expect(await asked("Which colour?")).toBe(true);
    } finally {
      await wired.host.stop();
      await wired.intake.stop();
      await wired.sessionMirror.stop();
      await store.close();
    }
  });

  test("a connected Linear acknowledges a delegation and shows the Paws session", async () => {
    const store = await tempStore();
    const linear = fakeLinear();
    const wired = await wireLinear(store.db, linear);
    try {
      await wired.connectAndLink();
      await wired.delegate(1);
      const [item] = await store.db.run((q) => q.all(q.orm.select().from(q.t.workItem)));
      await beginImplementRun(store.db, item!.id, Date.now());
      await store.db.transaction((q) =>
        recordSessionActivitySteps(q, {
          sessionId: item!.sessionId,
          itemId: item!.id,
          kind: "thought",
          body: "Reading the issue.",
          sourceKey: "post:reading",
          now: Date.now(),
        }),
      );
      await wired.sessionMirror.deliver();
      const sent = JSON.stringify(linear.queries.map((entry) => entry.variables));
      expect(sent).toContain("session-1");
      expect(sent).toContain("Reading the issue.");
      expect(sent).toContain(`https://paws.example.test/dashboard/issues/${item!.id}`);
    } finally {
      await wired.host.stop();
      await wired.intake.stop();
      await wired.sessionMirror.stop();
      await store.close();
    }
  });

  test("Start fresh begins again on a delegated issue and shows it in a new Linear session", async () => {
    const store = await tempStore();
    const linear = fakeLinear();
    const wired = await wireLinear(store.db, linear);
    const states = () => store.db.run((q) => q.all(q.orm.select().from(q.t.workItem)));
    const opened = () =>
      linear.queries.filter(({ query }) => query.includes("mutation AgentSessionCreateOnIssue"));
    try {
      await wired.connectAndLink();
      await wired.delegate(1);
      const { freshIssue } = wired.intake;
      const { db, fresh, press } = await checkSourceFreshStart(store.db, {
        ...{ name: "linear", label: "Linear", freshIssue },
        principal: { workspaceId: "workspace", userId: "ada" },
      });
      await wired.sessionMirror.deliver();
      expect(opened()).toEqual([]);
      await beginImplementRun(db, fresh.id, Date.now());
      await db.transaction((q) =>
        recordSessionActivitySteps(q, {
          ...{ sessionId: fresh.sessionId, itemId: fresh.id, kind: "thought" },
          ...{ body: "Reading it again.", sourceKey: "post:again", now: Date.now() },
        }),
      );
      await wired.sessionMirror.deliver();
      await wired.sessionMirror.deliver();
      expect(opened()).toHaveLength(1);
      expect(JSON.stringify(opened()[0]!.variables)).toContain(
        `https://paws.example.test/dashboard/issues/${fresh.id}`,
      );
      const posted = linear.queries.find(({ variables }) =>
        JSON.stringify(variables).includes("Reading it again."),
      );
      expect(JSON.stringify(posted?.variables)).toContain('"replacement"');

      // Invariant: Linear reports the session that Paws opened. That is no new start.
      await wired.post(
        delivery(
          {
            ...{ type: "AgentSessionEvent", action: "created", organizationId: "org" },
            ...{ createdAt: new Date().toISOString(), webhookTimestamp: Date.now() },
            agentSession: {
              ...{ id: "replacement", creatorId: "linear-ada" },
              issue: { id: "issue-1", identifier: "ENG-1" },
              createdAt: new Date().toISOString(),
            },
          },
          "delivery-replacement",
        ),
      );
      expect(await states()).toHaveLength(2);

      await setState(db, fresh.id, "cancelled");
      linear.delegateId = null;
      expect(await press(fresh.id, "undelegated")).toEqual({
        status: 409,
        error:
          "The issue is gone from Linear, closed or no longer set up for Paws, so this work can't start fresh.",
      });
      linear.delegateId = "app-user";
      linear.delegationUnavailable = true;
      expect(await press(fresh.id, "unavailable")).toEqual({
        status: 409,
        error: "Paws could not read the issue in Linear. Try Start fresh again.",
      });
      linear.delegationUnavailable = false;
      expect(await press(fresh.id, "again")).toEqual({ status: 200, error: null });
    } finally {
      await wired.host.stop();
      await wired.intake.stop();
      await wired.sessionMirror.stop();
      await store.close();
    }
  }, 30000);

  test("Start fresh needs no delegation for work that a person started from Paws", async () => {
    const store = await tempStore();
    const linear = fakeLinear();
    linear.delegateId = null;
    const wired = await wireLinear(store.db, linear);
    try {
      await wired.connectAndLink();
      await startFromPaws(wired.issueStarts);
      await wired.intake.drain();
      const { db, fresh, press } = await checkSourceFreshStart(store.db, {
        ...{ name: "linear", label: "Linear", freshIssue: wired.intake.freshIssue },
        principal: { workspaceId: "workspace", userId: "ada" },
      });
      await beginImplementRun(db, fresh.id, Date.now());
      await wired.sessionMirror.deliver();
      linear.polledIssues = [
        {
          ...{ id: "issue-1", identifier: "ENG-1", delegate: null },
          updatedAt: new Date(Date.now() + 1000).toISOString(),
          labels: { nodes: [], pageInfo: { hasNextPage: false } },
        },
      ];
      await wired.intake.pollOnce("linear");
      await wired.intake.drain();
      expect((await getWorkItem(db, fresh.id))!.state).toBe("running");
      await setState(db, fresh.id, "cancelled");
      linear.closed = true;
      expect((await press(fresh.id, "closed")).error).toStartWith("The issue is gone from Linear,");
    } finally {
      await wired.host.stop();
      await wired.intake.stop();
      await wired.sessionMirror.stop();
      await store.close();
    }
  }, 30000);

  test.each(["mention", "polled mention", "dashboard first", "webhook first"])(
    "%s without delegation does not generate a withdrawal on catch-up",
    async (source) => {
      const store = await tempStore();
      const linear = fakeLinear();
      linear.delegateId = null;
      const dashboard = source === "dashboard first" || source === "webhook first";
      const wired = await wireLinear(store.db, linear);
      const createdAt = new Date().toISOString();
      const session = {
        id: "session-1",
        issue: {
          id: "issue-1",
          identifier: "ENG-1",
          delegate: null,
          team: { id: "team-1", key: "ENG" },
        },
        creatorId: "linear-ada",
        createdAt,
        ...(source === "mention"
          ? { sourceComment: { id: "comment-1", body: "@Paws fix this" } }
          : {}),
      };
      const webhook = () =>
        wired.post(
          delivery(
            {
              type: "AgentSessionEvent",
              action: "created",
              organizationId: "org",
              createdAt,
              webhookTimestamp: Date.now(),
              agentSession: session,
            },
            source === "mention" ? "dashboard" : "delivery-1",
          ),
        );
      const states = () =>
        store.db.run((q) => q.all(q.orm.select({ state: q.t.workItem.state }).from(q.t.workItem)));
      try {
        await wired.connectAndLink();
        if (source === "mention" || source === "webhook first") {
          expect(await webhook()).toBe(200);
          expect(await states()).toEqual([]);
        }
        if (dashboard) {
          await startFromPaws(wired.issueStarts);
          await wired.intake.drain();
          expect(await states()).toEqual([{ state: "queued" }]);
        }
        if (source !== "polled mention") expect(await webhook()).toBe(200);
        linear.issueSessions = [
          {
            ...session,
            creator: { id: "linear-ada" },
            appUser: { id: "app-user" },
            updatedAt: createdAt,
            status: "pending",
          },
        ];
        linear.polledIssues = [
          {
            id: "issue-1",
            identifier: "ENG-1",
            delegate: null,
            updatedAt: new Date(Date.now() + 1000).toISOString(),
            labels: { nodes: [], pageInfo: { hasNextPage: false } },
          },
        ];
        await wired.intake.pollOnce("linear");
        await wired.intake.drain();
        expect(await states()).toEqual(dashboard ? [{ state: "queued" }] : []);
        const events = await store.db.run((q) =>
          q.all(q.orm.select().from(q.t.issueProviderEvent)),
        );
        expect(events.filter((event) => event.closeOutcome === "withdrawn")).toEqual([]);
        const starts = events.filter((event) => event.event === "start_requested");
        expect(starts).toHaveLength(1);
        if (!dashboard) {
          expect(starts[0]?.outcome).toBe("refused");
          expect(linear.queries.some(({ query }) => query.includes("agentActivityCreate("))).toBe(
            false,
          );
          expect(linear.queries.some(({ query }) => query.includes("PawsSourceUser"))).toBe(false);
        }
      } finally {
        await wired.host.stop();
        await wired.intake.stop();
        await store.close();
      }
    },
    30000,
  );

  test.each([1, MAX_EVENT_ATTEMPTS])(
    "a delegation read retries through %i unavailable attempts",
    async (failures) => {
      const store = await tempStore();
      const linear = fakeLinear();
      let now = Date.now();
      const wired = await wireLinear(store.db, linear, undefined, { now: () => now });
      try {
        await wired.connectAndLink();
        linear.delegationUnavailable = true;
        expect(await wired.delegate(1)).toEqual([]);
        for (let attempt = 1; attempt < Math.min(failures + 1, MAX_EVENT_ATTEMPTS); attempt++) {
          const pending = await store.db.run((q) =>
            q.one(q.orm.select().from(q.t.issueProviderEvent)),
          );
          expect(pending!.attempts).toBe(attempt);
          expect(pending!.nextAttemptAt!).toBeGreaterThan(now);
          linear.delegationUnavailable = attempt < failures;
          now = pending!.nextAttemptAt!;
          await wired.intake.drain();
        }
        expect(
          await store.db.run((q) =>
            q.all(
              q.orm
                .select({ key: q.t.workItem.issueKey, owner: q.t.workItem.ownerUserId })
                .from(q.t.workItem),
            ),
          ),
        ).toEqual([{ key: "ENG-1", owner: "ada" }]);
      } finally {
        await wired.host.stop();
        await wired.intake.stop();
        await store.close();
      }
    },
    30000,
  );

  test("a signed re-delegation before catch-up fences the earlier removal", async () => {
    const store = await tempStore();
    const linear = fakeLinear();
    const wired = await wireLinear(store.db, linear);
    try {
      await wired.connectAndLink();
      await wired.delegate(1);
      const at = Date.now();
      const assign = async (offset: number) => {
        const createdAt = new Date(at + offset).toISOString();
        expect(
          await wired.post(
            delivery(
              {
                type: "Issue",
                action: "update",
                organizationId: "org",
                createdAt,
                webhookTimestamp: Date.now(),
                data: {
                  id: "issue-1",
                  identifier: "ENG-1",
                  delegateId: "app-user",
                  updatedAt: createdAt,
                },
                updatedFrom: { delegateId: null },
              },
              "assign-" + offset,
            ),
          ),
        ).toBe(200);
      };
      const poll = async (offset: number) => {
        linear.polledIssues = [
          {
            id: "issue-1",
            identifier: "ENG-1",
            delegate: null,
            labels: { nodes: [], pageInfo: { hasNextPage: false } },
            updatedAt: new Date(at + offset).toISOString(),
          },
        ];
        if (offset === 4) {
          const dropped = await wired.intake.provider("linear")!.poll(null);
          expect(dropped.events.some((event) => event.outcome === "withdrawn")).toBe(true);
          linear.delegateId = null;
          const createdAt = new Date(at + 6).toISOString();
          linear.issueSessions = [
            {
              id: "later-mention",
              issue: { id: "issue-1", team: { id: "team-1", key: "ENG" } },
              creator: { id: "linear-ada" },
              appUser: { id: "app-user" },
              createdAt,
              updatedAt: createdAt,
              status: "pending",
            },
          ];
        }
        await wired.intake.pollOnce("linear");
        await wired.intake.drain();
        return store.db.run((q) =>
          q.all(q.orm.select({ state: q.t.workItem.state }).from(q.t.workItem)),
        );
      };
      await assign(1);
      await assign(3);
      expect(await poll(2)).toEqual([{ state: "queued" }]);
      expect(await poll(4)).toEqual([{ state: "cancelled" }]);
      await poll(5);
      expect(
        await store.db.run((q) =>
          q.all(
            q.orm
              .select({ id: q.t.issueProviderEvent.externalId })
              .from(q.t.issueProviderEvent)
              .where(eq(q.t.issueProviderEvent.closeOutcome, "withdrawn")),
          ),
        ),
      ).toEqual([{ id: "issue-1" }]);
    } finally {
      await wired.host.stop();
      await wired.intake.stop();
      await store.close();
    }
  }, 30000);

  test("catch-up stops only known delegations removed without a webhook", async () => {
    const store = await tempStore();
    const linear = fakeLinear();
    const { host, intake, connectAndLink, delegate } = await wireLinear(store.db, linear);
    try {
      await connectAndLink();
      await delegate(1);
      const poll = async (fields: Record<string, unknown>, at: number) => {
        linear.polledIssues = [
          {
            id: "issue-1",
            identifier: "ENG-1",
            updatedAt: new Date(at).toISOString(),
            labels: { nodes: [], pageInfo: { hasNextPage: false } },
            ...fields,
          },
          {
            id: "other",
            delegate: null,
            labels: { nodes: [], pageInfo: { hasNextPage: false } },
            updatedAt: new Date(at).toISOString(),
          },
        ];
        await intake.pollOnce("linear");
        await intake.drain();
        return store.db.run((q) =>
          q.all(q.orm.select({ state: q.t.workItem.state }).from(q.t.workItem)),
        );
      };
      const at = Date.now();
      expect(await poll({ delegate: null }, at - 60_000)).not.toEqual([{ state: "cancelled" }]);
      expect(await poll({}, at + 1)).not.toEqual([{ state: "cancelled" }]);
      expect(
        await poll(
          {
            delegate: null,
            labels: { nodes: [{ name: "Paws" }], pageInfo: { hasNextPage: false } },
          },
          at + 2,
        ),
      ).not.toEqual([{ state: "cancelled" }]);
      expect(await poll({ delegate: { id: "app-user" } }, at + 3)).not.toEqual([
        { state: "cancelled" },
      ]);
      expect(await poll({ delegate: null, labels: null }, at + 3)).toEqual([{ state: "queued" }]);
      expect(
        await poll(
          { delegate: null, labels: { nodes: [], pageInfo: { hasNextPage: true } } },
          at + 3,
        ),
      ).toEqual([{ state: "queued" }]);
      expect(await poll({ delegate: null }, at + 4)).toEqual([{ state: "cancelled" }]);
      await poll({ delegate: null }, at + 4);
      expect(
        await store.db.run((q) =>
          q.all(
            q.orm
              .select({ issue: q.t.issueProviderEvent.externalId })
              .from(q.t.issueProviderEvent)
              .where(eq(q.t.issueProviderEvent.closeOutcome, "withdrawn")),
          ),
        ),
      ).toEqual([{ issue: "issue-1" }]);
      expect(linear.queries.filter((entry) => "stateId" in (entry.variables ?? {}))).toEqual([]);
    } finally {
      await host.stop();
      await intake.stop();
      await store.close();
    }
  }, 30000);

  test("removing Paws from the issue in Linear stops its work and leaves the issue's status", async () => {
    const store = await tempStore();
    const linear = fakeLinear();
    const { host, intake, connectAndLink, post, delegate } = await wireLinear(store.db, linear);
    const states = () =>
      store.db.run((q) => q.all(q.orm.select({ state: q.t.workItem.state }).from(q.t.workItem)));
    const update = (id: string, from: string | null, to: string | null) => {
      const at = new Date().toISOString();
      const data = { id: "issue-1", identifier: "ENG-1", delegateId: to, updatedAt: at };
      return post(
        delivery(
          {
            ...{ type: "Issue", action: "update", organizationId: "org", createdAt: at },
            ...{ data, updatedFrom: { delegateId: from }, webhookTimestamp: Date.now() },
          },
          id,
        ),
      );
    };
    try {
      await connectAndLink();
      await delegate(1);
      const [open] = await states();
      expect(await update("other-agent-left", "another-app", null)).toBe(200);
      expect(await states()).toEqual([open!]);
      expect(await update("paws-left", "app-user", null)).toBe(200);
      expect(await states()).toEqual([{ state: "cancelled" }]);
      expect(linear.queries.filter((entry) => "stateId" in (entry.variables ?? {}))).toEqual([]);
      const [event] = await store.db.run((q) =>
        q.all(
          q.orm
            .select({ outcome: q.t.issueProviderEvent.closeOutcome })
            .from(q.t.issueProviderEvent)
            .where(eq(q.t.issueProviderEvent.event, "issue_closed")),
        ),
      );
      expect(event).toEqual({ outcome: "withdrawn" });
    } finally {
      await host.stop();
      await intake.stop();
      await store.close();
    }
  });

  test("an assignment notification starts a delegated issue whose webhook was missed, once", async () => {
    const store = await tempStore();
    const linear = fakeLinear();
    const { host, intake, connectAndLink, post, delegate } = await wireLinear(store.db, linear);
    const at = new Date().toISOString();
    const assigned = (notificationId: string, action = "issueAssignedToYou") =>
      post(
        delivery(
          {
            type: "AppUserNotification",
            action,
            organizationId: "org",
            oauthClientId: "client-1",
            appUserId: "app-user",
            createdAt: at,
            webhookTimestamp: Date.now(),
            notification: {
              id: notificationId,
              type: action,
              userId: "app-user",
              issueId: "issue-1",
              issue: { id: "issue-1", teamId: "team-1" },
            },
          },
          `delivery-${notificationId}`,
        ),
      );
    const session = (id: string, part: Record<string, unknown> = {}) => ({
      id,
      status: "pending",
      createdAt: at,
      updatedAt: at,
      appUser: { id: "app-user" },
      creator: { id: "linear-ada" },
      issue: { id: "issue-1", team: { id: "team-1", key: "ENG" } },
      ...part,
    });
    const items = () => store.db.run((q) => q.all(q.orm.select().from(q.t.workItem)));
    try {
      await connectAndLink();
      linear.issueSessions = [
        session("other-app", { appUser: { id: "another-app" } }),
        session("ended", { endedAt: at }),
      ];
      expect(await assigned("n-1")).toBe(200);
      linear.issueSessions = [session("session-1")];
      expect(await assigned("n-2", "issueNewComment")).toBe(200);
      expect(await items()).toEqual([]);
      expect(await assigned("n-3")).toBe(200);
      expect(await items()).toMatchObject([{ issueKey: "ENG-1", ownerUserId: "ada" }]);
      expect(await assigned("n-3")).toBe(200);
      expect(await delegate(1)).toEqual([{ key: "ENG-1", owner: "ada" }]);
    } finally {
      await host.stop();
      await intake.stop();
      await store.close();
    }
  });

  test.each([
    "pending",
    "stale",
    "withdrawn",
    "webhook",
    "cancelled",
    "used",
    "restart",
    "open",
    "unseen",
    "superseded",
    "changed",
  ])(
    "delegating after a mention starts work when Linear hands back the earlier session (%s)",
    async (status) => {
      const store = await tempStore();
      const linear = fakeLinear();
      let now = Date.now();
      const clock = () => now;
      const wired = await wireLinear(store.db, linear, undefined, { now: clock });
      let { host, intake } = wired;
      const created = new Date(now - 10 * 60_000).toISOString();
      const items = () => store.db.run((q) => q.all(q.orm.select().from(q.t.workItem)));
      const sessions = () =>
        linear.queries.filter((q) => q.query.includes("mutation AgentSessionCreateOnIssue"));
      const old = {
        id: "session-1",
        status: "pending",
        createdAt: created,
        updatedAt: created,
        appUser: { id: "app-user" },
        creator: { id: "linear-ada" },
        issue: { id: "issue-1", team: { id: "team-1", key: "ENG" } },
      };
      linear.issueSessions = [old];
      const used = ["used", "cancelled", "open"].includes(status);
      try {
        await wired.connectAndLink();
        linear.delegateId = used ? "app-user" : null;
        if (status !== "unseen") await intake.pollOnce("linear");
        await intake.drain();
        const previous = await items();
        expect(previous).toHaveLength(used ? 1 : 0);
        if (used && status !== "open")
          await store.db.transaction((q) =>
            q.exec(q.orm.update(q.t.workItem).set({ state: "cancelled" })),
          );
        // Why: The first work item is created on the database clock. A later assignment must come after it.
        now = Math.max(now, previous[0]?.createdAt ?? 0) + 1000;
        linear.delegateId = "app-user";
        linear.issueSessions =
          status === "cancelled"
            ? []
            : [
                {
                  ...old,
                  status: status === "stale" ? "stale" : "pending",
                  creator: {
                    id: ["pending", "unseen"].includes(status) ? "different-user" : "linear-ada",
                  },
                },
              ];
        let at = new Date(now).toISOString();
        const assign = (id: string) =>
          wired.post(
            delivery(
              {
                type: "AppUserNotification",
                action: "issueAssignedToYou",
                organizationId: "org",
                oauthClientId: "client-1",
                appUserId: "app-user",
                createdAt: at,
                webhookTimestamp: now,
                notification: {
                  id,
                  type: "issueAssignedToYou",
                  userId: "app-user",
                  ...(["stale", "changed"].includes(status) ? {} : { actorId: "linear-ada" }),
                  issueId: "issue-1",
                  issue: { id: "issue-1", teamId: "team-1" },
                },
              },
              id,
            ),
          );
        expect(await assign("n-1")).toBe(200);
        expect(await assign("n-2")).toBe(200);
        if (status === "withdrawn") linear.delegateId = null;
        if (status === "unseen") {
          await intake.pollOnce("linear");
          await intake.drain();
        }
        if (status === "changed") linear.issueSessions = [{ ...old, id: "different" }];
        if (status === "superseded") {
          at = new Date(now + 20_000).toISOString();
          expect(await assign("later")).toBe(200);
        }
        if (status === "webhook") {
          const fresh = {
            ...old,
            id: "new",
            createdAt: new Date(now + 10).toISOString(),
            creatorId: "linear-ada",
          };
          linear.issueSessions.push(fresh);
          expect(
            await wired.post(
              delivery(
                {
                  type: "AgentSessionEvent",
                  action: "created",
                  organizationId: "org",
                  createdAt: fresh.createdAt,
                  webhookTimestamp: now,
                  agentSession: fresh,
                },
                "fresh",
              ),
            ),
          ).toBe(200);
          expect(await assign("n-3")).toBe(200);
        }
        if (status === "restart") {
          await host.stop();
          await intake.stop();
          ({ host, intake } = await wireSourceHost(store.db, {
            ...(await installedSource(linear)),
            linearWebhooks: true,

            now: clock,
            env: {},
            secrets: {
              seal: (_name, value) => "sealed:" + value,
              open: (_name, text) => text.slice(7),
            },
          }));
          await host.start();
        }
        now += 59_900;
        if (status === "restart") intake.start();
        await intake.drain();
        expect(await items()).toHaveLength(used || status === "webhook" ? 1 : 0);
        now += 100;
        if (status === "restart")
          await waitFor(async () => (await items()).length === 1, {
            what: "scheduled start without another delivery",
          });
        else await intake.drain();
        if (status === "superseded") {
          expect(await items()).toHaveLength(0);
          now += 20_000;
          await intake.drain();
        }
        const expected = ["withdrawn", "changed"].includes(status)
          ? 0
          : used && status !== "open"
            ? 2
            : 1;
        const rows = await items();
        expect(rows).toHaveLength(expected);
        for (const row of rows)
          expect(row).toMatchObject({ issueKey: "ENG-1", ownerUserId: "ada" });
        expect(sessions()).toHaveLength(expected === 2 ? 1 : 0);
      } finally {
        await host.stop();
        await intake.stop();
        await store.close();
      }
    },
  );

  test("revoking a linked Paws member ends sign-in and blocks new delegation immediately", async () => {
    const store = await tempStore();
    const { db } = store;
    const { host, intake, connectAndLink, delegate } = await wireLinear(db, fakeLinear());
    try {
      await connectAndLink();
      await seed(
        db,
        (q) =>
          q.orm
            .insert(q.t.workspaceUser)
            .values({ id: "owner", githubId: 456, name: "Owner", email: "owner@example.com" }),
        (q) =>
          q.orm.insert(q.t.workspaceMember).values({
            workspaceId: "workspace",
            userId: "owner",
            role: "admin",
            source: "manual",
            active: 1,
            checkedAt: Date.now(),
          }),
      );
      const { token } = await issueWorkspaceSession(db, {
        workspaceId: "workspace",
        userId: "ada",
        now: Date.now(),
      });
      const readSession = () =>
        requestWorkspaceSession(
          db,
          new Request("https://paws.example/dashboard", {
            headers: { cookie: `${WORKSPACE_COOKIE}=${token}` },
          }),
        );
      expect((await readSession())?.principal.userId).toBe("ada");
      await changeWorkspaceRevocation(db, {
        workspaceId: "workspace",
        userId: "ada",
        actorId: "owner",
        revoked: true,
        now: Date.now(),
      });
      expect(await readSession()).toBeNull();
      expect(await delegate(1)).toEqual([]);
    } finally {
      await host.stop();
      await intake.stop();
      await store.close();
    }
  });

  test("a webhook secret saved in the settings checks the next delivery", async () => {
    const store = await tempStore();
    const home = tempHome();
    const linear = fakeLinear();
    const wired = await wireLinear(store.db, linear, "ada@example.com", {
      env: {},
      paths: { home, secretsDir: join(home, "secrets") },
    });
    const { host, intake, connectAndLink, deliver } = wired;
    const { clientId, clientSecret } = CONFIG;
    const save = (webhookSecret: string) =>
      host.saveSettings("workspace", "linear", { clientId, clientSecret, webhookSecret });
    try {
      await connectAndLink();
      expect(await deliver(1, "first")).toBe(401);
      await save("first");
      expect(await deliver(1, "first")).toBe(200);
      const second = await wireSourceHost(store.db, {
        env: {},
        paths: { home, secretsDir: join(home, "secrets") },
        ...(await installedSource(linear)),
        linearWebhooks: true,

        secrets: {
          seal: (_name, value) => "sealed:" + value,
          open: (_name, text) => text.slice("sealed:".length),
        },
      });
      try {
        await second.host.start();
        expect(await second.linearSource!.webhookReady!()).toBe(true);
        await second.host.saveSettings("workspace", "linear", {
          clientId,
          clientSecret,
          webhookSecret: "second",
        });
        expect([await deliver(2, "first"), await deliver(3, "second")]).toEqual([401, 200]);
        await second.host.disconnect("workspace", "linear");
        expect(await wired.linearSource!.webhookReady!()).toBe(false);
        expect(await deliver(4, "second")).toBe(503);
      } finally {
        await second.host.stop();
        await second.intake.stop();
      }
    } finally {
      await host.stop();
      await intake.stop();
      await store.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("an old setup secret cannot authorize a delivery to the installed plugin", async () => {
    const store = await tempStore();
    const home = tempHome();
    const secretsDir = join(home, "secrets");
    const wired = await wireLinear(store.db, fakeLinear(), undefined, {
      env: { LINEAR_WEBHOOK_SECRET: "from-env" },
      paths: { home, secretsDir },
    });
    try {
      const sealed = sealSecret(secretsDir, "linear-webhook", "from-setup");
      await store.db.run((q) => writeSecretSteps(q, "linear-webhook", sealed, null));
      await wired.connectAndLink();
      expect(await wired.linearSource!.webhookReady!()).toBe(true);
      expect(await wired.deliver(1, "from-env")).toBe(401);
      expect(await wired.deliver(2, "from-setup")).toBe(401);
      expect(await wired.deliver(3)).toBe(200);
    } finally {
      await wired.host.stop();
      await wired.intake.stop();
      await store.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("LINEAR_ORGANIZATION_ID refuses every other Linear workspace", async () => {
    const store = await tempStore();
    const linear = fakeLinear();
    const { host, intake, connect } = await wireLinear(store.db, linear, undefined, {
      env: { LINEAR_ORGANIZATION_ID: "another-org" },
    });
    try {
      const signIn = await connect();
      if (!signIn.ok || signIn.kind !== "redirect")
        throw new Error("Expected a Linear authorization redirect.");
      const state = new URL(signIn.url).searchParams.get("state")!;
      const query = { state, code: "code" };
      const refused = await host.callback("linear", {
        query,
        callbackUrl: CALLBACK,
        userId: "ada",
      });
      expect(refused).toMatchObject({ ok: false, reason: "failed" });
      const message = expect.stringContaining("only connects to the Linear workspace in");
      expect(await host.list("workspace")).toMatchObject([
        { state: "disconnected", problem: message },
      ]);
    } finally {
      await host.stop();
      await intake.stop();
      await store.close();
    }
  });
});

test("the Linear source uses its own sign-in only on the private upload host", async () => {
  const linear = fakeLinear();
  const requested: string[] = [];
  const url = "https://uploads.linear.app/work/file.txt";
  const { provider } = await connected(linear, {
    fetch: async (input, init) => {
      if (String(input).startsWith("https://api.linear.app/")) return linear.fetch(input, init);
      requested.push(String(input));
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer access-1");
      expect(init?.redirect).toBe("error");
      return new Response("hello");
    },
  });
  const signal = new AbortController().signal;
  const files = provider.files!;
  expect((await files.download({ url, signal })).bytes).toEqual(new TextEncoder().encode("hello"));
  await expect(
    files.download({ url: "https://uploads.linear.app.evil.test/file.txt", signal }),
  ).rejects.toThrow("exact HTTPS");
  expect(requested).toEqual([url]);
});
