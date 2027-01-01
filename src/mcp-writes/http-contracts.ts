import { z } from "zod";
import { WorkControlReceiptSchema } from "../outside-requests";
import { route, errorBody, type RouteContract } from "../http-contract";

const DecisionBody = z.object({ id: z.string().min(1).max(64) }).strict();
const PreApprovalBody = z
  .object({
    action: z.enum(["pause", "resume", "stop"]),
    repository: z
      .string()
      .max(200)
      .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
  })
  .strict();

const request = WorkControlReceiptSchema.extend({ grantId: z.string() });
const preApprovals = z.object({
  preApprovals: z.array(
    z.object({
      action: PreApprovalBody.shape.action,
      repository: z.string(),
      createdAt: z.number(),
    }),
  ),
});
const unavailable = { 404: errorBody, 405: errorBody };
const errors = { ...unavailable, 400: errorBody, 413: errorBody, 415: errorBody };
const receipt = z.object({ request });
const decision = {
  method: "POST",
  request: DecisionBody,
  responses: { 200: receipt, ...errors, 409: receipt, 503: errorBody },
} as const;
const requests = "/api/mcp-requests";
const path = "/api/mcp-pre-approvals";
export const writeContracts = {
  requests: route({
    method: "GET",
    path: requests,
    summary: "List MCP work requests",
    responses: { 200: z.object({ requests: z.array(request) }), ...unavailable },
  }),
  approve: route({
    ...decision,
    path: "/api/mcp-requests/approve",
    summary: "Approve a work request",
  }),
  refuse: route({
    ...decision,
    path: "/api/mcp-requests/refuse",
    summary: "Refuse a work request",
  }),
  list: route({
    method: "GET",
    path,
    summary: "List pre-approvals",
    responses: { 200: preApprovals, ...unavailable },
  }),
  add: route({
    method: "POST",
    path,
    summary: "Add a pre-approval",
    request: PreApprovalBody,
    responses: { 200: preApprovals, ...errors },
  }),
  remove: route({
    method: "POST",
    path: "/api/mcp-pre-approvals/remove",
    summary: "Remove a pre-approval",
    request: PreApprovalBody,
    responses: { 200: z.object({ removed: z.literal(true) }), ...errors },
  }),
};
export const HTTP_CONTRACTS: readonly RouteContract[] = Object.values(writeContracts);
