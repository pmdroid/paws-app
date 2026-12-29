import { z } from "zod";
import { errorBody, route, type RouteContract } from "../http-contract";
import { COST_GROUPS, COST_BILLING } from "../db";
const budgetInput = z.object({
  monthlyUsd: z
    .number()
    .positive()
    .max(10_000_000)
    .refine((value) => Math.round(value * 100) / 100 === value)
    .nullable(),
});

const text = z.string(),
  num = z.number();
const cost = z.object({
  currency: text,
  micros: num,
  estimatedMicros: num,
  paidMicros: num,
  includedMicros: num,
  unknownMicros: num,
});
const agent = z.object({
  inputTokens: num,
  outputTokens: num,
  thoughtTokens: num,
  cachedReadTokens: num,
  cachedWriteTokens: num,
  totalTokens: num,
  turns: num,
  unreported: num,
  costs: cost.array(),
});
const infra = z.object({ micros: num, seconds: num });
const total = z.object({ agent, runner: infra, vm: infra });
const entry = total.extend({
  key: text.nullable(),
  label: text.nullable(),
  scope: z.literal("project").optional(),
});
const costs = z.object({
  from: text,
  to: text,
  group: z.enum(COST_GROUPS),
  billing: z.enum(COST_BILLING),
  total,
  entries: entry.array(),
});
const path = "/api/settings/cost-budget";
const responses = { 200: z.object({ monthlyUsd: num.nullable() }), 403: errorBody, 404: errorBody };
export const costContracts = {
  costs: route({
    method: "GET",
    path: "/api/costs",
    summary: "Read visible costs by group",
    responses: { 200: costs, 400: errorBody, 401: errorBody, 403: errorBody, 405: errorBody },
  }),
  budget: route({ method: "GET", path, summary: "Read the monthly budget", responses }),
  save: route({
    method: "PUT",
    path,
    summary: "Set the monthly budget",
    request: budgetInput,
    responses: { ...responses, 400: errorBody },
  }),
};
export const HTTP_CONTRACTS: readonly RouteContract[] = Object.values(costContracts);
