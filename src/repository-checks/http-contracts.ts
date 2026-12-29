import { z } from "zod";
import { errorBody, route, type RouteContract } from "../http-contract";

const names = z.array(z.string());
const check = z.object({
  id: z.string(),
  kind: z.string(),
  file: z.string(),
  paths: names.optional(),
  except: names.optional(),
  minChangedLines: z.number().optional(),
  after: names.optional(),
  optional: z.literal(true).optional(),
  skippedBy: names,
  addedBy: names,
  plugin: z
    .object({
      id: z.string(),
      label: z.string(),
      version: z.string().optional(),
      hold: z.string().optional(),
    })
    .optional(),
});
const preview = z.object({
  error: z.string().optional(),
  note: z.string().optional(),
  checks: z.array(z.object({ id: z.string(), runs: z.boolean(), reason: z.string().optional() })),
});
const checks = z.object({
  repository: z.string(),
  mainCommit: z.string(),
  policyDigest: z.string().nullable(),
  error: z.string().optional(),
  checks: z.array(check),
  rulecheck: z.enum(["shadow", "enforce"]).optional(),
  routes: z.array(z.object({ name: z.string(), profile: z.string().nullable() })),
  preview: preview.optional(),
});
const denied = { 401: errorBody, 405: errorBody };
export const repositoryContracts = {
  list: route({
    method: "GET",
    path: "/api/repositories",
    summary: "List repositories visible to the member",
    responses: { 200: z.object({ repositories: names }), ...denied },
  }),
  checks: route({
    method: "GET",
    path: "/api/repositories/:owner/:repo/checks",
    summary: "Read checks on the main branch",
    responses: { 200: checks, ...denied, 400: errorBody, 404: errorBody, 503: errorBody },
  }),
};
export const HTTP_CONTRACTS: readonly RouteContract[] = Object.values(repositoryContracts);
