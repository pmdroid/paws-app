import { MAX_EVENT_ATTEMPTS, type IssueIntake } from "../src/issue-intake";
import { createHash, createHmac } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { sealSecret } from "../src/credentials";
import {
  beginImplementRun,
  copyLinearStateToPluginSteps,
  effectiveLinearPluginPathSteps,
  issueSourceInstallSteps,
  getWorkItemSteps,
  standaloneWorkspaceSteps,
  applyWorkItemEventSteps,
  recordSessionActivitySteps,
  setLinearPathDefaultSteps,
  setLinearPluginPathSteps,
  setSyncCursor,
  writeSecretSteps,
  type Db,
} from "../src/db";
import {
  createLinearSource,
  isLinearSource,
  linearSourceSettings,
  writeStoredToken,
  type LinearAuth,
  type LinearSourceOptions,
} from "../src/linear";
import {
  createFakeIssueSource,
  type IssueSourceContext,
  type IssueWebhookRequest,
  type JsonValue,
} from "../src/plugins";
import { startServer } from "../src/server";
import { createWorkspaceAccess, issueWorkspaceSession, WORKSPACE_COOKIE } from "../src/workspace";
import { tempHome } from "./helpers";
import { tempStore } from "./pglite";
import { waitFor } from "./wait-for";
import { wireSourceHost } from "./wire-sources";
import { saveAndStartWork } from "../src/work-start";
import { seed } from "./pglite-fixtures";

const NOW = Date.parse("2026-12-21T12:00:00.000Z");
const CALLBACK = "https://paws.example/api/sources/linear/callback";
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

