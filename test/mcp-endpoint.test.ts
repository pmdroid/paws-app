import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import {
  Client,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  type OAuthClientInformationMixed,
  type OAuthClientMetadata,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  type OAuthTokens,
} from "@modelcontextprotocol/client";
import {
  createMcpGrantSteps,
  getWorkItemSteps,
  insertMcpTokenSteps,
  mcpStartRequestSteps,
  pendingMcpStartRequestsSteps,
  listMcpGrantsSteps,
  revokeMcpGrantSteps,
  syncWorkspaceMember,
  upsertMcpClientSteps,
  type Db,
} from "../src/db";
import {
  createLiveWorkWriter,
  fakeRuntimeReader,
  fakeWorkControl,
  MCP_SCOPES,
  repositoryOf,
  RUNTIME_READ_SCOPE,
  WORK_WRITE_SCOPE,
  WORK_CONTROL_SCOPE,
  type FakeRuntimeReader,
  type WorkControl,
} from "../src/outside-requests";
import {
  createMcpEndpoint,
  isPawsToken,
  type FetchClientMetadata,
  type McpEndpoint,
} from "../src/mcp-oauth";
import { startServer } from "../src/server";
import {
  createWorkspaceAccess,
  issueWorkspaceSession,
  workspaceSessionCookie,
  WORKSPACE_COOKIE,
} from "../src/workspace";
import { ALL_ITEMS, CHECK_DETAILS, NOW, OTHER_REPO, REPO } from "./mcp-runtime-fixtures";
import { tempStore } from "./pglite";
import { LISTED_TOOLS, MCP_ADDRESS, signedInPlugins } from "./signed-in-plugins";

const ORIGIN = "https://paws.example";
const CLIENT_ID = "https://client.example/meta.json";
const REDIRECT = "http://localhost:50295/callback";
const CLIENT = { ip: "203.0.113.1" };
const START = NOW.getTime();
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const WORKSPACE = "ws";
const USER = "user-ada";
const TEAM = "team-a";
const BOTH_SCOPES = `${RUNTIME_READ_SCOPE} ${WORK_WRITE_SCOPE}`;

type Send = (request: Request) => Promise<Response>;

interface World {
  db: Db;
  close(): Promise<void>;
  endpoint: McpEndpoint;
  reader: FakeRuntimeReader;
  clock: { now: number };
  origin: string;
  cookie: string;
  csrf: string;
  metadataCalls: string[];
  send: Send;
}

type Tokens = {
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_in: number;
  scope: string;
};

async function makeWorld(
  origin = ORIGIN,
  options: { clientName?: string; redirectUris?: string[]; control?: WorkControl } = {},
): Promise<World> {
  const { db, close } = await tempStore();
  await db.run(function* (q) {
    yield* q.exec(
      q.orm
        .insert(q.t.workspace)
        .values({ id: WORKSPACE, linearOrganizationId: null, name: "Acme", createdAt: 0 }),
    );
    yield* q.exec(
      q.orm.insert(q.t.workspaceRepository).values([
        { workspaceId: WORKSPACE, repository: REPO, teamId: TEAM },
        { workspaceId: WORKSPACE, repository: OTHER_REPO, teamId: TEAM },
      ]),
    );
    yield* q.exec(
      q.orm.insert(q.t.workspaceUser).values({
        id: USER,
        githubId: 7,
        name: "Ada",
        email: "7+ada@users.noreply.github.com",
      }),
    );
    yield* q.exec(
      q.orm.insert(q.t.workspaceMember).values({
        workspaceId: WORKSPACE,
        userId: USER,
        role: "member",
        source: "invite",
        active: 1,
        checkedAt: START,
      }),
    );
    yield* q.exec(
      q.orm
        .insert(q.t.workspaceUserTeam)
        .values({ workspaceId: WORKSPACE, userId: USER, teamId: TEAM }),
    );
  });
  const { token, session } = await issueWorkspaceSession(db, {
    workspaceId: WORKSPACE,
    userId: USER,
    now: START,
  });
  const clock = { now: START };
  const metadataCalls: string[] = [];
  const fetchClientMetadata: FetchClientMetadata = async (url) => {
    metadataCalls.push(url.toString());
    return {
      client_id: url.toString(),
      client_name: options.clientName ?? "Claude Code",
      redirect_uris: options.redirectUris ?? [REDIRECT],
      token_endpoint_auth_method: "none",
    };
  };
  const reader = fakeRuntimeReader({
    items: ALL_ITEMS,
    details: CHECK_DETAILS,
    now: () => NOW,
    repositoryOf,
  });
  const endpoint = createMcpEndpoint({
    plugins: signedInPlugins(),
    store: db,
    signInPath: "/auth/github",
    origin: () => origin,
    reader,
    ...(options.control ? { control: options.control } : {}),
    registrationKey: randomBytes(32),
    now: () => clock.now,
    fetchClientMetadata,
  });
  const send: Send = async (request) =>
    (await endpoint.handle(request, CLIENT)) ?? new Response("Not found", { status: 404 });
  return {
    db,
    async close() {
      await close();
    },
    endpoint,
    reader,
    clock,
    origin,
    cookie: workspaceSessionCookie(token).split(";")[0]!,
    csrf: session.csrfToken,
    metadataCalls,
    send,
  };
}

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

function authorizeParams(
  world: World,
  challenge: string,
  overrides: Record<string, string | null> = {},
): URLSearchParams {
  const params: Record<string, string | null> = {
    response_type: "code",
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "state-1",
    scope: RUNTIME_READ_SCOPE,
    resource: `${world.origin}${MCP_ADDRESS}`,
    ...overrides,
  };
  const out = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) if (value !== null) out.set(name, value);
  return out;
}

function getAuthorize(world: World, params: URLSearchParams, signedIn = true) {
  return world.send(
    new Request(`${world.origin}/oauth/authorize?${params}`, {
      redirect: "manual",
      headers: signedIn ? { cookie: world.cookie } : {},
    }),
  );
}

function postAuthorize(
  world: World,
  params: URLSearchParams,
  extra: [string, string][] = [],
  headers: Record<string, string> = {},
) {
  const form = new URLSearchParams(params);
  if (!extra.some(([name]) => name === "csrf")) form.set("csrf", world.csrf);
  if (!extra.some(([name]) => name === "decision")) form.set("decision", "allow");
  if (!extra.some(([name]) => name === "days")) form.set("days", "30");
  if (!extra.some(([name]) => name === "access")) form.set("access", "all");
  for (const [name, value] of extra) form.append(name, value);
  return world.send(
    new Request(`${world.origin}/oauth/authorize`, {
      method: "POST",
      redirect: "manual",
      headers: {
        origin: world.origin,
        cookie: world.cookie,
        "content-type": "application/x-www-form-urlencoded",
        ...headers,
      },
      body: form.toString(),
    }),
  );
}

function postForm(world: World, path: string, form: Record<string, string>) {
  return world.send(
    new Request(`${world.origin}${path}`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form).toString(),
    }),
  );
}

function location(response: Response): URL {
  const value = response.headers.get("location");
  expect(value).not.toBeNull();
  return new URL(value!);
}

async function connect(
  world: World,
  options: {
    clientId?: string;
    redirectUri?: string;
    extra?: [string, string][];
    scope?: string;
  } = {},
): Promise<Tokens & { verifier: string; clientId: string }> {
  const clientId = options.clientId ?? CLIENT_ID;
  const redirectUri = options.redirectUri ?? REDIRECT;
  const { verifier, challenge } = pkce();
  const params = authorizeParams(world, challenge, {
    client_id: clientId,
    redirect_uri: redirectUri,
    ...(options.scope === undefined ? {} : { scope: options.scope }),
  });
  const allowed = await postAuthorize(world, params, options.extra);
  expect(allowed.status).toBe(302);
  const back = location(allowed);
  const code = back.searchParams.get("code");
  expect(code).toBeString();
  const response = await postForm(world, "/oauth/token", {
    grant_type: "authorization_code",
    code: code!,
    code_verifier: verifier,
    client_id: clientId,
    redirect_uri: redirectUri,
    resource: `${world.origin}${MCP_ADDRESS}`,
  });
  expect(response.status).toBe(200);
  return { ...((await response.json()) as Tokens), verifier, clientId };
}

