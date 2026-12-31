import { ulid } from "../core";
import {
  auditWorkspaceAccessSteps,
  consumeMcpAuthCodeSteps,
  createMcpAuthCodeSteps,
  createMcpGrantSteps,
  insertMcpTokenSteps,
  mcpClientSteps,
  mcpGrantSteps,
  memberRepositoriesSteps,
  mcpTokenSteps,
  revokeMcpTokenSteps,
  rotateMcpRefreshSteps,
  touchMcpGrantSteps,
  upsertMcpClientSteps,
  type Db,
  type McpGrantRow,
} from "../db";
import type { RequestPlugin, SignedInRequests } from "../extensions";
import {
  createMember,
  MCP_ATTACHMENT_LIMITS,
  MCP_SCOPES,
  RUNTIME_READ_SCOPE,
  type AttachmentStore,
  WORK_CONTROL_SCOPE,
  WORK_WRITE_SCOPE,
  type RuntimeReader,
  type WorkControl,
  type WorkWriter,
} from "../outside-requests";
import { createBodyReader, JsonBodyError, readBoundedJson } from "../webhook-body";
import { createRateLimiter, requestWorkspaceSession, type RateLimiter } from "../workspace";
import {
  acceptableRedirect,
  clientFromMetadata,
  fetchClientMetadataDocument,
  redirectAllowed,
  type FetchClientMetadata,
  type McpClientInfo,
} from "./clients";
import { authorizeMcpGrant } from "./grant-check";
import { consentPage, messagePage, signInPage } from "./pages";
import {
  newPawsToken,
  newSecret,
  pawsTokensIn,
  pkceMatches,
  readRegisteredClient,
  sameSecret,
  secretHash,
  signRegisteredClient,
} from "./tokens";

export const MCP_OAUTH_PATHS = {
  protectedResource: "/.well-known/oauth-protected-resource",
  authorizationServer: "/.well-known/oauth-authorization-server",
  authorize: "/oauth/authorize",
  token: "/oauth/token",
  revoke: "/oauth/revoke",
  register: "/oauth/register",
} as const;

/* Invariant: Each plugin that answers requests has its own address, and a connection is good for one of them. */
const REQUESTS_PATH = "/requests/";
export const addressOf = (name: string) => `${REQUESTS_PATH}${name}`;

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const CODE_MS = MINUTE_MS;
const ACCESS_MS = 60 * MINUTE_MS;
const REFRESH_MS = 30 * DAY_MS;
const METADATA_CACHE_MS = 60 * MINUTE_MS;
const GRANT_DAYS = new Set([7, 30, 90]);
const MCP_BODY_LIMIT = 64 * 1024;
const FORM_LIMIT = 16 * 1024;
const MAX_REDIRECTS = 5;

export interface McpEndpointOptions {
  store: Db;
  signInPath: string;
  /* Invariant: The configured https origin, or null when Paws runs without workspace sign-in. */
  origin: () => string | null;
  /* Invariant: The plugins that answer requests from outside. Paws checks the sign-in and the member first. */
  plugins: SignedInRequests;
  reader: RuntimeReader;
  files?: AttachmentStore;
  /* Invariant: Adds and starts work for connections granted the write scope. */
  writer?: WorkWriter;
  /* Invariant: Asks to pause, resume and stop work for connections granted the control scope. Without it the control scope is not offered. */
  control?: WorkControl;
  registrationKey: Buffer;
  now?: () => number;
  fetchClientMetadata?: FetchClientMetadata;
  /* Invariant: Longest one request may run before Paws answers 504. */
  callTimeoutMs?: number;
}

export interface McpEndpoint {
  handle(request: Request, client: { ip: string | null }): Promise<Response | null>;
}

type Limits = Record<
  "authorize" | "token" | "register" | "unauthenticated" | "grant" | "write",
  RateLimiter
>;

const readMcpBody = createBodyReader({
  slots: 8,
  maxBufferedBytes: 8 * MCP_ATTACHMENT_LIMITS.maxBodyBytes,
});

function declaredOver(request: Request, limit: number): boolean {
  const length = request.headers.get("content-length");
  return length !== null && (!/^\d+$/.test(length) || Number(length) > limit);
}

const noStore = { "cache-control": "no-store" };

function json(value: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return Response.json(value, { status, headers: { ...noStore, ...headers } });
}

function oauthError(error: string, description: string, status = 400): Response {
  return json({ error, error_description: description }, status);
}