function contextOf(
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

type FakeLinear = {
  fetch: typeof fetch;
  tokenRequests: URLSearchParams[];
  queries: { query: string; variables: Record<string, unknown>; token: string }[];
  revoked: string[];
  delegateId: string | null;
  delegationUnavailable: boolean;
  polledIssues: Record<string, unknown>[];
  issueSessions: Record<string, unknown>[];
  refused: Set<string>;
  refreshStatus: number;
};

function fakeLinear(childTeamAccess?: string): FakeLinear {
  let issued = 0;
  const linear: FakeLinear = {
    tokenRequests: [],
    queries: [],
    delegateId: "app-user",
    delegationUnavailable: false,
    polledIssues: [],
    issueSessions: [],
    revoked: [],
    refused: new Set(),
    refreshStatus: 200,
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
          scope: "read write",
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
              state: { type: "started" },
            },
          },
        });
      }
      if (query.includes("PawsIdentifyMember"))
        return Response.json({
          data: { viewer: { id: "member", active: true, app: false, organization: { id: "org" } } },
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
  test("the environment wins over saved settings", () => {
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
      clientId: "env-client",
      clientSecret: "env-secret",
      client: "environment",
      clientError: null,
      webhookSecret: "env-webhook",
      webhook: "environment",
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

  test("a client half set in the environment is refused with today's message", () => {
    const settings = linearSourceSettings(CONFIG, { LINEAR_CLIENT_ID: "env-client" });
    expect(settings.clientId).toBeNull();
    expect(settings.clientError).toBe(
      "The Linear client id and secret must come from one source: LINEAR_CLIENT_ID is set in the environment, but the client secret comes from Settings. Set LINEAR_CLIENT_ID and LINEAR_CLIENT_SECRET together, or remove LINEAR_CLIENT_ID to use Settings.",
    );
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
    expect(await identify.callback(context, callback)).toBe("member");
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

  test("an install with no client of its own uses the one Paws saved, read each time", async () => {
    const linear = fakeLinear();
    let saved: { clientId: string | null; clientSecret: string | null } = {
      clientId: "saved-1",
      clientSecret: "saved-secret",
    };
    const sharedClient = async () => saved;
    const source = sourceWith(linear, { sharedClient });
    const context = contextOf({});
    const request = { state: "state", callbackUrl: CALLBACK };
    const clientOf = async (from: IssueSourceContext, by = source) =>
      new URL((await by.identify!.start(from, request)).url).searchParams.get("client_id");
    const clientRow = async () =>
      (await source.provider(context).health!()).find(({ id }) => id === "linear-client");
    expect(await clientOf(context)).toBe("saved-1");
    expect(await clientRow()).toMatchObject({ ok: true });
    saved = { clientId: "saved-2", clientSecret: "saved-secret-2" };
    expect(await clientOf(context)).toBe("saved-2");
    expect(await clientOf(contextOf())).toBe("client-1");
    const half = sourceWith(linear, { sharedClient, env: { LINEAR_CLIENT_ID: "env-client" } });
    await expect(clientOf(context, half)).rejects.toThrow("OAuth client is not set");
    saved = { clientId: null, clientSecret: null };
    await expect(clientOf(context)).rejects.toThrow("OAuth client is not set");
    expect(await clientRow()).toMatchObject({ ok: false });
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

  test("an existing workspace's token is adopted with no new Linear sign-in", async () => {
    const linear = fakeLinear();
    const source = sourceWith(linear, {
      adopt: async (workspaceId) =>
        workspaceId === "workspace"
          ? {
              token: {
                accessToken: "existing",
                refreshToken: "existing-refresh",
                expiresAtMs: NOW + 3_600_000,
                scope: null,
                actor: "app",
              },
              clientId: "client-1",
            }
          : null,
    });
    const context = contextOf();
    expect(await source.start(context, { callbackUrl: CALLBACK, state: "state" })).toEqual({
      kind: "connected",
      account: { id: "org", name: "Acme" },
    });
    expect(linear.tokenRequests).toEqual([]);
    expect(linear.queries[0]!.token).toBe("existing");
  });

  const oldPath = (token: string | null): LinearAuth => ({
    hasToken: async () => token !== null,
    ensureFresh: async () => token!,
    forceRefresh: async () => token!,
  });

  test("the old path's token connects with no new Linear sign-in and is not copied", async () => {
    const linear = fakeLinear();
    const source = sourceWith(linear, { sharedAuth: () => oldPath("old-path") });
    const context = contextOf();
    expect(await source.start(context, { callbackUrl: CALLBACK, state: "state" })).toEqual({
      kind: "connected",
      account: { id: "org", name: "Acme" },
    });
    expect(linear.queries.map((query) => query.token)).toEqual(["old-path"]);
    expect(context.stored.secrets.has("token")).toBe(false);
    expect(await source.provider(context).connection()).toEqual({ connected: true });
  });

  test("an install that signed in itself never goes back to the old path's token", async () => {
    const linear = fakeLinear();
    let old: string | null = null;
    const { context, provider } = await connected(linear, { sharedAuth: () => oldPath(old) });
    old = "old-path";
    linear.queries.length = 0;
    await provider.resolveActor({ id: "linear-ada" });
    expect(linear.queries.map((query) => query.token)).toEqual(["access-1"]);
    context.stored.secrets.delete("token");
    expect(await provider.connection()).toMatchObject({ connected: false });
  });

  test("an old path's token that Linear refuses leads to a new sign-in", async () => {
    const linear = fakeLinear();
    linear.refused.add("old-path");
    const { provider } = await connected(linear, { sharedAuth: () => oldPath("old-path") });
    linear.queries.length = 0;
    await provider.resolveActor({ id: "linear-ada" });
    expect(linear.queries.map((query) => query.token)).toEqual(["access-1"]);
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
    expect(source.install("workspace")).toBeNull();
  });
});

describe("Linear source sign-in and access", () => {
  test("a Linear sign-in links its account to the member in the connected organization", async () => {
    const linear = fakeLinear();
    const { source, context } = await connected(linear);
    expect(isLinearSource(source)).toBe(true);
    expect(isLinearSource(createFakeIssueSource())).toBe(false);
    expect(
      await source.signedIn({
        workspaceId: "workspace",
        userId: "member-1",
        linearUserId: "linear-ada",
        organizationId: "another-org",
      }),
    ).toBe(false);
    expect(
      await source.signedIn({
        workspaceId: "other-workspace",
        userId: "member-1",
        linearUserId: "linear-ada",
        organizationId: "org",
      }),
    ).toBe(false);
    expect(
      await source.signedIn({
        workspaceId: "workspace",
        userId: "member-1",
        linearUserId: "linear-ada",
        organizationId: "org",
      }),
    ).toBe(true);
    expect(context.stored.links.get("linear-ada")).toBe("member-1");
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
    expect(member).toMatchObject({
      connectionChanges: [{ eventId: "delivery-member", change: "access_changed" }],
    });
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
      ["linear-workspace", true, "Acme"],
      ["linear-team", true, "ENG"],
      ["linear-webhook", true, "secret configured (settings)"],
      ["linear-webhook-delivery", true, "no sign Linear disabled the webhook"],
    ]);
    expect(rows.every((row) => row.label === row.id && row.fix === undefined)).toBe(true);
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
      ["linear-webhook", false, "LINEAR_WEBHOOK_SECRET is empty"],
      ["linear-webhook-delivery", true, "no sign Linear disabled the webhook"],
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

describe("Linear source in the source host", () => {
  test("an existing workspace upgrades with no reconnect, and its rows reach Doctor", async () => {
    const store = await tempStore();
    const linear = fakeLinear();
    let intake: IssueIntake | undefined;
    try {
      await seed(store.db, (q) =>
        q.orm
          .insert(q.t.workspace)
          .values({ id: "workspace", linearOrganizationId: "org", name: "Acme", createdAt: 1 }),
      );
      const source = sourceWith(linear, {
        adopt: async () => ({
          token: {
            accessToken: "existing",
            refreshToken: "existing-refresh",
            expiresAtMs: NOW + 3_600_000,
            scope: null,
            actor: "app",
          },
          clientId: "client-1",
        }),
      });
      const wired = await wireSourceHost(store.db, {
        issueSources: [source],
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
      expect(rows.map((row) => [row.label, row.ok, row.detail])).toEqual([
        ["linear-client", true, "OAuth client from settings"],
        ["linear", true, "viewer app-user"],
        ["linear-workspace", true, "Acme"],
        ["linear-team", true, "all teams Paws is delegated in"],
      ]);
      expect(rows.every((row) => row.fix === null)).toBe(true);

      expect(
        (await host.saveSettings("workspace", "linear", { clientId: "client-2", team: "" })).ok,
      ).toBe(true);
      const linearRow = (await host.health("workspace")).find((row) => row.label === "linear")!;
      expect(linearRow.ok).toBe(false);
      expect(linearRow.fix).toContain("connect it again");
      await host.stop();
    } finally {
      await intake?.stop();
      await store.close();
    }
  });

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
          linearOrganizationId: options.githubSignIn ? null : "org",
          name: "Acme",
          createdAt: 1,
        }),
      (q) =>
        q.orm.insert(q.t.workspaceUser).values({
          id: "ada",
          linearUserId: options.githubSignIn ? null : "linear-ada",
          githubId: options.githubSignIn ? 123 : null,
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
    if (!options.githubSignIn)
      await db.transaction((q) =>
        setLinearPluginPathSteps(q, {
          workspaceId: "workspace",
          mode: "plugin",
          changedBy: "ada",
          now: Date.now(),
        }),
      );
    const wiring = await wireSourceHost(db, {
      env: { LINEAR_WEBHOOK_SECRET: WEBHOOK_SECRET },
      linearPlugin: !options.githubSignIn,
      linearWebhooks: true,
      linearFetch: linear.fetch,
      secrets: {
        seal: (_name: string, value: string) => `sealed:${value}`,
        open: (_name: string, text: string) => text.slice("sealed:".length),
      },
      ...options,
    });
    const { clientId, clientSecret } = CONFIG;
    await wiring.host.saveSettings("workspace", "linear", { clientId, clientSecret });
    const connect = () =>
      wiring.host.connect("workspace", "linear", { userId: "ada", callbackUrl: CALLBACK });
    const signInToLinear = async () => {
      const signIn = await connect();
      if (!signIn.ok || signIn.kind !== "redirect") throw new Error("Expected a Linear sign-in.");
      const state = new URL(signIn.url).searchParams.get("state")!;
      expect(
        await wiring.host.callback("linear", {
          query: { state, code: "code" },
          callbackUrl: CALLBACK,
          userId: "ada",
        }),
      ).toMatchObject({ ok: true });
    };
    const post = async ({ headers, body }: IssueWebhookRequest, installUrl?: string) => {
      const request = new Request(installUrl ?? "https://paws.example/webhooks/linear", {
        method: "POST",
        headers,
        body: Buffer.from(body),
      });
      const response = installUrl
        ? await wiring.intakeWebhooks!.handleWebhook(installUrl.split("/").at(-1)!, request)
        : await wiring.linearPath!.route(
            request,
            async () => new Response("old path", { status: 401 }),
          );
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
            creatorId: options.githubSignIn ? "member" : "linear-ada",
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
    return { ...wiring, connect, signInToLinear, post, deliver, delegate };
  }

  test("GitHub sign-in keeps native work separate when an admin connects and disconnects Linear", async () => {
    const store = await tempStore();
    const { db } = store;
    const { host, intake, signInToLinear, delegate } = await wireLinear(
      db,
      fakeLinear(),
      undefined,
      { githubSignIn: true },
    );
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
          mode: "answer",
          idempotencyKey,
          now: Date.now(),
        });
      const native = await start("before-connect");
      if (!native.ok) throw new Error(native.refusal.message);
      const { item } = await beginImplementRun(db, native.item.id, Date.now());
      expect((await db.run((q) => effectiveLinearPluginPathSteps(q, "workspace"))).mode).toBe(
        "plugin",
      );
      await signInToLinear();
      expect(await db.run(standaloneWorkspaceSteps)).toMatchObject({
        id: "workspace",
        organizationId: null,
      });
      expect(await delegate(1)).toHaveLength(1);
      const args = ["workspace", "ada", "linear", CALLBACK] as const;
      const link = await host.identity(...args, "link");
      if (typeof link !== "string") throw new Error("Expected member redirect");
      const state = new URL(link).searchParams.get("state")!;
      expect(
        await host.identity(...args, new URLSearchParams({ state, code: "member-code" })),
      ).toBe(true);
      const [listing] = await host.list("workspace");
      expect(listing!.webhookUrl).toEndWith("/webhooks/issues/linear");
      expect(await delegate(2, listing!.webhookUrl!)).toContainEqual({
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
    const { host, intake, connect } = await wireLinear(store.db, fakeLinear(), undefined, {
      githubSignIn: true,
    });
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
    const wired = await wireLinear(db, linear, undefined, { githubSignIn: true });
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
      startLinearSession: async () => ({ id: "old", url: null }),
      linearSessionStarterFor: wired.linearSessionStarterFor,
    });
    const origin = `http://127.0.0.1:${server.port}`;
    const access = createWorkspaceAccess({
      store: db,
      publicUrl: origin,
      clientId: "fixture",
      installedOrganization: null,
    });
    ready.resolve(access);
    const post = (csrf = session.csrfToken, workspace = "workspace") =>
      fetch(origin + "/api/linear/sessions", {
        method: "POST",
        headers: {
          origin,
          "content-type": "application/json",
          "x-paws-csrf": csrf,
          "x-paws-workspace": workspace,
          cookie: `${WORKSPACE_COOKIE}=${token}`,
        },
        body: JSON.stringify({ target: "ENG-1" }),
      });
    try {
      expect((await post()).status).toBe(503);
      await wired.signInToLinear();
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
      const builtin = async () => ({ id: "old", url: null });
      try {
        expect(await wired.linearSessionStarterFor("workspace", builtin)).toBeUndefined();
        await wired.signInToLinear();
        const start = await wired.linearSessionStarterFor("workspace", builtin);
        expect(start).not.toBe(builtin);
        const id = kind === "issue" ? "ENG-1" : "thread";
        expect(await start!({ kind, id }, "https://paws.example/dashboard/")).toMatchObject({
          id: "session-1",
        });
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
        await store.db.run((q) =>
          setLinearPluginPathSteps(q, {
            workspaceId: "workspace",
            mode: "watch",
            changedBy: "ada",
            now: Date.now(),
          }),
        );
        expect(await wired.linearSessionStarterFor("workspace", builtin)).toBe(builtin);
        await expect(start!({ kind, id }, "https://paws.example/dashboard/")).rejects.toThrow();
        expect(
          linear.queries.filter((entry) => entry.query.includes("mutation StartLinearSession")),
        ).toHaveLength(1);
      } finally {
        await wired.host.stop();
        await wired.intake.stop();
        await store.close();
      }
    });

  test("a new workspace signs in to Linear and starts work from a delegated issue", async () => {
    const store = await tempStore();
    const { host, intake, signInToLinear, delegate } = await wireLinear(store.db, fakeLinear());
    try {
      await signInToLinear();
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
      const { host, intake, signInToLinear, delegate } = await wireLinear(store.db, linear);
      try {
        await signInToLinear();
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

  test("a connected Linear acknowledges a delegation and shows the Paws session", async () => {
    const store = await tempStore();
    const linear = fakeLinear();
    const wired = await wireLinear(store.db, linear);
    try {
      await wired.signInToLinear();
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
        await wired.signInToLinear();
        if (source === "mention" || source === "webhook first") {
          expect(await webhook()).toBe(200);
          expect(await states()).toEqual([]);
        }
        if (dashboard) {
          const start = await wired.linearSessionStarterFor("workspace");
          await start!({ kind: "issue", id: "ENG-1" }, "https://paws.example/dashboard/");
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
        await wired.signInToLinear();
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
      await wired.signInToLinear();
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
    const { host, intake, signInToLinear, delegate } = await wireLinear(store.db, linear);
    try {
      await signInToLinear();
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
    const { host, intake, signInToLinear, post, delegate } = await wireLinear(store.db, linear);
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
      await signInToLinear();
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
    const { host, intake, signInToLinear, post, delegate } = await wireLinear(store.db, linear);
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
      await signInToLinear();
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
        await wired.signInToLinear();
        linear.delegateId = used ? "app-user" : null;
        if (status !== "unseen") await intake.pollOnce("linear");
        await intake.drain();
        expect(await items()).toHaveLength(used ? 1 : 0);
        if (used && status !== "open")
          await store.db.transaction((q) =>
            q.exec(q.orm.update(q.t.workItem).set({ state: "cancelled" })),
          );
        now += 1000;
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
            linearPlugin: true,
            linearWebhooks: true,
            linearFetch: linear.fetch,
            now: clock,
            env: { LINEAR_WEBHOOK_SECRET: WEBHOOK_SECRET },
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

  test("a Linear sign-in lets a member with another email delegate work", async () => {
    const store = await tempStore();
    const wired = await wireLinear(store.db, fakeLinear(), "ada@home.example");
    const { host, intake, linearSource, signInToLinear, delegate } = wired;
    const signIn = {
      workspaceId: "workspace",
      userId: "ada",
      linearUserId: "linear-ada",
      organizationId: "org",
    };
    try {
      expect(await linearSource!.signedIn(signIn)).toBe(false);
      await signInToLinear();
      expect(await delegate(1)).toEqual([]);
      await Promise.all([linearSource!.signedIn(signIn), linearSource!.signedIn(signIn)]);
      expect(await delegate(2)).toEqual([{ key: "ENG-1", owner: "ada" }]);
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
    const { host, intake, signInToLinear, deliver } = wired;
    const { clientId, clientSecret } = CONFIG;
    const save = (webhookSecret: string) =>
      host.saveSettings("workspace", "linear", { clientId, clientSecret, webhookSecret });
    try {
      await signInToLinear();
      expect(await deliver(1, "first")).toBe(401);
      await save("first");
      expect(await deliver(1, "first")).toBe(200);
      const second = await wireSourceHost(store.db, {
        env: {},
        paths: { home, secretsDir: join(home, "secrets") },
        linearPlugin: true,
        linearWebhooks: true,
        linearFetch: linear.fetch,
        secrets: {
          seal: (_name, value) => "sealed:" + value,
          open: (_name, text) => text.slice("sealed:".length),
        },
      });
      try {
        await second.host.start();
        expect(await second.linearSource!.webhookSecrets()).toEqual(["first"]);
        await second.host.saveSettings("workspace", "linear", {
          clientId,
          clientSecret,
          webhookSecret: "second",
        });
        expect([await deliver(2, "first"), await deliver(3, "second")]).toEqual([401, 200]);
        await second.host.disconnect("workspace", "linear");
        expect(await wired.linearSource!.webhookSecrets()).toEqual([]);
        expect(await deliver(4, "second")).toBe(401);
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

  test("a workspace on the plugin path takes over what the setup link connected", async () => {
    const store = await tempStore();
    const home = tempHome();
    const secretsDir = join(home, "secrets");
    const token = {
      accessToken: "setup-access",
      refreshToken: "setup-refresh",
      expiresAtMs: Date.now() + 86_400_000,
      scope: null,
      actor: "app" as const,
    };
    const options = { env: {}, paths: { home, secretsDir }, linearFetch: fakeLinear().fetch };
    const start = () =>
      wireSourceHost(store.db, { ...options, linearPlugin: true, linearWebhooks: true });
    try {
      await store.db.transaction((q) =>
        setLinearPathDefaultSteps(q, { mode: "plugin", changedBy: null, now: 1 }),
      );
      await writeStoredToken(store.db, secretsDir, token);
      const sealed = sealSecret(secretsDir, "linear-webhook", WEBHOOK_SECRET);
      await store.db.run((q) => writeSecretSteps(q, "linear-webhook", sealed, null));
      await seed(store.db, (q) =>
        q.orm
          .insert(q.t.workspace)
          .values({ id: "workspace", linearOrganizationId: "org", name: "Acme", createdAt: 1 }),
      );
      const first = await start();
      await first.host.start();
      const [listing] = await first.host.list("workspace");
      expect(listing).toMatchObject({ source: "linear", state: "connected", problem: null });
      expect(await first.linearSource!.webhookSecrets()).toEqual([WEBHOOK_SECRET]);
      await waitFor(async () =>
        (await first.host.health("workspace")).some(
          (row) => row.label === "linear-workspace" && row.detail === "Acme",
        ),
      );
      await first.host.disconnect("workspace", "linear");
      await first.host.stop();
      await first.intake.stop();

      const second = await start();
      await second.host.start();
      expect(await second.host.list("workspace")).toMatchObject([{ state: "disconnected" }]);
      await second.host.stop();
      await second.intake.stop();
    } finally {
      await store.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("an installation that never chose a default moves to the plugin once, with fresh state", async () => {
    const store = await tempStore();
    const home = tempHome();
    const secretsDir = join(home, "secrets");
    const effective = (id: string) => store.db.run((q) => effectiveLinearPluginPathSteps(q, id));
    const catchUp = () =>
      store.db.run((q) =>
        q.all(
          q.orm
            .select({ value: q.t.issueSourceState.value })
            .from(q.t.issueSourceState)
            .where(eq(q.t.issueSourceState.key, "catch-up")),
        ),
      );
    const boot = async (at: number) => {
      const wired = await wireSourceHost(store.db, {
        env: {},
        paths: { home, secretsDir },
        linearFetch: fakeLinear().fetch,
        linearPlugin: true,
        linearWebhooks: true,
        now: () => at,
      });
      await wired.host.stop();
      await wired.intake.stop();
    };
    try {
      await writeStoredToken(store.db, secretsDir, {
        accessToken: "access",
        refreshToken: "refresh",
        expiresAtMs: Date.now() + 86_400_000,
        scope: null,
        actor: "app" as const,
      });
      await seed(store.db, (q) =>
        q.orm.insert(q.t.workspace).values([
          { id: "workspace", linearOrganizationId: "org", name: "Acme", createdAt: 1 },
          { id: "stays", linearOrganizationId: "org-2", name: "Stays", createdAt: 1 },
        ]),
      );
      await store.db.transaction(function* (q) {
        yield* copyLinearStateToPluginSteps(q, "workspace", 5);
        yield* setLinearPluginPathSteps(q, {
          workspaceId: "stays",
          mode: "builtin",
          changedBy: null,
          now: 1,
        });
      });
      await setSyncCursor(store.db, "linear", 700);
      await boot(1_000);
      expect(await catchUp()).toEqual([{ value: { v: "700" } }]);
      expect(await effective("workspace")).toMatchObject({
        mode: "plugin",
        override: null,
        default: { mode: "plugin", changedAt: 1_000 },
      });
      expect((await effective("stays")).mode).toBe("builtin");
      const install = await store.db.run((q) => issueSourceInstallSteps(q, "stays", "linear"));
      expect(install).toBeNull();

      await setSyncCursor(store.db, "linear", 900);
      await boot(2_000);
      expect(await catchUp()).toEqual([{ value: { v: "700" } }]);
      expect((await effective("workspace")).default.changedAt).toBe(1_000);

      await store.db.transaction((q) =>
        setLinearPathDefaultSteps(q, { mode: "builtin", changedBy: "ada", now: 3_000 }),
      );
      await boot(4_000);
      expect((await effective("workspace")).mode).toBe("builtin");
    } finally {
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
      if (!signIn.ok || signIn.kind !== "redirect") throw new Error("Expected a Linear sign-in.");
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