const PROTOCOL = "2026-07-28";

function toolsListBody(): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/list",
    params: {
      _meta: {
        "io.modelcontextprotocol/protocolVersion": PROTOCOL,
        "io.modelcontextprotocol/clientInfo": { name: "probe", version: "0" },
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    },
  });
}

function rawMcp(
  world: World,
  token: string | null,
  init: { headers?: Record<string, string>; body?: string; url?: string } = {},
) {
  return world.send(
    new Request(init.url ?? `${world.origin}${MCP_ADDRESS}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": PROTOCOL,
        "mcp-method": "tools/list",
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
        ...init.headers,
      },
      body: init.body ?? toolsListBody(),
    }),
  );
}

async function expectServed(world: World, token: string) {
  const response = await rawMcp(world, token);
  const text = await response.text();
  expect(response.status).toBe(200);
  expect(text).toContain("list_work");
}

async function expectInvalidToken(world: World, token: string) {
  const response = await rawMcp(world, token);
  expect(response.status).toBe(401);
  expect(response.headers.get("www-authenticate")).toContain('error="invalid_token"');
  expect(await response.text()).not.toContain("list_work");
}

async function sdkClient(world: World, token: string, url = `${world.origin}${MCP_ADDRESS}`) {
  const client = new Client({ name: "paws-test", version: "0.0.1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
      fetch: (input, init) => world.send(new Request(input.toString(), init)),
    }),
  );
  return client;
}

async function onlyGrant(world: World) {
  const grants = await world.db.run((q) => listMcpGrantsSteps(q, WORKSPACE, USER, world.clock.now));
  expect(grants).toHaveLength(1);
  return grants[0]!;
}

const sha256Hex = (value: string) => createHash("sha256").update(value).digest("hex");

describe("MCP endpoint over direct requests", () => {
  let world: World;
  beforeEach(async () => {
    world = await makeWorld();
  });
  afterEach(async () => {
    await world.close();
  });

  describe("discovery metadata", () => {
    test("protected resource metadata names the plugin's address and this origin", async () => {
      for (const path of [
        `/.well-known/oauth-protected-resource${MCP_ADDRESS}`,
        "/.well-known/oauth-protected-resource",
      ]) {
        const response = await world.send(new Request(`${ORIGIN}${path}`));
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
          resource: `${ORIGIN}${MCP_ADDRESS}`,
          authorization_servers: [ORIGIN],
          scopes_supported: [RUNTIME_READ_SCOPE, WORK_WRITE_SCOPE],
          bearer_methods_supported: ["header"],
          resource_name: "Paws",
        });
      }
    });

    test("authorization server metadata offers S256, CIMD and every endpoint", async () => {
      const response = await world.send(
        new Request(`${ORIGIN}/.well-known/oauth-authorization-server`),
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        issuer: ORIGIN,
        authorization_endpoint: `${ORIGIN}/oauth/authorize`,
        token_endpoint: `${ORIGIN}/oauth/token`,
        revocation_endpoint: `${ORIGIN}/oauth/revoke`,
        registration_endpoint: `${ORIGIN}/oauth/register`,
        scopes_supported: [RUNTIME_READ_SCOPE, WORK_WRITE_SCOPE],
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        client_id_metadata_document_supported: true,
        authorization_response_iss_parameter_supported: true,
      });
    });

    test("paths the endpoint doesn't own are left to the rest of the server", async () => {
      expect(await world.endpoint.handle(new Request(`${ORIGIN}/api/overview`), CLIENT)).toBeNull();
      for (const path of ["/mcp", "/requests"])
        expect(await world.endpoint.handle(new Request(`${ORIGIN}${path}`), CLIENT)).toBeNull();
      for (const path of ["/oauth/other", `${MCP_ADDRESS}x`])
        expect((await world.send(new Request(`${ORIGIN}${path}`))).status).toBe(404);
    });
  });

  describe("bearer challenge", () => {
    test("an unknown bearer token gets 401 with a resource_metadata challenge", async () => {
      const missing = await rawMcp(world, null);
      expect(missing.status).toBe(401);
      const challenge = missing.headers.get("www-authenticate") ?? "";
      expect(challenge).toStartWith(
        `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource${MCP_ADDRESS}"`,
      );
      expect(challenge).toContain(`scope="${BOTH_SCOPES}"`);
      expect(challenge).not.toContain("error=");

      const malformed = await rawMcp(world, null, { headers: { authorization: "Bearer nope" } });
      expect(malformed.status).toBe(401);
      expect(malformed.headers.get("www-authenticate")).toContain('error="invalid_token"');

      const basic = await rawMcp(world, null, { headers: { authorization: "Basic abc" } });
      expect(basic.status).toBe(401);
      expect(basic.headers.get("www-authenticate")).toContain('error="invalid_token"');

      await expectInvalidToken(world, randomBytes(32).toString("base64url"));
      expect(world.reader.calls).toEqual([]);
    });

    test("a token without paws:runtime:read gets 403 insufficient_scope", async () => {
      const token = randomBytes(32).toString("base64url");
      await world.db.run(function* (q) {
        yield* upsertMcpClientSteps(q, {
          workspaceId: WORKSPACE,
          clientId: CLIENT_ID,
          kind: "cimd",
          name: "Claude Code",
          redirectUris: [REDIRECT],
          createdAt: START,
          metadataFetchedAt: START,
        });
        yield* createMcpGrantSteps(q, {
          address: MCP_ADDRESS,
          id: "narrow-grant",
          workspaceId: WORKSPACE,
          userId: USER,
          clientId: CLIENT_ID,
          label: "Other scope",
          scopes: ["paws:other"],
          repositories: null,
          expiresAt: START + DAY,
          now: START,
        });
        yield* insertMcpTokenSteps(q, {
          tokenHash: sha256Hex(token),
          grantId: "narrow-grant",
          kind: "access",
          expiresAt: START + MINUTE * 10,
          now: START,
        });
      });
      const response = await rawMcp(world, token);
      expect(response.status).toBe(403);
      expect(response.headers.get("www-authenticate")).toContain('error="insufficient_scope"');
      expect(world.reader.calls).toEqual([]);
    });

    test("a refresh token is not accepted as an access token", async () => {
      const tokens = await connect(world);
      await expectInvalidToken(world, tokens.refresh_token);
      await expectServed(world, tokens.access_token);
    });
  });

  describe("authorization with a Client ID Metadata Document", () => {
    test("a signed-in member sees the consent page, with the client's name escaped", async () => {
      await world.close();
      world = await makeWorld(ORIGIN, { clientName: `Claude <script>"x"</script> & co` });
      const { challenge } = pkce();
      const response = await getAuthorize(world, authorizeParams(world, challenge));
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toStartWith("text/html");
      expect(response.headers.get("x-frame-options")).toBe("DENY");
      const html = await response.text();
      expect(html).toContain("Claude &lt;script&gt;&quot;x&quot;&lt;/script&gt; &amp; co");
      expect(html).not.toContain("<script>");
      expect(html).toContain("client.example");
      expect(html).toContain(`name="csrf" value="${world.csrf}"`);
      expect(html).toContain(REPO);
      expect(html).toContain(OTHER_REPO);
      expect(world.metadataCalls).toEqual([CLIENT_ID]);
    });

    test("the consent page lets the browser send its origin with the form, and no referrer elsewhere", async () => {
      const { challenge } = pkce();
      const response = await getAuthorize(world, authorizeParams(world, challenge));
      expect(response.status).toBe(200);
      expect(response.headers.get("referrer-policy")).toBe("same-origin");
    });

    test("the consent page lets the form return to the app that asked, and nowhere else", async () => {
      const { challenge } = pkce();
      const params = authorizeParams(world, challenge);
      const response = await getAuthorize(world, params);
      expect(response.headers.get("content-security-policy")).toContain(
        `form-action 'self' ${new URL(REDIRECT).origin};`,
      );
    });

    test("GitHub sign-in returns to consent for the requesting MCP app", async () => {
      const { challenge } = pkce();
      const params = authorizeParams(world, challenge, { state: "client + state & #1" });
      const response = await getAuthorize(world, params, false);
      expect(response.status).toBe(401);
      expect(response.headers.get("location")).toBeNull();
      const html = await response.text();
      expect(html).toContain("Sign in to Paws");
      const signIn = new URL(html.match(/href="([^"]+)"/)![1]!, ORIGIN);
      expect(signIn.pathname).toBe("/auth/github");
      const access = createWorkspaceAccess({
        store: world.db,
        publicUrl: ORIGIN,
        clientId: "",
        now: () => world.clock.now,
        githubAttributionClient: { clientId: "app-client", clientSecret: "fixture-secret" },
        fetch: (async (input: string | URL | Request) => {
          const url = input instanceof Request ? input.url : String(input);
          if (url === "https://github.com/login/oauth/access_token")
            return Response.json({ access_token: "ghu_fixture", scope: "", token_type: "bearer" });
          if (url === "https://api.github.com/user")
            return Response.json({ id: 7, login: "ada", type: "User", name: "Ada" });
          throw new Error("Unexpected GitHub request");
        }) as typeof fetch,
      });
      const begun = (await access.handle(new Request(signIn.href)))!;
      expect(begun.status).toBe(303);
      const state = location(begun).searchParams.get("state");
      const callback = new URL("/auth/github/callback", ORIGIN);
      callback.search = new URLSearchParams({ state: state!, code: "fixture" }).toString();
      const loginCookie = begun.headers.get("set-cookie")!.split(";")[0]!;
      const complete = (cookie: string) =>
        access.handle(new Request(callback.href, { headers: { cookie } }));
      expect((await complete(loginCookie + "&state=changed"))?.status).toBe(400);
      const signedIn = (await complete(loginCookie))!;
      await access.stop();
      expect(signedIn.status).toBe(303);
      const target = signedIn.headers.get("location")!;
      expect(target).toBe("/oauth/authorize?" + params);
      world.cookie = signedIn.headers
        .getSetCookie()
        .find((s) => s.startsWith(WORKSPACE_COOKIE + "="))!
        .split(";")[0]!;
      const consent = await world.send(
        new Request(ORIGIN + target, { headers: { cookie: world.cookie } }),
      );
      expect(consent.status).toBe(200);
      const page = await consent.text();
      expect(page).toContain("Claude Code");
      world.csrf = page.match(/name="csrf" value="([^"]+)"/)![1]!;
      const allowed = await postAuthorize(world, params);
      expect(allowed.status).toBe(302);
      const back = location(allowed);
      expect(back.origin + back.pathname).toBe(REDIRECT);
      expect(back.searchParams.get("state")).toBe(params.get("state"));
      expect(back.searchParams.get("code")).toBeString();
    });

    test("a request too long for the login cookie can be restarted after signing in", async () => {
      const { challenge } = pkce();
      const params = authorizeParams(world, challenge, {
        client_id: "https://example.com/" + "a".repeat(3950),
      });
      const response = await getAuthorize(world, params, false);
      expect(response.status).toBe(401);
      const html = await response.text();
      expect(html).toContain('href="/auth/github"');
      expect(html).toContain("start the connection again from the app");
    });

    test("a loopback redirect on another port is accepted", async () => {
      const { challenge } = pkce();
      const response = await getAuthorize(
        world,
        authorizeParams(world, challenge, { redirect_uri: "http://localhost:61234/callback" }),
      );
      expect(response.status).toBe(200);
      const tokens = await connect(world, { redirectUri: "http://localhost:61234/callback" });
      expect(tokens.token_type).toBe("Bearer");
    });

    test("allow redirects with code, state and iss; the code buys tokens that serve the plugin", async () => {
      const { verifier, challenge } = pkce();
      const allowed = await postAuthorize(world, authorizeParams(world, challenge));
      expect(allowed.status).toBe(302);
      const back = location(allowed);
      expect(`${back.origin}${back.pathname}`).toBe(REDIRECT);
      expect(back.searchParams.get("state")).toBe("state-1");
      expect(back.searchParams.get("iss")).toBe(ORIGIN);
      const code = back.searchParams.get("code")!;
      expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);

      const response = await postForm(world, "/oauth/token", {
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        client_id: CLIENT_ID,
        redirect_uri: REDIRECT,
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const tokens = (await response.json()) as Tokens;
      expect(tokens).toMatchObject({
        token_type: "Bearer",
        expires_in: 3600,
        scope: RUNTIME_READ_SCOPE,
      });
      expect(tokens.access_token).toMatch(/^pawsat_[A-Za-z0-9_-]{49}$/);
      expect(tokens.refresh_token).toMatch(/^pawsrt_[A-Za-z0-9_-]{49}$/);
      expect(isPawsToken(tokens.access_token)).toBe(true);
      expect(isPawsToken(tokens.refresh_token)).toBe(true);

      const client = await sdkClient(world, tokens.access_token);
      try {
        const { tools } = await client.listTools();
        expect(tools.map((tool) => tool.name).sort()).toEqual(LISTED_TOOLS);
        const result = await client.callTool({ name: "get_work", arguments: { id: "PAS-2" } });
        expect(result.isError).toBeFalsy();
        expect(JSON.stringify(result.structuredContent)).toContain("PAS-2");
      } finally {
        await client.close();
      }
      const grant = await onlyGrant(world);
      expect(grant).toMatchObject({
        clientId: CLIENT_ID,
        label: "Claude Code",
        scopes: [RUNTIME_READ_SCOPE],
        repositories: null,
        expiresAt: START + 30 * DAY,
        lastUsedAt: START,
      });
    });

    test("a known client's metadata document is reused for an hour", async () => {
      await connect(world);
      await connect(world);
      expect(world.metadataCalls).toHaveLength(1);
      world.clock.now += 61 * MINUTE;
      const { challenge } = pkce();
      expect((await getAuthorize(world, authorizeParams(world, challenge))).status).toBe(200);
      expect(world.metadataCalls).toHaveLength(2);
    });

    test("Don't allow redirects back with access_denied and stores nothing", async () => {
      const { challenge } = pkce();
      const denied = await postAuthorize(world, authorizeParams(world, challenge), [
        ["decision", "deny"],
      ]);
      expect(denied.status).toBe(302);
      const back = location(denied);
      expect(back.searchParams.get("error")).toBe("access_denied");
      expect(back.searchParams.get("state")).toBe("state-1");
      expect(back.searchParams.get("code")).toBeNull();
      expect(
        await world.db.run((q) => listMcpGrantsSteps(q, WORKSPACE, USER, world.clock.now)),
      ).toEqual([]);
    });

    test("an unknown lifetime shows the consent page again", async () => {
      const { challenge } = pkce();
      const response = await postAuthorize(world, authorizeParams(world, challenge), [
        ["days", "365"],
      ]);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("Pick how long the connection lasts.");
    });
  });

  describe("authorization request checks", () => {
    test("a redirect_uri the client didn't register gets an error page, not a redirect", async () => {
      const { challenge } = pkce();
      for (const redirect of [
        "https://evil.example/callback",
        "http://localhost:50295/other",
        "http://evil.example:50295/callback",
      ]) {
        const response = await getAuthorize(
          world,
          authorizeParams(world, challenge, { redirect_uri: redirect }),
        );
        expect(response.status).toBe(400);
        expect(response.headers.get("location")).toBeNull();
        expect(await response.text()).toContain("return address doesn&#39;t match");
      }
    });

    test("an unreadable client id gets an error page, not a redirect", async () => {
      const { challenge } = pkce();
      for (const clientId of ["http://client.example/meta.json", "https://client.example/", ""]) {
        const response = await getAuthorize(
          world,
          authorizeParams(world, challenge, { client_id: clientId }),
        );
        expect(response.status).toBe(400);
        expect(response.headers.get("location")).toBeNull();
      }
    });

    test("a metadata document for another client id is refused", async () => {
      await world.close();
      world = await makeWorld(ORIGIN);
      const lying = createMcpEndpoint({
        plugins: signedInPlugins(),
        store: world.db,
        signInPath: "/auth/github",
        origin: () => ORIGIN,
        reader: world.reader,
        registrationKey: randomBytes(32),
        now: () => world.clock.now,
        fetchClientMetadata: async () => ({
          client_id: "https://other.example/meta.json",
          redirect_uris: [REDIRECT],
        }),
      });
      const { challenge } = pkce();
      const response = (await lying.handle(
        new Request(`${ORIGIN}/oauth/authorize?${authorizeParams(world, challenge)}`, {
          headers: { cookie: world.cookie },
        }),
        CLIENT,
      ))!;
      expect(response.status).toBe(400);
      expect(response.headers.get("location")).toBeNull();
    });

    test("missing PKCE goes back to the client as invalid_request", async () => {
      const { challenge } = pkce();
      for (const overrides of [
        { code_challenge: null },
        { code_challenge_method: null },
        { code_challenge_method: "plain" },
        { code_challenge: "short" },
      ] as Record<string, string | null>[]) {
        const response = await getAuthorize(world, authorizeParams(world, challenge, overrides));
        expect(response.status).toBe(302);
        const back = location(response);
        expect(`${back.origin}${back.pathname}`).toBe(REDIRECT);
        expect(back.searchParams.get("error")).toBe("invalid_request");
        expect(back.searchParams.get("state")).toBe("state-1");
        expect(back.searchParams.get("iss")).toBe(ORIGIN);
      }
    });

    test("a resource other than this endpoint gets invalid_target", async () => {
      const { challenge } = pkce();
      for (const resource of ["https://other.example/mcp", `${ORIGIN}/api`]) {
        const response = await getAuthorize(world, authorizeParams(world, challenge, { resource }));
        expect(response.status).toBe(302);
        expect(location(response).searchParams.get("error")).toBe("invalid_target");
      }
    });

    test("another scope gets invalid_scope and another response type is unsupported", async () => {
      const { challenge } = pkce();
      const scope = await getAuthorize(
        world,
        authorizeParams(world, challenge, { scope: `${BOTH_SCOPES} paws:write` }),
      );
      expect(location(scope).searchParams.get("error")).toBe("invalid_scope");
      const token = await getAuthorize(
        world,
        authorizeParams(world, challenge, { response_type: "token" }),
      );
      expect(location(token).searchParams.get("error")).toBe("unsupported_response_type");
    });

    test("the work write scope is granted only when the member ticks it on the consent page", async () => {
      const both = `${RUNTIME_READ_SCOPE} ${WORK_WRITE_SCOPE}`;
      const { challenge } = pkce();
      const asked = await getAuthorize(world, authorizeParams(world, challenge, { scope: both }));
      expect(await asked.text()).toContain('name="write"');
      const readOnly = await getAuthorize(world, authorizeParams(world, challenge));
      expect(await readOnly.text()).not.toContain('name="write"');
      expect((await connect(world, { scope: both })).scope).toBe(RUNTIME_READ_SCOPE);
      const allowed = await connect(world, { scope: both, extra: [["write", "allow"]] });
      expect(allowed.scope).toBe(both);
      const ignored = await connect(world, { extra: [["write", "allow"]] });
      expect(ignored.scope).toBe(RUNTIME_READ_SCOPE);
    });

    test("a code issued for this endpoint can't be redeemed for another resource", async () => {
      const { verifier, challenge } = pkce();
      const allowed = await postAuthorize(world, authorizeParams(world, challenge));
      const code = location(allowed).searchParams.get("code")!;
      const response = await postForm(world, "/oauth/token", {
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        client_id: CLIENT_ID,
        redirect_uri: REDIRECT,
        resource: "https://other.example/mcp",
      });
      expect(response.status).toBe(400);
      expect(((await response.json()) as { error: string }).error).toBe("invalid_grant");
    });
  });

  describe("dynamic client registration", () => {
    async function register(body: unknown) {
      return world.send(
        new Request(`${ORIGIN}/oauth/register`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
    }

    test("a registered client id works for the whole flow", async () => {
      const response = await register({
        client_name: "Codex",
        redirect_uris: [REDIRECT],
        token_endpoint_auth_method: "none",
      });
      expect(response.status).toBe(201);
      const registered = (await response.json()) as { client_id: string; client_name: string };
      expect(registered.client_id).toStartWith("paws-dcr.");
      expect(registered).toMatchObject({
        client_name: "Codex",
        redirect_uris: [REDIRECT],
        token_endpoint_auth_method: "none",
      });

      const { challenge } = pkce();
      const consent = await getAuthorize(
        world,
        authorizeParams(world, challenge, { client_id: registered.client_id }),
      );
      expect(consent.status).toBe(200);
      const html = await consent.text();
      expect(html).toContain("Let Codex read your Paws work?");
      expect(html).toContain("a dynamically registered app");

      const tokens = await connect(world, { clientId: registered.client_id });
      await expectServed(world, tokens.access_token);
      expect(world.metadataCalls).toEqual([]);
    });

    test("a tampered registered client id gets an error page, not a redirect", async () => {
      const response = await register({ client_name: "Codex", redirect_uris: [REDIRECT] });
      const { client_id: clientId } = (await response.json()) as { client_id: string };
      const [body, mac] = clientId.slice("paws-dcr.".length).split(".") as [string, string];
      const forgedBody = Buffer.from(
        JSON.stringify({ n: "Codex", r: ["https://evil.example/callback"] }),
      ).toString("base64url");
      const flipped = mac.slice(0, -1) + (mac.endsWith("A") ? "B" : "A");
      const { challenge } = pkce();
      for (const tampered of [
        `paws-dcr.${forgedBody}.${mac}`,
        `paws-dcr.${body}.${flipped}`,
        `paws-dcr.${body}`,
      ]) {
        const page = await getAuthorize(
          world,
          authorizeParams(world, challenge, {
            client_id: tampered,
            redirect_uri: "https://evil.example/callback",
          }),
        );
        expect(page.status).toBe(400);
        expect(page.headers.get("location")).toBeNull();
        expect(await page.text()).toContain("doesn&#39;t recognise this app");
      }
    });

    test("registration refuses unsafe redirects and confidential clients", async () => {
      for (const body of [
        { redirect_uris: ["http://evil.example/callback"] },
        { redirect_uris: ["https://ok.example/cb#frag"] },
        { redirect_uris: [] },
        { client_name: "x" },
      ]) {
        const response = await register(body);
        expect(response.status).toBe(400);
        expect(((await response.json()) as { error: string }).error).toBe("invalid_redirect_uri");
      }
      const confidential = await register({
        redirect_uris: [REDIRECT],
        token_endpoint_auth_method: "client_secret_basic",
      });
      expect(confidential.status).toBe(400);
      expect(((await confidential.json()) as { error: string }).error).toBe(
        "invalid_client_metadata",
      );
      const notJson = await world.send(
        new Request(`${ORIGIN}/oauth/register`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{",
        }),
      );
      expect(notJson.status).toBe(400);
      expect(((await notJson.json()) as { error: string }).error).toBe("invalid_client_metadata");
    });
  });

  describe("token endpoint", () => {
    test("a PKCE mismatch is invalid_grant", async () => {
      const { challenge } = pkce();
      const allowed = await postAuthorize(world, authorizeParams(world, challenge));
      const code = location(allowed).searchParams.get("code")!;
      const response = await postForm(world, "/oauth/token", {
        grant_type: "authorization_code",
        code,
        code_verifier: pkce().verifier,
        client_id: CLIENT_ID,
        redirect_uri: REDIRECT,
      });
      expect(response.status).toBe(400);
      expect(((await response.json()) as { error: string }).error).toBe("invalid_grant");
    });

    test("a code for another client or redirect is invalid_grant", async () => {
      for (const form of [{ client_id: "https://other.example/meta.json" }, { redirect_uri: "" }]) {
        const { verifier, challenge } = pkce();
        const allowed = await postAuthorize(world, authorizeParams(world, challenge));
        const code = location(allowed).searchParams.get("code")!;
        const response = await postForm(world, "/oauth/token", {
          grant_type: "authorization_code",
          code,
          code_verifier: verifier,
          client_id: CLIENT_ID,
          redirect_uri: REDIRECT,
          ...form,
        });
        expect(((await response.json()) as { error: string }).error).toBe("invalid_grant");
      }
    });

    test("a reused code is invalid_grant and revokes the connection", async () => {
      const { verifier, challenge } = pkce();
      const allowed = await postAuthorize(world, authorizeParams(world, challenge));
      const code = location(allowed).searchParams.get("code")!;
      const form = {
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        client_id: CLIENT_ID,
        redirect_uri: REDIRECT,
      };
      const first = await postForm(world, "/oauth/token", form);
      expect(first.status).toBe(200);
      const tokens = (await first.json()) as Tokens;
      await expectServed(world, tokens.access_token);

      const second = await postForm(world, "/oauth/token", form);
      expect(second.status).toBe(400);
      const body = (await second.json()) as { error: string; error_description: string };
      expect(body.error).toBe("invalid_grant");
      expect(body.error_description).toContain("revoked");
      await expectInvalidToken(world, tokens.access_token);
      const refreshed = await postForm(world, "/oauth/token", {
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
        client_id: CLIENT_ID,
      });
      expect(((await refreshed.json()) as { error: string }).error).toBe("invalid_grant");
      const grant = await onlyGrant(world);
      expect(grant.revokedAt).toBe(START);
    });

    test("an expired code is invalid_grant", async () => {
      const { verifier, challenge } = pkce();
      const allowed = await postAuthorize(world, authorizeParams(world, challenge));
      const code = location(allowed).searchParams.get("code")!;
      world.clock.now += 2 * MINUTE;
      const response = await postForm(world, "/oauth/token", {
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        client_id: CLIENT_ID,
        redirect_uri: REDIRECT,
      });
      expect(((await response.json()) as { error: string }).error).toBe("invalid_grant");
    });

    test("an expired access token gets 401 and a refresh rotates the refresh token", async () => {
      const tokens = await connect(world);
      await expectServed(world, tokens.access_token);
      world.clock.now += 61 * MINUTE;
      await expectInvalidToken(world, tokens.access_token);

      const response = await postForm(world, "/oauth/token", {
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
        client_id: CLIENT_ID,
      });
      expect(response.status).toBe(200);
      const next = (await response.json()) as Tokens;
      expect(next.refresh_token).not.toBe(tokens.refresh_token);
      expect(next.access_token).not.toBe(tokens.access_token);
      await expectServed(world, next.access_token);

      const again = await postForm(world, "/oauth/token", {
        grant_type: "refresh_token",
        refresh_token: next.refresh_token,
        client_id: CLIENT_ID,
      });
      expect(again.status).toBe(200);
      const third = (await again.json()) as Tokens;
      await expectServed(world, third.access_token);
    });

    test("reusing a rotated refresh token revokes the connection", async () => {
      const tokens = await connect(world);
      const rotated = await postForm(world, "/oauth/token", {
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
        client_id: CLIENT_ID,
      });
      const next = (await rotated.json()) as Tokens;
      await expectServed(world, next.access_token);

      const replay = await postForm(world, "/oauth/token", {
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
        client_id: CLIENT_ID,
      });
      expect(replay.status).toBe(400);
      expect(((await replay.json()) as { error: string }).error).toBe("invalid_grant");
      await expectInvalidToken(world, next.access_token);
      await expectInvalidToken(world, tokens.access_token);
      const later = await postForm(world, "/oauth/token", {
        grant_type: "refresh_token",
        refresh_token: next.refresh_token,
        client_id: CLIENT_ID,
      });
      expect(((await later.json()) as { error: string }).error).toBe("invalid_grant");
    });

    test("a refresh token belongs to its own client and its own resource", async () => {
      const tokens = await connect(world);
      const other = await postForm(world, "/oauth/token", {
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
        client_id: "https://other.example/meta.json",
      });
      expect(((await other.json()) as { error: string }).error).toBe("invalid_grant");
      const target = await postForm(world, "/oauth/token", {
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
        client_id: CLIENT_ID,
        resource: "https://other.example/mcp",
      });
      expect(((await target.json()) as { error: string }).error).toBe("invalid_target");
      const ok = await postForm(world, "/oauth/token", {
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
        client_id: CLIENT_ID,
      });
      expect(ok.status).toBe(200);
    });

    test("other grant types, methods and bodies are refused", async () => {
      const grant = await postForm(world, "/oauth/token", { grant_type: "client_credentials" });
      expect(((await grant.json()) as { error: string }).error).toBe("unsupported_grant_type");
      const get = await world.send(new Request(`${ORIGIN}/oauth/token`));
      expect(get.status).toBe(405);
      const json = await world.send(
        new Request(`${ORIGIN}/oauth/token`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ grant_type: "authorization_code" }),
        }),
      );
      expect(json.status).toBe(400);
    });

    test("a connection that ends caps its tokens and stops refreshes", async () => {
      const tokens = await connect(world, { extra: [["days", "7"]] });
      expect((await onlyGrant(world)).expiresAt).toBe(START + 7 * DAY);
      world.clock.now += 7 * DAY + MINUTE;
      await expectInvalidToken(world, tokens.access_token);
      const refreshed = await postForm(world, "/oauth/token", {
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
        client_id: CLIENT_ID,
      });
      expect(((await refreshed.json()) as { error: string }).error).toBe("invalid_grant");
    });
  });

  describe("revocation", () => {
    test("revoking an access token at /oauth/revoke makes it fail; the answer is always 200", async () => {
      const tokens = await connect(world);
      await expectServed(world, tokens.access_token);
      const response = await postForm(world, "/oauth/revoke", {
        token: tokens.access_token,
        client_id: CLIENT_ID,
      });
      expect(response.status).toBe(200);
      await expectInvalidToken(world, tokens.access_token);
      for (const form of [
        { token: "unknown" },
        { token: tokens.access_token },
        {},
        { token: "x".repeat(500) },
      ] as Record<string, string>[])
        expect((await postForm(world, "/oauth/revoke", form)).status).toBe(200);
    });

    test("revoking a refresh token also ends its access tokens", async () => {
      const tokens = await connect(world);
      await expectServed(world, tokens.access_token);
      await postForm(world, "/oauth/revoke", { token: tokens.refresh_token });
      await expectInvalidToken(world, tokens.access_token);
      const refreshed = await postForm(world, "/oauth/token", {
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
        client_id: CLIENT_ID,
      });
      expect(((await refreshed.json()) as { error: string }).error).toBe("invalid_grant");
    });

    test("another client can't revoke a token", async () => {
      const tokens = await connect(world);
      const response = await postForm(world, "/oauth/revoke", {
        token: tokens.access_token,
        client_id: "https://other.example/meta.json",
      });
      expect(response.status).toBe(200);
      await expectServed(world, tokens.access_token);
    });

    test("a revoked grant fails on the very next request, with warm caches", async () => {
      const tokens = await connect(world);
      const client = await sdkClient(world, tokens.access_token);
      try {
        expect((await client.listTools()).tools).toHaveLength(LISTED_TOOLS.length);
        await client.callTool({ name: "list_work", arguments: { state: "all" } });
        const grant = await onlyGrant(world);
        const revoked = await world.db.run((q) =>
          revokeMcpGrantSteps(q, {
            workspaceId: WORKSPACE,
            userId: USER,
            grantId: grant.id,
            now: world.clock.now,
            reason: "member",
          }),
        );
        expect(revoked).toBe(true);
        const calls = world.reader.calls.length;
        await expectInvalidToken(world, tokens.access_token);
        await expect(
          client.callTool({ name: "list_work", arguments: { state: "all" } }),
        ).rejects.toThrow();
        expect(world.reader.calls).toHaveLength(calls);
      } finally {
        await client.close();
      }
    });
  });

  describe("membership", () => {
    test("a member removed from the workspace fails on the next tool call", async () => {
      const tokens = await connect(world);
      await expectServed(world, tokens.access_token);
      await syncWorkspaceMember(world.db, {
        workspaceId: WORKSPACE,
        userId: USER,
        role: "member",
        active: false,
        teamIds: [TEAM],
        now: START + 1,
      });
      await expectInvalidToken(world, tokens.access_token);
    });

    test("a member added again has to connect again", async () => {
      const before = await connect(world);
      for (const active of [false, true])
        await syncWorkspaceMember(world.db, {
          workspaceId: WORKSPACE,
          userId: USER,
          role: "member",
          active,
          teamIds: [TEAM],
          now: START + 1,
        });
      await expectInvalidToken(world, before.access_token);
      const refreshed = await postForm(world, "/oauth/token", {
        grant_type: "refresh_token",
        refresh_token: before.refresh_token,
        client_id: before.clientId,
      });
      expect(refreshed.status).toBe(400);
      expect(await refreshed.json()).toMatchObject({ error: "invalid_grant" });

      const signedIn = await issueWorkspaceSession(world.db, {
        workspaceId: WORKSPACE,
        userId: USER,
        now: START,
      });
      world.cookie = workspaceSessionCookie(signedIn.token).split(";")[0]!;
      world.csrf = signedIn.session.csrfToken;
      const after = await connect(world);
      await expectServed(world, after.access_token);
      await expectInvalidToken(world, before.access_token);
    });

    test("a member who loses a team loses its repositories at once", async () => {
      const tokens = await connect(world);
      const client = await sdkClient(world, tokens.access_token);
      try {
        await client.callTool({ name: "list_work", arguments: { state: "all" } });
        expect(world.reader.calls.at(-1)?.scope.repositories).toEqual([REPO, OTHER_REPO].sort());
        await syncWorkspaceMember(world.db, {
          workspaceId: WORKSPACE,
          userId: USER,
          role: "member",
          active: true,
          teamIds: [],
          now: START + 1,
        });
        const result = await client.callTool({ name: "list_work", arguments: { state: "all" } });
        expect(world.reader.calls.at(-1)?.scope.repositories).toEqual([]);
        expect((result.structuredContent as { items: unknown[] }).items).toEqual([]);
      } finally {
        await client.close();
      }
    });
  });

  describe("repository narrowing", () => {
    test("a connection limited to one repository passes only it to the reader", async () => {
      const tokens = await connect(world, {
        extra: [
          ["access", "selected"],
          ["repository", REPO.toUpperCase()],
        ],
      });
      expect((await onlyGrant(world)).repositories).toEqual([REPO]);
      const client = await sdkClient(world, tokens.access_token);
      try {
        const result = await client.callTool({ name: "list_work", arguments: { state: "all" } });
        const ids = (result.structuredContent as { items: { id: string }[] }).items.map(
          (item) => item.id,
        );
        expect(ids).toContain("PAS-2");
        expect(ids).not.toContain("PAS-99");
        const hidden = await client.callTool({ name: "get_work", arguments: { id: "PAS-99" } });
        expect(hidden.isError).toBe(true);
      } finally {
        await client.close();
      }
      expect(world.reader.calls.length).toBeGreaterThan(0);
      expect(world.reader.calls.every((call) => call.scope.repositories.join() === REPO)).toBe(
        true,
      );
      expect(world.reader.calls[0]?.scope).toMatchObject({
        workspaceId: WORKSPACE,
        userId: USER,
        clientId: CLIENT_ID,
      });
    });

    test("every repository the member can see when access is all", async () => {
      const tokens = await connect(world);
      const client = await sdkClient(world, tokens.access_token);
      try {
        const result = await client.callTool({ name: "list_work", arguments: { state: "all" } });
        const ids = (result.structuredContent as { items: { id: string }[] }).items.map(
          (item) => item.id,
        );
        expect(ids).toContain("PAS-99");
      } finally {
        await client.close();
      }
    });

    test("a repository the member can't see, or none, shows the consent page again", async () => {
      for (const extra of [
        [
          ["access", "selected"],
          ["repository", "acme/unknown"],
        ],
        [["access", "selected"]],
      ] as [string, string][][]) {
        const { challenge } = pkce();
        const response = await postAuthorize(world, authorizeParams(world, challenge), extra);
        expect(response.status).toBe(200);
        expect(await response.text()).toContain("Pick at least one repository you can see.");
      }
      expect(
        await world.db.run((q) => listMcpGrantsSteps(q, WORKSPACE, USER, world.clock.now)),
      ).toEqual([]);
    });
  });

  describe("the work write scope", () => {
    test("a requested and ticked write scope grants both scopes", async () => {
      const { challenge } = pkce();
      const consent = await getAuthorize(
        world,
        authorizeParams(world, challenge, { scope: BOTH_SCOPES }),
      );
      const page = await consent.text();
      expect(page).toContain('name="write" value="allow">');
      expect(page).not.toContain('name="write" value="allow" checked');
      expect(page).toContain(`name="scope" value="${BOTH_SCOPES}"`);
      expect(page).toContain(`name="start_repository" value="${REPO}"`);
      const tokens = await connect(world, {
        scope: BOTH_SCOPES,
        extra: [
          ["write", "allow"],
          ["start_repository", REPO.toUpperCase()],
        ],
      });
      expect(tokens.scope).toBe(BOTH_SCOPES);
      expect(await onlyGrant(world)).toMatchObject({
        scopes: [RUNTIME_READ_SCOPE, WORK_WRITE_SCOPE],
        startRepositories: [REPO],
      });
      const client = await sdkClient(world, tokens.access_token);
      try {
        await client.callTool({ name: "get_capacity", arguments: {} });
      } finally {
        await client.close();
      }
      expect(world.reader.calls.at(-1)?.scope).toMatchObject({
        write: true,
        startRepositories: [REPO],
      });

      world.clock.now += 61 * MINUTE;
      const refreshed = await postForm(world, "/oauth/token", {
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
        client_id: CLIENT_ID,
      });
      expect(((await refreshed.json()) as Tokens).scope).toBe(BOTH_SCOPES);
    });

    test("a requested write scope that isn't ticked grants read only", async () => {
      const tokens = await connect(world, {
        scope: BOTH_SCOPES,
        extra: [["start_repository", REPO]],
      });
      expect(tokens.scope).toBe(RUNTIME_READ_SCOPE);
      expect(await onlyGrant(world)).toMatchObject({
        scopes: [RUNTIME_READ_SCOPE],
        startRepositories: [],
      });
    });

    test("a ticked write box without the requested scope grants read only", async () => {
      const { challenge } = pkce();
      expect(
        await (await getAuthorize(world, authorizeParams(world, challenge))).text(),
      ).not.toContain('name="write"');
      const tokens = await connect(world, { extra: [["write", "allow"]] });
      expect(tokens.scope).toBe(RUNTIME_READ_SCOPE);
      expect((await onlyGrant(world)).scopes).toEqual([RUNTIME_READ_SCOPE]);
    });

    test("an empty scope means read only and an unknown one is refused", async () => {
      const tokens = await connect(world, { scope: "" });
      expect(tokens.scope).toBe(RUNTIME_READ_SCOPE);
      const { challenge } = pkce();
      const refused = await getAuthorize(
        world,
        authorizeParams(world, challenge, { scope: `${WORK_WRITE_SCOPE} paws:admin` }),
      );
      expect(location(refused).searchParams.get("error")).toBe("invalid_scope");
    });

    test("starts approved in advance outside what the app can see show the consent page again", async () => {
      for (const extra of [
        [
          ["write", "allow"],
          ["start_repository", "acme/unknown"],
        ],
        [
          ["write", "allow"],
          ["access", "selected"],
          ["repository", REPO],
          ["start_repository", OTHER_REPO],
        ],
      ] as [string, string][][]) {
        const { challenge } = pkce();
        const response = await postAuthorize(
          world,
          authorizeParams(world, challenge, { scope: BOTH_SCOPES }),
          extra,
        );
        expect(response.status).toBe(200);
        expect(await response.text()).toContain(
          "Approve starts in advance only in repositories this app can see.",
        );
      }
      expect(
        await world.db.run((q) => listMcpGrantsSteps(q, WORKSPACE, USER, world.clock.now)),
      ).toEqual([]);
    });

    test("registration offers both scopes", async () => {
      const response = await world.send(
        new Request(`${ORIGIN}/oauth/register`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ client_name: "Codex", redirect_uris: [REDIRECT] }),
        }),
      );
      expect(response.status).toBe(201);
      expect(((await response.json()) as { scope: string }).scope).toBe(BOTH_SCOPES);
    });

    test("an MCP access token without a session cookie can't decide a start request", async () => {
      const tokens = await connect(world, {
        scope: BOTH_SCOPES,
        extra: [["write", "allow"]],
      });
      await expectServed(world, tokens.access_token);
      const grant = await onlyGrant(world);
      const scope = {
        workspaceId: WORKSPACE,
        userId: USER,
        grantId: grant.id,
        clientId: CLIENT_ID,
        repositories: [REPO],
        sessions: null,
        write: true,
        startRepositories: [],
      };
      const writer = createLiveWorkWriter({ store: world.db, origin: () => ORIGIN });
      const added = await writer.addWork(scope, {
        title: "Fix the count",
        brief: "It is off by one.",
        repository: REPO,
        idempotencyKey: "k1",
      });
      if ("refused" in added) throw new Error(added.message);
      await writer.startWork(scope, { id: added.id, idempotencyKey: "s1" });
      const [pending] = await world.db.run((q) => pendingMcpStartRequestsSteps(q, WORKSPACE, USER));
      expect(pending).toBeDefined();

      const reservation = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: () => new Response(),
      });
      const port = reservation.port!;
      await reservation.stop(true);
      const origin = `http://127.0.0.1:${port}`;
      const server = startServer({
        port,
        hostname: "127.0.0.1",
        db: world.db,
        webhooks: false,
        signedInRequests: signedInPlugins(),
        readRepositoryAccess: async () => true,
        workspaceAccess: createWorkspaceAccess({
          store: world.db,
          publicUrl: origin,
          clientId: "fixture",
        }),
      });
      try {
        const signIn = await fetch(`${origin}/oauth/authorize?client_id=test`);
        expect(signIn.status).toBe(401);
        expect(await signIn.text()).toContain('href="/auth/github?mcp=');
        const response = await fetch(`${origin}/api/mcp-connections/start-requests/decide`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${tokens.access_token}`,
            origin,
            "content-type": "application/json",
          },
          body: JSON.stringify({ itemId: pending!.itemId, decision: "approve" }),
        });
        expect(response.status).toBe(401);
      } finally {
        await server.stop(true);
      }
      const after = await world.db.run((q) => mcpStartRequestSteps(q, pending!.itemId));
      expect(after?.resolution).toBeNull();
      expect((await world.db.run((q) => getWorkItemSteps(q, pending!.itemId)))?.state).toBe(
        "proposed",
      );
    });
  });

  describe("origin and size checks", () => {
    test("a browser Origin that is not the Paws origin gets 403 before any tool runs", async () => {
      const tokens = await connect(world);
      const response = await rawMcp(world, tokens.access_token, {
        headers: { origin: "https://evil.example" },
      });
      expect(response.status).toBe(403);
      expect(world.reader.calls).toEqual([]);
      const same = await rawMcp(world, tokens.access_token, { headers: { origin: ORIGIN } });
      expect(same.status).toBe(200);
    });

    test("a request URL outside the configured origin gets 403 (DNS rebinding)", async () => {
      const tokens = await connect(world);
      for (const url of ["https://evil.example", "http://paws.example"].map(
        (at) => `${at}${MCP_ADDRESS}`,
      )) {
        const response = await rawMcp(world, tokens.access_token, { url });
        expect(response.status).toBe(403);
      }
      const metadata = await world.send(
        new Request("https://evil.example/.well-known/oauth-authorization-server"),
      );
      expect(metadata.status).toBe(403);
      expect(world.reader.calls).toEqual([]);
    });

    test("the consent form needs the Paws Origin and the session's CSRF token", async () => {
      const { challenge } = pkce();
      const params = authorizeParams(world, challenge);
      const wrongOrigin = await postAuthorize(world, params, [], {
        origin: "https://evil.example",
      });
      expect(wrongOrigin.status).toBe(403);
      expect(wrongOrigin.headers.get("location")).toBeNull();
      const noOrigin = await world.send(
        new Request(`${ORIGIN}/oauth/authorize`, {
          method: "POST",
          redirect: "manual",
          headers: {
            cookie: world.cookie,
            "content-type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams([...params, ["csrf", world.csrf], ["decision", "allow"]]),
        }),
      );
      expect(noOrigin.status).toBe(403);
      const wrongCsrf = await postAuthorize(world, params, [["csrf", "x".repeat(43)]]);
      expect(wrongCsrf.status).toBe(403);
      expect(wrongCsrf.headers.get("location")).toBeNull();
      expect(
        await world.db.run((q) => listMcpGrantsSteps(q, WORKSPACE, USER, world.clock.now)),
      ).toEqual([]);
    });

    test("a body over the limit gets 413; malformed JSON gets a JSON-RPC parse error", async () => {
      const tokens = await connect(world);
      const big = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "ping",
        pad: "x".repeat(70_000),
      });
      const large = await rawMcp(world, tokens.access_token, {
        body: big,
        headers: { "content-length": String(Buffer.byteLength(big)) },
      });
      expect(large.status).toBe(413);

      const malformed = await rawMcp(world, tokens.access_token, { body: "{" });
      expect(malformed.status).toBeGreaterThanOrEqual(400);
      expect(malformed.status).toBeLessThan(500);
      const text = await malformed.text();
      expect(text).toContain("-32700");
      expect(world.reader.calls).toEqual([]);
    });
  });

  describe("local mode", () => {
    test("without a configured origin the endpoint answers nothing", async () => {
      const local = createMcpEndpoint({
        plugins: signedInPlugins(),
        signInPath: "/auth/github",
        store: world.db,
        origin: () => null,
        reader: world.reader,
        registrationKey: randomBytes(32),
      });
      for (const path of [
        MCP_ADDRESS,
        "/oauth/authorize",
        "/oauth/token",
        "/.well-known/oauth-authorization-server",
        `/.well-known/oauth-protected-resource${MCP_ADDRESS}`,
      ])
        expect(await local.handle(new Request(`http://127.0.0.1:8787${path}`), CLIENT)).toBeNull();
    });
  });
});

