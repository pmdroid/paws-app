import { z } from "zod";
import { MCP_FILE_WRITE_STATUSES, MCP_START_RESOLUTIONS } from "../db";
import { route, errorBody, type RouteContract } from "../http-contract";

const RevokeBody = z.object({ id: z.string().min(1).max(64) }).strict();
const StartRepositoriesBody = z
  .object({
    id: z.string().min(1).max(64),
    startRepositories: z.array(z.string().min(1).max(200)).max(500),
  })
  .strict();
const DecideFileBody = z
  .object({ id: z.string().min(1).max(64), decision: z.enum(["approve", "refuse"]) })
  .strict();
const DecideStartBody = z
  .object({
    itemId: z.string().min(1).max(64),
    connectionId: z.string().min(1).max(64),
    version: z.number().int().nonnegative(),
    requestedAt: z.iso.datetime(),
    decision: z.enum(["approve", "refuse"]),
  })
  .strict();

const connection = z.object({
  id: z.string(),
  address: z.string(),
  label: z.string(),
  client: z.string().nullable(),
  scopes: z.array(z.string()),
  repositories: z.array(z.string()).nullable(),
  startRepositories: z.array(z.string()),
  startableRepositories: z.array(z.string()),
  createdAt: z.string(),
  expiresAt: z.string(),
  lastUsedAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
  state: z.enum(["active", "expired", "revoked"]),
});
const plugin = z.object({
  address: z.string(),
  label: z.string(),
  state: z.enum(["running", "off", "settings_missing"]),
});
const file = z.object({
  id: z.string(),
  itemId: z.string(),
  connectionId: z.string(),
  action: z.enum(["add", "delete"]),
  fileId: z.string().nullable(),
  untrustedName: z.string().nullable(),
  mediaType: z.string().nullable(),
  sizeBytes: z.number().nullable(),
  requestedAt: z.string(),
});
const read = { 405: errorBody };
const errors = { ...read, 400: errorBody, 404: errorBody, 413: errorBody, 415: errorBody };
const decisions = { ...errors, 403: errorBody, 409: errorBody, 503: errorBody };
const path = "/api/mcp-connections";
const starts = DecideStartBody.omit({ decision: true });
const resolution = z.object({
  id: z.string(),
  state: z.string(),
  resolution: z.enum(MCP_START_RESOLUTIONS).nullable(),
  /* Invariant: What the agent waits for after an approved start. */
  waits: z.string().optional(),
});
const fileStatus = z.object({
  id: z.string(),
  status: z.enum(MCP_FILE_WRITE_STATUSES),
});
export const connectionContracts = {
  list: route({
    method: "GET",
    path,
    summary: "List MCP connections",
    responses: {
      200: z.object({ connections: z.array(connection), plugins: z.array(plugin) }),
      ...read,
    },
  }),
  revoke: route({
    method: "POST",
    path: "/api/mcp-connections/revoke",
    summary: "Revoke a connection",
    request: RevokeBody,
    responses: { 200: z.object({ revoked: z.literal(true) }), ...errors },
  }),
  repositories: route({
    method: "POST",
    path: "/api/mcp-connections/start-repositories",
    summary: "Approve starts in selected repositories",
    request: StartRepositoriesBody,
    responses: {
      200: z.object({ startRepositories: z.array(z.string()) }),
      ...errors,
      409: errorBody,
    },
  }),
  starts: route({
    method: "GET",
    path: "/api/mcp-connections/start-requests",
    summary: "List pending starts",
    responses: { 200: z.object({ startRequests: z.array(starts) }), ...read },
  }),
  decideStart: route({
    method: "POST",
    path: "/api/mcp-connections/start-requests/decide",
    summary: "Approve or refuse a start",
    request: DecideStartBody,
    responses: { 200: resolution, ...decisions },
  }),
  files: route({
    method: "GET",
    path: "/api/mcp-connections/file-requests",
    summary: "List pending file writes",
    responses: { 200: z.object({ fileRequests: z.array(file) }), ...read },
  }),
  decideFile: route({
    method: "POST",
    path: "/api/mcp-connections/file-requests/decide",
    summary: "Approve or refuse a file write",
    request: DecideFileBody,
    responses: { 200: fileStatus, ...decisions },
  }),
};
export const HTTP_CONTRACTS: readonly RouteContract[] = Object.values(connectionContracts);
