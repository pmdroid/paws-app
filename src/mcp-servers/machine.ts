import { ClientCredentialsProvider } from "@modelcontextprotocol/sdk/client/auth-extensions.js";
import {
  discoverAuthorizationServerMetadata,
  discoverOAuthProtectedResourceMetadata,
  fetchToken,
} from "@modelcontextprotocol/sdk/client/auth.js";
import {
  InvalidClientError,
  InvalidGrantError,
  OAuthError,
  UnauthorizedClientError,
  UnsupportedGrantTypeError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { checkResourceAllowed } from "@modelcontextprotocol/sdk/shared/auth-utils.js";
import type { AuthorizationServerMetadata } from "@modelcontextprotocol/sdk/shared/auth.js";
import { journal } from "../journal";
import { publicFetch, type McpConnection } from "./tools";

export type McpMachineClient = { issuer: string; clientId: string; scope: string | null };

export type McpMachineReason =
  | "personal_only"
  | "no_metadata"
  | "issuer"
  | "resource"
  | "endpoint"
  | "client"
  | "audience"
  | "token"
  | "changed"
  | "unreachable";

export class McpMachineError extends Error {
  constructor(
    readonly reason: McpMachineReason,
    message: string,
  ) {
    super(message);
    this.name = "McpMachineError";
  }
}

type Discovery = { resource: string; issuer: string; metadata: AuthorizationServerMetadata };

const CLIENT_ID = /^[\x21-\x7E]{1,256}$/;
const SCOPE = /^[\x21\x23-\x5B\x5D-\x7E]+( [\x21\x23-\x5B\x5D-\x7E]+)*$/;
const DEFAULT_LIFETIME_S = 300;
const MAX_LIFETIME_S = 3600;
const SKEW_MS = 30_000;
const CLIENT_AUTH = ["client_secret_basic", "client_secret_post"];

const trimSlash = (value: string) => value.replace(/\/+$/, "");
const fail = (reason: McpMachineReason, message: string): never => {
  throw new McpMachineError(reason, message);
};

export function checkIssuer(value: unknown): string {
  const url = typeof value === "string" && URL.canParse(value) ? new URL(value) : null;
  if (
    url === null ||
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  )
    throw new Error("issuer must be an https URL without credentials, a query or a fragment.");
  return trimSlash(url.href);
}

export function checkMachineClient(body: Record<string, unknown>): McpMachineClient {
  const issuer = checkIssuer(body.issuer);
  if (typeof body.clientId !== "string" || !CLIENT_ID.test(body.clientId))
    throw new Error("clientId must be 1 to 256 printable characters without spaces.");
  const scope = body.scope ?? null;
  if (scope !== null && (typeof scope !== "string" || scope.length > 512 || !SCOPE.test(scope)))
    throw new Error("scope must be space-separated OAuth scope names.");
  return { issuer, clientId: body.clientId, scope };
}

export const machineIdentity = (client: McpMachineClient, resource: string) =>
  `client_credentials ${client.issuer} ${client.clientId} ${resource}`;

function guarded(connection: McpConnection) {
  const base = connection.fetch ?? publicFetch;
  return (url: string | URL, init?: RequestInit) =>
    base(url, { ...init, redirect: "error" }).then((response) => {
      if (response.status >= 300 && response.status < 400)
        throw new McpMachineError("endpoint", "The authorization server answered with a redirect.");
      return response;
    });
}

async function discover(
  serverUrl: string,
  client: McpMachineClient,
  connection: McpConnection,
): Promise<Discovery> {
  const fetchFn = guarded(connection);
  const server = new URL(serverUrl);
  const prm = await discoverOAuthProtectedResourceMetadata(serverUrl, {}, fetchFn).catch(
    (error: unknown) => {
      if (error instanceof McpMachineError) throw error;
      return fail(
        "no_metadata",
        "The server publishes no OAuth protected resource metadata, so it can't use a workspace client.",
      );
    },
  );
  const resource = prm.resource;
  if (
    !URL.canParse(resource) ||
    new URL(resource).origin !== server.origin ||
    !checkResourceAllowed({ requestedResource: server, configuredResource: resource })
  )
    fail("resource", "The server's protected resource metadata names another resource.");
  const listed = (prm.authorization_servers ?? []).map(trimSlash);
  if (!listed.includes(client.issuer))
    fail("issuer", "The server doesn't name the approved issuer as its authorization server.");
  const metadata = await discoverAuthorizationServerMetadata(client.issuer, { fetchFn }).catch(
    (error: unknown) => {
      if (error instanceof McpMachineError) throw error;
      return undefined;
    },
  );
  if (metadata === undefined)
    return fail("unreachable", "Paws could not read the authorization server's metadata.");
  if (trimSlash(metadata.issuer) !== client.issuer)
    fail("issuer", "The authorization server's metadata names another issuer.");
  const token = URL.canParse(metadata.token_endpoint) ? new URL(metadata.token_endpoint) : null;
  if (
    token === null ||
    token.protocol !== "https:" ||
    token.origin !== new URL(client.issuer).origin
  )
    fail("endpoint", "The token endpoint must be an https URL on the issuer's origin.");
  if (!(metadata.grant_types_supported ?? []).includes("client_credentials"))
    fail(
      "personal_only",
      "The server supports only personal sign-in, so it is unavailable for shared chat. Use a reviewed header credential under Advanced instead.",
    );
  const methods = metadata.token_endpoint_auth_methods_supported ?? ["client_secret_basic"];
  if (!methods.some((method) => CLIENT_AUTH.includes(method)))
    fail("client", "The authorization server accepts no client secret authentication.");
  return { resource, issuer: client.issuer, metadata };
}

function decodeSegment(segment: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function checkAudience(accessToken: string, discovery: Discovery): void {
  const parts = accessToken.split(".");
  if (parts.length !== 3) return;
  const header = decodeSegment(parts[0]!);
  const claims = decodeSegment(parts[1]!);
  if (header === null || typeof header.alg !== "string" || claims === null) return;
  const aud = typeof claims.aud === "string" ? [claims.aud] : claims.aud;
  const audiences = Array.isArray(aud) ? aud.filter((entry) => typeof entry === "string") : [];
  const matches = audiences.some(
    (entry) =>
      trimSlash(entry) === trimSlash(discovery.resource) ||
      (URL.canParse(entry) &&
        checkResourceAllowed({ requestedResource: discovery.resource, configuredResource: entry })),
  );
  if (!matches) fail("audience", "The access token is for another audience.");
  if (claims.iss !== undefined && trimSlash(String(claims.iss)) !== discovery.issuer)
    fail("issuer", "The access token names another issuer.");
}

async function exchange(
  discovery: Discovery,
  client: McpMachineClient,
  clientSecret: string,
  connection: McpConnection,
  now: number,
): Promise<{ accessToken: string; expiresAt: number }> {
  const provider = new ClientCredentialsProvider({
    clientId: client.clientId,
    clientSecret,
    expectedIssuer: discovery.issuer,
    clientName: "paws",
    ...(client.scope === null ? {} : { scope: client.scope }),
  });
  const tokens = await fetchToken(provider, discovery.issuer, {
    metadata: discovery.metadata,
    resource: discovery.resource,
    fetchFn: guarded(connection),
  }).catch((error: unknown) => {
    if (error instanceof McpMachineError) throw error;
    if (
      error instanceof InvalidClientError ||
      error instanceof UnauthorizedClientError ||
      error instanceof InvalidGrantError ||
      error instanceof UnsupportedGrantTypeError
    )
      return fail("client", "The authorization server refused the workspace client.");
    if (error instanceof OAuthError)
      return fail("token", "The authorization server refused the token request.");
    return fail("unreachable", "Paws could not reach the token endpoint.");
  });
  if (tokens.token_type.toLowerCase() !== "bearer")
    fail("token", "The authorization server returned a token that is not a bearer token.");
  checkAudience(tokens.access_token, discovery);
  const lifetime = Math.min(tokens.expires_in ?? DEFAULT_LIFETIME_S, MAX_LIFETIME_S);
  return { accessToken: tokens.access_token, expiresAt: now + lifetime * 1000 - SKEW_MS };
}

export type MachineTokenRequest = {
  workspaceId: string;
  serverId: string;
  serverUrl: string;
  client: McpMachineClient;
  connectionId: string;
  connectionRevision: number;
  scopedRevision: number;
  clientSecret: string;
  current: () => Promise<boolean>;
  connection: McpConnection;
  fresh?: boolean;
};

export type MachineToken = { accessToken: string; identity: string };

export type McpMachineTokens = {
  token(request: MachineTokenRequest): Promise<MachineToken>;
  forget(request: Pick<MachineTokenRequest, "workspaceId" | "serverId">): void;
};

type Held = MachineToken & { expiresAt: number };

export function openMachineTokens(options: { now?: () => number } = {}): McpMachineTokens {
  const now = options.now ?? Date.now;
  const held = new Map<string, Held>();
  const renewing = new Map<string, Promise<Held>>();
  const prefix = (workspaceId: string, serverId: string) => `${workspaceId} ${serverId} `;

  function drop(workspaceId: string, serverId: string, keep?: string) {
    for (const key of held.keys())
      if (key.startsWith(prefix(workspaceId, serverId)) && key !== keep) held.delete(key);
  }

  async function renew(key: string, request: MachineTokenRequest): Promise<Held> {
    if (!(await request.current().catch(() => false)))
      fail("changed", "The connection changed before Paws could renew its access.");
    const started = now();
    let outcome = "error";
    try {
      const discovery = await discover(request.serverUrl, request.client, request.connection);
      const token = await exchange(
        discovery,
        request.client,
        request.clientSecret,
        request.connection,
        started,
      );
      if (!(await request.current().catch(() => false)))
        fail("changed", "The connection changed while Paws renewed its access.");
      const next = { ...token, identity: machineIdentity(request.client, discovery.resource) };
      held.set(key, next);
      drop(request.workspaceId, request.serverId, key);
      outcome = "ok";
      return next;
    } catch (error) {
      if (error instanceof McpMachineError) outcome = error.reason;
      throw error;
    } finally {
      journal(`mcp.machine.renew server=${request.serverId} ms=${now() - started} ${outcome}`);
    }
  }

  return {
    async token(request) {
      const origin = new URL(request.serverUrl).origin;
      const key = [
        prefix(request.workspaceId, request.serverId).trim(),
        origin,
        request.client.issuer,
        request.client.clientId,
        request.client.scope ?? "-",
        request.connectionId,
        request.connectionRevision,
        request.scopedRevision,
      ].join(" ");
      if (request.fresh === true) drop(request.workspaceId, request.serverId);
      const cached = held.get(key);
      if (cached !== undefined && cached.expiresAt > now())
        return { accessToken: cached.accessToken, identity: cached.identity };
      held.delete(key);
      let pending = renewing.get(key);
      if (pending === undefined) {
        pending = renew(key, request).finally(() => renewing.delete(key));
        renewing.set(key, pending);
      }
      const next = await pending;
      return { accessToken: next.accessToken, identity: next.identity };
    },
    forget({ workspaceId, serverId }) {
      drop(workspaceId, serverId);
    },
  };
}

export const machineTokens = openMachineTokens();