class MemoryOAuthProvider implements OAuthClientProvider {
  readonly clientMetadataUrl = CLIENT_ID;
  readonly redirectUrl = REDIRECT;
  authorizationUrl: URL | null = null;
  private info: OAuthClientInformationMixed | undefined;
  private stored: OAuthTokens | undefined;
  private verifier = "";
  private discovery: OAuthDiscoveryState | undefined;

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: "Claude Code",
      redirect_uris: [REDIRECT],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }
  clientInformation() {
    return this.info;
  }
  saveClientInformation(info: OAuthClientInformationMixed) {
    this.info = info;
  }
  tokens() {
    return this.stored;
  }
  saveTokens(tokens: OAuthTokens) {
    this.stored = tokens;
  }
  redirectToAuthorization(url: URL) {
    this.authorizationUrl = url;
  }
  saveCodeVerifier(verifier: string) {
    this.verifier = verifier;
  }
  codeVerifier() {
    return this.verifier;
  }
  saveDiscoveryState(state: OAuthDiscoveryState) {
    this.discovery = state;
  }
  discoveryState() {
    return this.discovery;
  }
}

describe("MCP endpoint over HTTP", () => {
  let server: ReturnType<typeof Bun.serve>;
  let world: World;
  let mcpUrl: URL;

  beforeAll(async () => {
    let current: World | null = null;
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) =>
        current === null
          ? new Response("Not ready", { status: 503 })
          : ((await current.endpoint.handle(request, CLIENT)) ??
            new Response("Not found", { status: 404 })),
    });
    const origin = `http://127.0.0.1:${server.port}`;
    world = await makeWorld(origin);
    world.send = (request) => fetch(request);
    current = world;
    mcpUrl = new URL(MCP_ADDRESS, origin);
  });

  afterAll(async () => {
    await server.stop(true);
    await world.close();
  });

  test("Claude Code connects through /.well-known discovery, CIMD and PKCE S256", async () => {
    const provider = new MemoryOAuthProvider();
    const first = new Client({ name: "claude-code", version: "0.0.1" });
    const transport = new StreamableHTTPClientTransport(mcpUrl, { authProvider: provider });
    await expect(first.connect(transport)).rejects.toBeInstanceOf(UnauthorizedError);
    const authorizationUrl = provider.authorizationUrl!;
    expect(authorizationUrl).not.toBeNull();
    expect(`${authorizationUrl.origin}${authorizationUrl.pathname}`).toBe(
      `${world.origin}/oauth/authorize`,
    );
    expect(authorizationUrl.searchParams.get("client_id")).toBe(CLIENT_ID);
    expect(authorizationUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorizationUrl.searchParams.get("resource")).toBe(mcpUrl.toString());

    const consent = await getAuthorize(world, authorizationUrl.searchParams);
    expect(consent.status).toBe(200);
    expect(authorizationUrl.searchParams.get("scope")).toBe(BOTH_SCOPES);
    expect(await consent.text()).toContain("Let Claude Code use your Paws work?");
    const allowed = await postAuthorize(world, authorizationUrl.searchParams);
    expect(allowed.status).toBe(302);
    const callback = location(allowed);
    expect(callback.searchParams.get("iss")).toBe(world.origin);
    await transport.finishAuth(callback.searchParams);
    expect(provider.tokens()?.access_token).toBeString();
    await transport.close();

    const client = new Client({ name: "claude-code", version: "0.0.1" });
    await client.connect(new StreamableHTTPClientTransport(mcpUrl, { authProvider: provider }));
    try {
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name).sort()).toEqual(LISTED_TOOLS);
      const result = await client.callTool({ name: "get_capacity", arguments: {} });
      expect(result.isError).toBeFalsy();
    } finally {
      await client.close();
    }
    expect(world.metadataCalls).toContain(CLIENT_ID);
    expect((await onlyGrant(world)).scopes).toEqual([RUNTIME_READ_SCOPE]);
  });

  test("the SDK client with a bearer header lists the tools and calls one", async () => {
    const tokens = await connect(world);
    const client = new Client({ name: "paws-test", version: "0.0.1" });
    await client.connect(
      new StreamableHTTPClientTransport(mcpUrl, {
        requestInit: { headers: { authorization: `Bearer ${tokens.access_token}` } },
      }),
    );
    try {
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name).sort()).toEqual(LISTED_TOOLS);
      const result = await client.callTool({ name: "list_work", arguments: { state: "open" } });
      expect(result.isError).toBeFalsy();
    } finally {
      await client.close();
    }
  });

  test("a Host header outside the configured origin gets 403 (DNS rebinding)", async () => {
    const tokens = await connect(world);
    const response = await fetch(mcpUrl, {
      method: "POST",
      headers: {
        host: "evil.example",
        authorization: `Bearer ${tokens.access_token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: toolsListBody(),
    });
    expect(response.status).toBe(403);
  });
});

describe("MCP work control scope", () => {
  const BOTH = `${RUNTIME_READ_SCOPE} ${WORK_CONTROL_SCOPE}`;
  let world: World;
  const control = fakeWorkControl();

  beforeEach(async () => {
    control.calls.length = 0;
    world = await makeWorld(ORIGIN, { control });
  });
  afterEach(async () => {
    await world.close();
  });

  async function consent(scope: string, extra: [string, string][]) {
    const { verifier, challenge } = pkce();
    const allowed = await postAuthorize(world, authorizeParams(world, challenge, { scope }), extra);
    const code = location(allowed).searchParams.get("code")!;
    const response = await postForm(world, "/oauth/token", {
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT,
      resource: `${world.origin}${MCP_ADDRESS}`,
    });
    return (await response.json()) as Tokens;
  }

  const pauseBody = JSON.stringify({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "pause_work",
      arguments: { work_id: "PAS-1", expected_version: 1, idempotency_key: "key-00001" },
      _meta: {
        "io.modelcontextprotocol/protocolVersion": PROTOCOL,
        "io.modelcontextprotocol/clientInfo": { name: "probe", version: "0" },
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    },
  });

  test("metadata advertises the control scope and the consent page asks for it separately", async () => {
    const metadata = (await (
      await world.send(new Request(`${world.origin}/.well-known/oauth-authorization-server`))
    ).json()) as { scopes_supported: string[] };
    expect(metadata.scopes_supported).toEqual([...MCP_SCOPES]);
    expect(metadata.scopes_supported).toEqual([
      RUNTIME_READ_SCOPE,
      WORK_WRITE_SCOPE,
      WORK_CONTROL_SCOPE,
    ]);
    const page = await (
      await getAuthorize(world, authorizeParams(world, pkce().challenge, { scope: BOTH }))
    ).text();
    expect(page).toContain('name="control" value="allow"');
    const plain = await (
      await getAuthorize(world, authorizeParams(world, pkce().challenge))
    ).text();
    expect(plain).not.toContain('name="control"');
  });

  test("a read-only connection gets 403 insufficient_scope for a control tool and never gains the scope", async () => {
    const tokens = await consent(BOTH, []);
    expect(tokens.scope).toBe(RUNTIME_READ_SCOPE);
    const refused = await rawMcp(world, tokens.access_token, {
      body: pauseBody,
      headers: { "mcp-method": "tools/call", "mcp-name": "pause_work" },
    });
    expect(refused.status).toBe(403);
    expect(refused.headers.get("www-authenticate")).toContain('error="insufficient_scope"');
    expect(refused.headers.get("www-authenticate")).toContain(`scope="${BOTH}"`);
    expect(control.calls).toHaveLength(0);
    const refreshed = (await (
      await postForm(world, "/oauth/token", {
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
        client_id: CLIENT_ID,
      })
    ).json()) as Tokens;
    expect(refreshed.scope).toBe(RUNTIME_READ_SCOPE);
  });

  test("a connection the member allowed to control reaches the control tool", async () => {
    const tokens = await consent(BOTH, [["control", "allow"]]);
    expect(tokens.scope).toBe(BOTH);
    const response = await rawMcp(world, tokens.access_token, {
      body: pauseBody,
      headers: { "mcp-method": "tools/call", "mcp-name": "pause_work" },
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("requested");
    expect(control.calls.map((entry) => entry.call.action)).toEqual(["pause"]);
  });
});
