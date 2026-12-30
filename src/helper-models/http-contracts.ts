import { z } from "zod";
import { route, errorBody, type RouteContract } from "../http-contract";
export const embeddingModel = z
  .enum(["openai/text-embedding-3-small", "text-embedding-3-small"])
  .nullable();
const change = z.strictObject({
  revision: z.int().nonnegative(),
  enabled: z.boolean().optional(),
  provider: z.string().min(1).max(200).optional(),
  model: z
    .string()
    .regex(/^\S{1,200}$/)
    .optional(),
  embeddingModel: embeddingModel.optional(),
  limit: z.int().nonnegative().optional(),
});
const states = ["ready", "refused", "used-up", "no-key", "provider-off", "not-installed"] as const;
const provider = z.object({
  name: z.string(),
  label: z.string(),
  state: z.enum([...states, "takes-no-key"]),
  embeddings: z.boolean(),
  models: z.array(z.string()),
});
const helpers = z.object({
  revision: z.int(),
  enabled: z.boolean(),
  provider: z.string().nullable(),
  model: z.string(),
  embeddingModel,
  limit: z.int(),
  label: z.string().nullable(),
  status: z.enum([...states, "no-provider", "off", "limit"]),
  used: z.number(),
  providers: z.array(provider),
});
const path = "/api/settings/helpers";
const responses = { 200: helpers, 403: errorBody, 503: errorBody };
export const helperContracts = {
  read: route({ method: "GET", path, summary: "Read background helper settings", responses }),
  update: route({
    method: "PUT",
    path,
    summary: "Update background helper settings",
    request: change,
    responses: { ...responses, 400: errorBody, 405: errorBody, 409: errorBody },
  }),
};
export const HTTP_CONTRACTS: readonly RouteContract[] = Object.values(helperContracts);
