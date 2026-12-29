import { z } from "zod";
import { errorBody, route, type RouteContract } from "../http-contract";

const text = z.string().nullable();
const execution = z.object({
  commandId: z.string(),
  runnerId: z.string(),
  runnerName: z.string(),
  ownerUserId: z.string(),
  itemId: text,
  runId: text,
  agent: text,
  model: text,
  resolvedModel: text,
  role: z.string(),
  purpose: z.string(),
  startedAt: z.number(),
  endedAt: z.number().nullable(),
  outcome: text,
  outputBytes: z.number(),
  placementReason: text,
  accountLabel: text,
  accountNamed: z.boolean().nullable(),
  identifier: text,
  title: text,
  modelLabel: text,
  preferredBecause: text,
});
export const runnerUsageContract = route({
  method: "GET",
  path: "/api/runners/usage",
  summary: "List recent runner usage",
  responses: { 200: z.object({ usage: execution.array() }), 403: errorBody, 405: errorBody },
});
export const HTTP_CONTRACTS: readonly RouteContract[] = [runnerUsageContract];
