import { expect, test } from "bun:test";
import type { z } from "zod";
import type { McpFileWriteRow, McpStartRequestRow, McpPreApprovalRow } from "../src/db";
import { send } from "../src/http-contract";
import { connectionContracts, type McpConnectionView } from "../src/mcp-oauth";
import { writeContracts, type McpRequestView } from "../src/mcp-writes";

const routes = {
  ...writeContracts,
  connections: connectionContracts.list,
  revoke: connectionContracts.revoke,
  repositories: connectionContracts.repositories,
  starts: connectionContracts.starts,
  decideStart: connectionContracts.decideStart,
  files: connectionContracts.files,
  decideFile: connectionContracts.decideFile,
};
type Start = Pick<McpStartRequestRow, "itemId" | "version"> & {
  connectionId: string;
  requestedAt: string;
};
type FileRequest = Pick<
  McpFileWriteRow,
  "id" | "itemId" | "action" | "fileId" | "mediaType" | "sizeBytes"
> & { untrustedName: string | null; connectionId: string; requestedAt: string };
type Expected = {
  connections: {
    connections: McpConnectionView[];
    plugins: { address: string; label: string; state: "running" | "off" | "settings_missing" }[];
  };
  revoke: { revoked: true };
  repositories: { startRepositories: string[] };
  starts: { startRequests: Start[] };
  decideStart: { id: string; state: string; resolution: McpStartRequestRow["resolution"] };
  files: { fileRequests: FileRequest[] };
  decideFile: Pick<McpFileWriteRow, "id" | "status">;
  requests: { requests: McpRequestView[] };
  approve: { request: McpRequestView };
  refuse: { request: McpRequestView };
  list: { preApprovals: McpPreApprovalRow[] };
  add: { preApprovals: McpPreApprovalRow[] };
  remove: { removed: true };
};
type Matches<Actual extends Expected> = Actual;
export type McpReplies = Matches<{
  [Name in keyof typeof routes]: z.infer<(typeof routes)[Name]["responses"][200]>;
}>;
const at = "2026-01-01T00:00:00Z";
const repository = "acme/repo";
const request: McpRequestView = {
  receiptId: "receipt",
  grantId: "grant",
  status: "applied",
  reason: "ok",
  action: "pause",
  workId: "work",
  target: { repository, state: "running", version: 2, runId: "run" },
  effects: ["pause"],
  preApproved: true,
  requestedAt: at,
  decidedAt: at,
};
const connection: McpConnectionView = {
  id: "grant",
  address: "/requests/mcp-access",
  label: "Agent",
  client: "test",
  scopes: ["read"],
  repositories: [repository],
  startRepositories: [repository],
  startableRepositories: [repository],
  createdAt: at,
  expiresAt: at,
  lastUsedAt: at,
  revokedAt: at,
  state: "revoked",
};
const start = { itemId: "item", connectionId: "grant", requestedAt: at };
const preApprovals: McpPreApprovalRow[] = [{ repository, action: "pause", createdAt: 1 }];
const examples = {
  connections: {
    connections: [connection],
    plugins: [{ address: "/requests/mcp-access", label: "MCP access", state: "running" as const }],
  },
  revoke: { revoked: true },
  repositories: { startRepositories: [repository] },
  starts: { startRequests: [{ ...start, version: 1 }] },
  decideStart: { id: "item", state: "running", resolution: "approved" },
  files: {
    fileRequests: [
      {
        ...start,
        id: "id",
        action: "add",
        fileId: "file",
        untrustedName: "doc",
        mediaType: "text/plain",
        sizeBytes: 12,
      },
    ],
  },
  decideFile: { id: "id", status: "applied" },
  requests: { requests: [request] },
  approve: { request },
  refuse: { request },
  list: { preApprovals },
  add: { preApprovals },
  remove: { removed: true },
} satisfies Expected;
for (const name of Object.keys(routes) as (keyof Expected)[]) {
  test(`MCP ${name} retains all response fields`, async () => {
    expect(await send(routes[name], 200, examples[name]).json()).toEqual(examples[name]);
  });
}
test("an already decided request keeps its receipt", async () => {
  expect(await send(routes.approve, 409, { request }).json()).toEqual({ request });
});
