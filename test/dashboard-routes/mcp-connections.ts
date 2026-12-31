import { api, type RouteEntry } from "./entry";

export const MCP_CONNECTIONS_ROUTES: RouteEntry[] = [
  api("GET", "/api/mcp-connections", "canonical", "src/mcp-oauth", {
    sample: "/api/mcp-connections",
    member: 200,
  }),
  api("POST", "/api/mcp-connections/revoke", "canonical", "src/mcp-oauth", {
    sample: "/api/mcp-connections/revoke",
  }),
  api("POST", "/api/mcp-connections/start-repositories", "canonical", "src/mcp-oauth", {
    sample: "/api/mcp-connections/start-repositories",
  }),
  api("GET", "/api/mcp-connections/start-requests", "canonical", "src/mcp-oauth", {
    sample: "/api/mcp-connections/start-requests",
    member: 200,
  }),
  api("POST", "/api/mcp-connections/start-requests/decide", "canonical", "src/mcp-oauth", {
    sample: "/api/mcp-connections/start-requests/decide",
  }),
  api("GET", "/api/mcp-connections/file-requests", "canonical", "src/mcp-oauth", {
    sample: "/api/mcp-connections/file-requests",
    member: 200,
  }),
  api("POST", "/api/mcp-connections/file-requests/decide", "canonical", "src/mcp-oauth", {
    sample: "/api/mcp-connections/file-requests/decide",
  }),
  api("GET", "/api/mcp-requests", "canonical", "src/mcp-writes", {
    sample: "/api/mcp-requests",
  }),
  api("POST", "/api/mcp-requests/approve", "canonical", "src/mcp-writes", {
    sample: "/api/mcp-requests/approve",
  }),
  api("POST", "/api/mcp-requests/refuse", "canonical", "src/mcp-writes", {
    sample: "/api/mcp-requests/refuse",
  }),
  api("GET POST", "/api/mcp-pre-approvals", "canonical", "src/mcp-writes", {
    sample: "/api/mcp-pre-approvals",
  }),
  api("POST", "/api/mcp-pre-approvals/remove", "canonical", "src/mcp-writes", {
    sample: "/api/mcp-pre-approvals/remove",
  }),
];

const MCP_PUBLIC = "the MCP endpoint and its OAuth sign-in; tools need a bearer token";

export const MCP_ENDPOINT_ROUTES: RouteEntry[] = [
  api("POST", "/requests/:plugin", "canonical", "src/mcp-oauth", {
    via: null,
    unprobed: "answers only on the configured workspace origin with a bearer token",
    publicReason: MCP_PUBLIC,
  }),
  api("GET", "/.well-known/oauth-protected-resource", "canonical", "src/mcp-oauth", {
    via: null,
    unprobed: "served only on the configured workspace origin",
    publicReason: MCP_PUBLIC,
  }),
  api(
    "GET",
    "/.well-known/oauth-protected-resource/requests/:plugin",
    "canonical",
    "src/mcp-oauth",
    {
      via: null,
      unprobed: "served only on the configured workspace origin",
      publicReason: MCP_PUBLIC,
    },
  ),
  api("GET", "/.well-known/oauth-authorization-server", "canonical", "src/mcp-oauth", {
    via: null,
    unprobed: "served only on the configured workspace origin",
    publicReason: MCP_PUBLIC,
  }),
  api("GET", "/oauth/authorize", "canonical", "src/mcp-oauth", {
    unprobed: "needs a workspace session and a client's authorization request",
    publicReason: MCP_PUBLIC,
  }),
  api("POST", "/oauth/token", "canonical", "src/mcp-oauth", {
    unprobed: "needs an authorization code or refresh token",
    publicReason: MCP_PUBLIC,
  }),
  api("POST", "/oauth/revoke", "canonical", "src/mcp-oauth", {
    unprobed: "always answers 200 on the configured workspace origin",
    publicReason: MCP_PUBLIC,
  }),
  api("POST", "/oauth/register", "canonical", "src/mcp-oauth", {
    unprobed: "served only on the configured workspace origin",
    publicReason: MCP_PUBLIC,
  }),
];