function tooMany(retryAfterSeconds: number): Response {
  return json({ error: "rate_limited", error_description: "Too many requests." }, 429, {
    "retry-after": String(retryAfterSeconds),
  });
}

export function isMcpOAuthPath(path: string): boolean {
  return (
    path.startsWith(REQUESTS_PATH) ||
    path.startsWith(`${MCP_OAUTH_PATHS.protectedResource}${REQUESTS_PATH}`) ||
    (Object.values(MCP_OAUTH_PATHS) as string[]).includes(path)
  );
}

async function readForm(request: Request): Promise<URLSearchParams | null> {
  if (!(request.headers.get("content-type") ?? "").startsWith("application/x-www-form-urlencoded"))
    return null;
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > FORM_LIMIT) return null;
  const text = await request.text();
  if (Buffer.byteLength(text) > FORM_LIMIT) return null;
  return new URLSearchParams(text);
}

export function createMcpEndpoint(options: McpEndpointOptions): McpEndpoint {
  const { store } = options;
  const now = options.now ?? Date.now;
  const fetchMetadata = options.fetchClientMetadata ?? fetchClientMetadataDocument;
  const callTimeoutMs = options.callTimeoutMs ?? 15_000;
  const supportedScopes: readonly string[] = MCP_SCOPES.filter(
    (name) => name !== WORK_CONTROL_SCOPE || options.control !== undefined,
  );
  const scopeList = supportedScopes.join(" ");
  const limits: Limits = {
    authorize: createRateLimiter({ name: "mcp-authorize", limit: 60, windowMs: MINUTE_MS }, now),
    token: createRateLimiter({ name: "mcp-token", limit: 60, windowMs: MINUTE_MS }, now),
    register: createRateLimiter({ name: "mcp-register", limit: 20, windowMs: 60 * MINUTE_MS }, now),
    unauthenticated: createRateLimiter(
      { name: "mcp-unauthenticated", limit: 60, windowMs: MINUTE_MS },
      now,
    ),
    grant: createRateLimiter({ name: "mcp-grant", limit: 120, windowMs: MINUTE_MS }, now),
    write: createRateLimiter({ name: "mcp-write", limit: 30, windowMs: MINUTE_MS }, now),
  };

  const notFound = () =>
    json({ error: "not_found", error_description: "No plugin answers at this address." }, 404);

  /* Why: A client that names no address can only mean the one plugin there is. */
  function pluginAt(address: string | null) {
    const plugins = options.plugins.list();
    if (address === null) return plugins.length === 1 ? plugins[0]! : null;
    return plugins.find(({ name }) => addressOf(name) === address) ?? null;
  }

  function protectedResource(origin: string, path: string): Response {
    const plugin = pluginAt(path.slice(MCP_OAUTH_PATHS.protectedResource.length) || null);
    if (plugin === null) return notFound();
    return json(
      {
        resource: `${origin}${addressOf(plugin.name)}`,
        authorization_servers: [origin],
        scopes_supported: [...supportedScopes],
        bearer_methods_supported: ["header"],
        resource_name: "Paws",
      },
      200,
      { "cache-control": "public, max-age=300" },
    );
  }

  function authorizationServer(origin: string): Response {
    return json(
      {
        issuer: origin,
        authorization_endpoint: `${origin}${MCP_OAUTH_PATHS.authorize}`,
        token_endpoint: `${origin}${MCP_OAUTH_PATHS.token}`,
        revocation_endpoint: `${origin}${MCP_OAUTH_PATHS.revoke}`,
        registration_endpoint: `${origin}${MCP_OAUTH_PATHS.register}`,
        scopes_supported: [...supportedScopes],
        response_types_supported: ["code"],
        response_modes_supported: ["query"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        revocation_endpoint_auth_methods_supported: ["none"],
        client_id_metadata_document_supported: true,
        authorization_response_iss_parameter_supported: true,
      },
      200,
      { "cache-control": "public, max-age=300" },
    );
  }

  async function resolveClient(
    workspaceId: string,
    clientId: string,
    signal: AbortSignal,
  ): Promise<McpClientInfo | null> {
    if (clientId.length === 0 || clientId.length > 4096) return null;
    const registered = readRegisteredClient(clientId, options.registrationKey);
    if (registered !== null) return { clientId, kind: "registered", ...registered };
    if (!clientId.startsWith("https://")) return null;
    const known = await store.run((q) => mcpClientSteps(q, workspaceId, clientId));
    if (
      known?.kind === "cimd" &&
      known.metadataFetchedAt !== null &&
      known.metadataFetchedAt > now() - METADATA_CACHE_MS
    )
      return { clientId, kind: "cimd", name: known.name, redirectUris: known.redirectUris };
    return clientFromMetadata(clientId, fetchMetadata, signal);
  }

  type AuthorizeRequest = {
    clientId: string;
    redirectUri: string;
    state: string | null;
    codeChallenge: string;
    plugin: RequestPlugin;
    write: boolean;
    control: boolean;
  };

  function redirectWith(
    origin: string,
    redirectUri: string,
    params: Record<string, string | null>,
  ): Response {
    const url = new URL(redirectUri);
    for (const [name, value] of Object.entries(params))
      if (value !== null) url.searchParams.set(name, value);
    url.searchParams.set("iss", origin);
    return new Response(null, { status: 302, headers: { location: url.toString(), ...noStore } });
  }

  /* Invariant: Check an authorization request. Until the redirect URI is known to be the client's, an error is shown here; after that it goes back to the client, as OAuth asks. */
  async function readAuthorizeRequest(
    origin: string,
    workspaceId: string,
    params: URLSearchParams,
    signal: AbortSignal,
  ): Promise<{ ok: true; value: AuthorizeRequest; client: McpClientInfo } | Response> {
    const clientId = params.get("client_id") ?? "";
    const redirectUri = params.get("redirect_uri") ?? "";
    const client = await resolveClient(workspaceId, clientId, signal);
    if (client === null)
      return messagePage(
        "Paws doesn't recognise this app",
        "The app's client id could not be checked, so Paws won't connect it.",
      );
    if (!redirectAllowed(redirectUri, client.redirectUris))
      return messagePage(
        "This app's return address doesn't match",
        "The app asked Paws to send you somewhere it didn't register, so Paws won't connect it.",
      );
    const state = params.get("state");
    const fail = (error: string, description: string) =>
      redirectWith(origin, redirectUri, { error, error_description: description, state });
    if (params.get("response_type") !== "code")
      return fail("unsupported_response_type", "Only response_type=code is supported.");
    const codeChallenge = params.get("code_challenge") ?? "";
    if (
      params.get("code_challenge_method") !== "S256" ||
      !/^[A-Za-z0-9_-]{43}$/.test(codeChallenge)
    )
      return fail("invalid_request", "PKCE with S256 is required.");
    const scopes = (params.get("scope") ?? "").trim().split(/\s+/).filter(Boolean);
    if (scopes.some((name) => !supportedScopes.includes(name)))
      return fail("invalid_scope", `Only ${supportedScopes.join(" and ")} are available.`);
    const write = scopes.includes(WORK_WRITE_SCOPE);
    const control = scopes.includes(WORK_CONTROL_SCOPE);
    const resource = params.get("resource");
    const plugin =
      resource === null || resource.startsWith(`${origin}${REQUESTS_PATH}`)
        ? pluginAt(resource?.slice(origin.length) ?? null)
        : null;
    if (plugin === null)
      return fail("invalid_target", "The resource must be the address of a plugin in this Paws.");
    if (state !== null && state.length > 1024) return fail("invalid_request", "state is too long.");
    return {
      ok: true,
      value: { clientId, redirectUri, state, codeChallenge, plugin, write, control },
      client,
    };
  }

  async function authorize(request: Request, origin: string, ip: string | null) {
    const decision = limits.authorize.take(ip ?? "unknown");
    if (!decision.allowed) return tooMany(decision.retryAfterSeconds);
    if (request.method !== "GET" && request.method !== "POST")
      return messagePage("Method not allowed", "Use the link the app opened.", 405);
    const access = await requestWorkspaceSession(store, request, now());
    if (access === null) {
      const query = request.method === "GET" ? new URL(request.url).searchParams.toString() : "";
      return signInPage(options.signInPath, query);
    }
    const { principal, session } = access;
    let params: URLSearchParams;
    if (request.method === "GET") params = new URL(request.url).searchParams;
    else {
      if (request.headers.get("origin") !== origin)
        return messagePage("Request refused", "This form must be sent from Paws.", 403);
      const form = await readForm(request);
      if (form === null) return messagePage("Request refused", "The form could not be read.", 400);
      if (!sameSecret(form.get("csrf") ?? "", session.csrfToken))
        return messagePage("Request refused", "The form expired. Start again from the app.", 403);
      params = form;
    }
    const checked = await readAuthorizeRequest(
      origin,
      principal.workspaceId,
      params,
      request.signal,
    );
    if (checked instanceof Response) return checked;
    const { value, client } = checked;
    const address = addressOf(value.plugin.name);
    const repositories = await store.run((q) =>
      memberRepositoriesSteps(q, principal.workspaceId, principal.userId),
    );
    const visible = [...new Set(repositories.map((name) => name.toLowerCase()))].sort();
    const hidden = {
      response_type: "code",
      client_id: value.clientId,
      redirect_uri: value.redirectUri,
      code_challenge: value.codeChallenge,
      code_challenge_method: "S256",
      resource: `${origin}${address}`,
      scope: [
        RUNTIME_READ_SCOPE,
        ...(value.write ? [WORK_WRITE_SCOPE] : []),
        ...(value.control ? [WORK_CONTROL_SCOPE] : []),
      ].join(" "),
      ...(value.state === null ? {} : { state: value.state }),
    };
    const consent = (error?: string) =>
      consentPage({
        clientName: client.name,
        pluginLabel: value.plugin.label,
        clientHost:
          client.kind === "cimd" ? new URL(client.clientId).host : "a dynamically registered app",
        redirectUri: value.redirectUri,
        repositories: visible,
        write: value.write,
        control: value.control,
        hidden,
        csrfToken: session.csrfToken,
        ...(error === undefined ? {} : { error }),
      });
    if (request.method === "GET") return consent();

    if (params.get("decision") !== "allow")
      return redirectWith(origin, value.redirectUri, {
        error: "access_denied",
        error_description: "The member did not allow the connection.",
        state: value.state,
      });
    const days = Number(params.get("days") ?? "30");
    if (!GRANT_DAYS.has(days)) return consent("Pick how long the connection lasts.");
    let chosen: string[] | null = null;
    if (params.get("access") === "selected") {
      chosen = [...new Set(params.getAll("repository").map((name) => name.toLowerCase()))].sort();
      if (chosen.length === 0 || chosen.some((name) => !visible.includes(name)))
        return consent("Pick at least one repository you can see.");
    }
    const write = value.write && params.get("write") === "allow";
    const startRepositories = write
      ? [...new Set(params.getAll("start_repository").map((name) => name.toLowerCase()))].sort()
      : [];
    const startable = chosen ?? visible;
    if (startRepositories.some((name) => !startable.includes(name)))
      return consent("Approve starts in advance only in repositories this app can see.");
    const label = (params.get("label") ?? "").trim().slice(0, 80) || client.name;
    const at = now();
    const grantId = ulid();
    const code = newSecret();
    await store.run((q) =>
      q.transaction(function* (tx) {
        yield* upsertMcpClientSteps(tx, {
          workspaceId: principal.workspaceId,
          clientId: client.clientId,
          kind: client.kind,
          name: client.name.slice(0, 200),
          redirectUris: client.redirectUris,
          createdAt: at,
          metadataFetchedAt: client.kind === "cimd" ? at : null,
        });
        yield* createMcpGrantSteps(tx, {
          id: grantId,
          workspaceId: principal.workspaceId,
          userId: principal.userId,
          clientId: client.clientId,
          address,
          label,
          scopes: [
            RUNTIME_READ_SCOPE,
            ...(write ? [WORK_WRITE_SCOPE] : []),
            ...(value.control && params.get("control") === "allow" ? [WORK_CONTROL_SCOPE] : []),
          ],
          repositories: chosen,
          startRepositories,
          expiresAt: at + days * DAY_MS,
          now: at,
        });
        yield* createMcpAuthCodeSteps(tx, {
          codeHash: secretHash(code),
          grantId,
          redirectUri: value.redirectUri,
          codeChallenge: value.codeChallenge,
          resource: `${origin}${address}`,
          expiresAt: at + CODE_MS,
        });
        yield* auditWorkspaceAccessSteps(tx, {
          workspaceId: principal.workspaceId,
          userId: principal.userId,
          action: "mcp.connection.created",
          subject: grantId,
          now: at,
        });
      }),
    );
    return redirectWith(origin, value.redirectUri, { code, state: value.state });
  }

  async function issueTokens(grant: McpGrantRow, at: number) {
    const access = newPawsToken("access");
    const refresh = newPawsToken("refresh");
    const accessExpiresAt = Math.min(at + ACCESS_MS, grant.expiresAt);
    await store.run((q) =>
      q.transaction(function* (tx) {
        yield* insertMcpTokenSteps(tx, {
          tokenHash: secretHash(access),
          grantId: grant.id,
          kind: "access",
          expiresAt: accessExpiresAt,
          now: at,
        });
        yield* insertMcpTokenSteps(tx, {
          tokenHash: secretHash(refresh),
          grantId: grant.id,
          kind: "refresh",
          expiresAt: Math.min(at + REFRESH_MS, grant.expiresAt),
          now: at,
        });
      }),
    );
    return tokenResponse(grant, access, refresh, accessExpiresAt, at);
  }

  function tokenResponse(
    grant: McpGrantRow,
    access: string,
    refresh: string,
    accessExpiresAt: number,
    at: number,
  ) {
    return json({
      access_token: access,
      token_type: "Bearer",
      expires_in: Math.max(1, Math.floor((accessExpiresAt - at) / 1000)),
      refresh_token: refresh,
      scope: grant.scopes.filter((name) => supportedScopes.includes(name)).join(" "),
    });
  }

  async function auditReuse(grantId: string, action: string, at: number) {
    const grant = await store.run((q) => mcpGrantSteps(q, grantId));
    if (grant === null) return;
    await store.run((q) =>
      auditWorkspaceAccessSteps(q, {
        workspaceId: grant.workspaceId,
        userId: grant.userId,
        action,
        subject: grantId,
        now: at,
      }),
    );
  }

  async function token(request: Request, origin: string, ip: string | null) {
    const decision = limits.token.take(ip ?? "unknown");
    if (!decision.allowed) return tooMany(decision.retryAfterSeconds);
    if (request.method !== "POST")
      return oauthError("invalid_request", "Use POST for the token endpoint.", 405);
    const form = await readForm(request);
    if (form === null) return oauthError("invalid_request", "Send a form-encoded body.");
    const clientId = form.get("client_id") ?? "";
    const at = now();
    const grantType = form.get("grant_type");
    if (grantType === "authorization_code") {
      const code = form.get("code") ?? "";
      const verifier = form.get("code_verifier") ?? "";
      const result = await store.run((q) => consumeMcpAuthCodeSteps(q, secretHash(code), at));
      if (result.kind === "reused") {
        await auditReuse(result.grantId, "mcp.connection.code_reused", at);
        return oauthError("invalid_grant", "The code was already used; the connection is revoked.");
      }
      if (result.kind === "invalid")
        return oauthError("invalid_grant", "The code is unknown or expired.");
      const grant = await store.run((q) => mcpGrantSteps(q, result.grantId));
      if (
        grant === null ||
        grant.clientId !== clientId ||
        result.redirectUri !== (form.get("redirect_uri") ?? "") ||
        !pkceMatches(verifier, result.codeChallenge) ||
        (form.get("resource") ?? result.resource) !== result.resource
      )
        return oauthError("invalid_grant", "The code doesn't match this request.");
      return issueTokens(grant, at);
    }
    if (grantType === "refresh_token") {
      const refreshHash = secretHash(form.get("refresh_token") ?? "");
      const current = await store.run((q) => mcpTokenSteps(q, refreshHash));
      if (current === null || current.kind !== "refresh")
        return oauthError("invalid_grant", "The refresh token is unknown.");
      const grant = await store.run((q) => mcpGrantSteps(q, current.grantId));
      if (grant === null || grant.clientId !== clientId)
        return oauthError("invalid_grant", "The refresh token belongs to another app.");
      const resource = form.get("resource");
      if (resource !== null && resource !== `${origin}${grant.address}`)
        return oauthError("invalid_target", "The resource must be the one this app connected to.");
      const access = newPawsToken("access");
      const refresh = newPawsToken("refresh");
      const accessExpiresAt = Math.min(at + ACCESS_MS, grant.expiresAt);
      const rotated = await store.run((q) =>
        rotateMcpRefreshSteps(q, {
          refreshHash,
          newRefreshHash: secretHash(refresh),
          newAccessHash: secretHash(access),
          accessExpiresAt: at + ACCESS_MS,
          refreshExpiresAt: at + REFRESH_MS,
          now: at,
        }),
      );
      if (rotated.kind === "reused") {
        await auditReuse(rotated.grantId, "mcp.connection.refresh_reused", at);
        return oauthError(
          "invalid_grant",
          "The refresh token was already used; the connection is revoked.",
        );
      }
      if (rotated.kind === "invalid")
        return oauthError("invalid_grant", "The connection ended or the refresh token expired.");
      return tokenResponse(grant, access, refresh, accessExpiresAt, at);
    }
    return oauthError("unsupported_grant_type", "Use authorization_code or refresh_token.");
  }

  async function revoke(request: Request) {
    if (request.method !== "POST")
      return oauthError("invalid_request", "Use POST for revocation.", 405);
    const form = await readForm(request);
    if (form === null) return oauthError("invalid_request", "Send a form-encoded body.");
    const value = form.get("token");
    if (value !== null && value.length > 0 && value.length <= 200) {
      const hash = secretHash(value);
      const found = await store.run((q) => mcpTokenSteps(q, hash));
      const grant = found === null ? null : await store.run((q) => mcpGrantSteps(q, found.grantId));
      const clientId = form.get("client_id");
      if (found !== null && grant !== null && (clientId === null || clientId === grant.clientId))
        await store.run((q) => revokeMcpTokenSteps(q, hash, now()));
    }
    return new Response(null, { status: 200, headers: noStore });
  }

  async function register(request: Request, ip: string | null) {
    const decision = limits.register.take(ip ?? "unknown");
    if (!decision.allowed) return tooMany(decision.retryAfterSeconds);
    if (request.method !== "POST")
      return oauthError("invalid_request", "Use POST to register.", 405);
    let body: unknown;
    try {
      body = await readBoundedJson(request, 8 * 1024);
    } catch (caught) {
      if (caught instanceof JsonBodyError || caught instanceof SyntaxError)
        return oauthError("invalid_client_metadata", "Send a JSON body under 8 KiB.");
      throw caught;
    }
    const metadata = (typeof body === "object" && body !== null ? body : {}) as Record<
      string,
      unknown
    >;
    const uris = metadata.redirect_uris;
    if (
      !Array.isArray(uris) ||
      uris.length === 0 ||
      uris.length > MAX_REDIRECTS ||
      !uris.every((uri) => typeof uri === "string" && uri.length <= 2000 && acceptableRedirect(uri))
    )
      return oauthError(
        "invalid_redirect_uri",
        "Give one to five https or loopback redirect URIs.",
      );
    const method = metadata.token_endpoint_auth_method;
    if (method !== undefined && method !== "none")
      return oauthError("invalid_client_metadata", "Only public clients are supported.");
    const name =
      typeof metadata.client_name === "string" && metadata.client_name.trim() !== ""
        ? metadata.client_name.trim().slice(0, 100)
        : "MCP client";
    const redirectUris = uris as string[];
    const clientId = signRegisteredClient({ name, redirectUris }, options.registrationKey);
    return json(
      {
        client_id: clientId,
        client_id_issued_at: Math.floor(now() / 1000),
        client_name: name,
        redirect_uris: redirectUris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        scope: scopeList,
      },
      201,
    );
  }

  function challenge(
    resource: Readonly<{ origin: string; address: string }>,
    status: 401 | 403,
    error?: string,
    description?: string,
    scope = scopeList,
  ) {
    const parts = [
      `resource_metadata="${resource.origin}${MCP_OAUTH_PATHS.protectedResource}${resource.address}"`,
      `scope="${scope}"`,
      ...(error === undefined ? [] : [`error="${error}"`]),
      ...(description === undefined ? [] : [`error_description="${description}"`]),
    ];
    return json({ error: error ?? "unauthorized", error_description: description ?? "" }, status, {
      "www-authenticate": `Bearer ${parts.join(", ")}`,
    });
  }

  /* Security: Every check runs before the plugin is called, and the plugin gets the member's work through Paws, never the token. */
  async function signedIn(request: Request, origin: string, ip: string | null) {
    const address = new URL(request.url).pathname;
    const plugin = pluginAt(address);
    if (plugin === null) return notFound();
    const resource = { origin, address };
    const sentOrigin = request.headers.get("origin");
    if (sentOrigin !== null && sentOrigin !== origin)
      return json({ error: "forbidden", error_description: "Origin not allowed." }, 403);
    const tooLarge = () =>
      json({ error: "too_large", error_description: "The request is too large." }, 413);
    if (declaredOver(request, MCP_ATTACHMENT_LIMITS.maxBodyBytes)) return tooLarge();
    const header = request.headers.get("authorization") ?? "";
    const match = /^Bearer ([A-Za-z0-9_-]{43}|paws(?:at|rt)_[A-Za-z0-9_-]{49})$/.exec(header);
    const unauthenticated = (description: string, error?: string) => {
      limits.unauthenticated.record(ip ?? "unknown");
      return challenge(resource, 401, error, description);
    };
    const blocked = limits.unauthenticated.check(ip ?? "unknown");
    if (!blocked.allowed) return tooMany(blocked.retryAfterSeconds);
    if (match === null)
      return unauthenticated(
        header === "" ? "Connect this app to Paws." : "The token is malformed.",
        header === "" ? undefined : "invalid_token",
      );
    const at = now();
    const found = await store.run((q) => mcpTokenSteps(q, secretHash(match[1]!)));
    if (
      found === null ||
      found.kind !== "access" ||
      found.revokedAt !== null ||
      found.expiresAt <= at
    )
      return unauthenticated("The token is unknown, expired or revoked.", "invalid_token");
    const decision = await authorizeMcpGrant(store, found.grantId, at, address);
    if (!decision.ok) {
      if (decision.reason === "insufficient_scope")
        return challenge(
          resource,
          403,
          "insufficient_scope",
          "This connection can't read runtime state.",
        );
      return unauthenticated("The connection ended or no longer has access.", "invalid_token");
    }
    const grantLimit = limits.grant.take(decision.scope.grantId);
    if (!grantLimit.allowed) return tooMany(grantLimit.retryAfterSeconds);
    await store.run((q) => touchMcpGrantSteps(q, decision.scope.grantId, at));
    const write = decision.scope.write === true;
    const bodyLimit = write ? MCP_ATTACHMENT_LIMITS.maxBodyBytes : MCP_BODY_LIMIT;
    if (declaredOver(request, bodyLimit)) return tooLarge();
    let body: Uint8Array<ArrayBuffer> | undefined;
    if (request.body !== null) {
      const read = await readMcpBody(request, bodyLimit, callTimeoutMs);
      if (read instanceof Response)
        return read.status === 413
          ? tooLarge()
          : json({ error: "unreadable", error_description: "The request could not be read." }, 400);
      body = new Uint8Array(read);
    }
    const member = createMember(decision.scope, {
      reader: options.reader,
      ...(options.writer === undefined ? {} : { writer: options.writer }),
      ...(options.control === undefined ? {} : { control: options.control }),
      ...(options.files === undefined
        ? {}
        : {
            attachments: { store: options.files, origin: options.origin, secretsIn: pawsTokensIn },
          }),
      takeWrite: (grantId) => limits.write.take(grantId),
      now: () => new Date(now()),
    });
    const answer = await options.plugins.answer(
      { workspaceId: decision.scope.workspaceId, name: plugin.name, member },
      new Request(request.url, {
        method: request.method,
        headers: request.headers,
        ...(body === undefined ? {} : { body }),
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(callTimeoutMs)]),
      }),
    );
    if (answer === null) return notFound();
    if (answer instanceof Response) return answer;
    return challenge(
      resource,
      403,
      "insufficient_scope",
      "This connection can't pause, resume or stop work.",
      `${RUNTIME_READ_SCOPE} ${WORK_CONTROL_SCOPE}`,
    );
  }

  return {
    async handle(request, client) {
      const url = new URL(request.url);
      if (!isMcpOAuthPath(url.pathname)) return null;
      const origin = options.origin();
      if (origin === null) return null;
      if (url.origin !== origin)
        return json({ error: "forbidden", error_description: "Use the configured origin." }, 403);
      const path = url.pathname;
      if (path.startsWith(REQUESTS_PATH)) return signedIn(request, origin, client.ip);
      if (request.method === "OPTIONS") return new Response(null, { status: 204 });
      if (path === MCP_OAUTH_PATHS.authorizationServer) return authorizationServer(origin);
      if (path.startsWith(MCP_OAUTH_PATHS.protectedResource))
        return protectedResource(origin, path);
      if (path === MCP_OAUTH_PATHS.authorize) return authorize(request, origin, client.ip);
      if (path === MCP_OAUTH_PATHS.token) return token(request, origin, client.ip);
      if (path === MCP_OAUTH_PATHS.revoke) return revoke(request);
      if (path === MCP_OAUTH_PATHS.register) return register(request, client.ip);
      return null;
    },
  };
}
