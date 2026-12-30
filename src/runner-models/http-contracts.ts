import { z } from "zod";
import { route, errorBody, type RouteContract } from "../http-contract";
const choice = z.object({ id: z.string(), name: z.string() });
const model = choice.extend({
  longContext: z.boolean(),
  efforts: z.array(choice).nullable(),
  defaultEffort: z.string().nullable(),
  fast: z.boolean().optional(),
});
const catalog = z.object({
  agent: z.string(),
  models: z.array(model),
  efforts: z.array(choice),
  defaultModel: z.string().nullable(),
  updatedAt: z.number(),
});
export const modelsContract = route({
  method: "GET",
  path: "/api/runners/models",
  summary: "List available agent models",
  responses: { 200: z.object({ catalogs: z.array(catalog) }), 403: errorBody, 405: errorBody },
});
export const HTTP_CONTRACTS: readonly RouteContract[] = [modelsContract];
