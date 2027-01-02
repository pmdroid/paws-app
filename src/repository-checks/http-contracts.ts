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
  timeoutSeconds: z.number().optional(),
  attempts: z.number().optional(),
  executable: z.string().optional(),
  command: z.string().optional(),
  fast: z.boolean().optional(),
  runInCi: z.literal(true).optional(),
  scope: z.string().optional(),
  failOn: z.string().optional(),
  independence: z.object({ differentSession: z.boolean(), differentModel: z.boolean() }).optional(),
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
  folder: z.object({ name: z.string(), branch: z.string() }).optional(),
  policy: z
    .object({
      probes: z.number(),
      groups: z.array(
        z.object({
          title: z.string(),
          facts: z.array(z.object({ label: z.string(), value: z.string(), source: z.string() })),
        }),
      ),
      preparation: z.array(check),
      profiles: names,
    })
    .optional(),
  error: z.string().optional(),
  problem: z
    .object({
      file: z.enum([".agents/paws.yaml", ".agents/closeout.yaml"]),
      kind: z.enum(["missing", "unreadable", "invalid", "install"]),
      setting: z.string().optional(),
    })
    .optional(),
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
    responses: {
      200: z.object({
        repositories: names,
        folders: z
          .array(z.object({ id: z.string(), name: z.string(), branch: z.string() }))
          .optional(),
      }),
      ...denied,
    },
  }),
  checks: route({
    method: "GET",
    path: "/api/repositories/:owner/:repo/checks",
    summary: "Read checks on the main branch",
    responses: { 200: checks, ...denied, 400: errorBody, 404: errorBody, 503: errorBody },
  }),
};
export const HTTP_CONTRACTS: readonly RouteContract[] = Object.values(repositoryContracts);
