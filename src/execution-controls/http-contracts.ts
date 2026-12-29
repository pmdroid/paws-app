import { z } from "zod";
import { errorBody, route, type RouteContract } from "../http-contract";

const path = "/api/execution-controls";
const action = z.enum([
  "stop",
  "pause",
  "resume",
  "resume_now",
  "restart_failed",
  "clear_stuck_agent",
]);
const appliedAction = action.or(z.literal("retry"));
const text = z.string();

export const executionContracts = {
  read: route({
    method: "GET",
    path,
    summary: "List the execution controls available for a work item",
    responses: {
      200: z.object({
        available: z.boolean(),
        itemId: text.nullable(),
        actions: z.array(action),
        notice: text.optional(),
      }),
      405: errorBody,
    },
  }),
  apply: route({
    method: "POST",
    path,
    summary: "Apply a work item control or retry a stopped delivery",
    request: z.union([
      z.strictObject({
        action: z.literal("retry"),
        target: text.catch(""),
        itemId: text.optional().catch(undefined),
        workItemId: text.optional().catch(undefined),
        version: z.int().optional().catch(undefined),
      }),
      z.strictObject({
        action: action.optional().catch(undefined),
        itemId: text,
        workItemId: text,
        version: z.int(),
        target: text.optional().catch(undefined),
      }),
    ]),
    responses: {
      200: z.object({ applied: z.literal(true), itemId: text, action: appliedAction }),
      202: z.object({ applied: z.literal(false), queued: z.literal(true), itemId: text, action }),
      400: errorBody,
      403: errorBody,
      405: errorBody,
      409: errorBody,
      503: errorBody,
    },
  }),
};
export const HTTP_CONTRACTS: readonly RouteContract[] = Object.values(executionContracts);
