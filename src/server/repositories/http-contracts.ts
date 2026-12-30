import { z } from "zod";
import { localRepositoryContracts } from "../../local-repositories";
import { errorBody, route, type RouteContract } from "../../http-contract";

const setup = "/api/workspaces/repository-setup";
const debug = "/api/settings/issue-vm/debug";
const phase = z.object({
  phase: z.string(),
  provider: z.string().nullable(),
  providerLabel: z.string().optional(),
  since: z.number(),
  detail: z.string().nullable(),
});
const debugResult = z.object({
  identifier: z.string(),
  url: z.string(),
  tracker: z.string(),
  delegated: z.boolean(),
  pawsUrl: z.string().nullable(),
  phase: phase.nullable(),
  sessionStartedAt: z.number().nullable(),
});
const debugState = z.union([
  z.object({ enabled: z.literal(true), tracker: z.string() }),
  z.object({ enabled: z.literal(false), missing: z.string() }),
]);
const debugErrors = { 403: errorBody, 404: errorBody, 405: errorBody };
const mappings = z.array(z.object({ repository: z.string(), teamId: z.string() }));
const missingPermissions = z.array(z.string());
const catalog = z.object({
  signedIn: z.literal(true),
  mappings,
  setupId: z.string().optional(),
  generation: z.number().optional(),
  login: z.string().optional(),
  installations: z
    .array(z.object({ id: z.string(), account: z.string(), missingPermissions }))
    .optional(),
  installationId: z.string().nullable(),
  repositories: z.array(z.object({ repository: z.string(), private: z.boolean() })),
  teams: z.array(z.object({ id: z.string(), name: z.string(), key: z.string() })),
  missingPermissions: missingPermissions.optional(),
  cached: z.boolean().optional(),
  refreshedAt: z.number().optional(),
});
const recovery = [
  z.object({ reconnect: z.object({ installationId: z.string() }) }),
  z.object({ installationUrl: z.string() }),
] as const;
const listing = z.union([catalog, z.object({ signedIn: z.literal(false), mappings }), ...recovery]);
const setupErrors = {
  400: errorBody,
  403: errorBody.extend({ code: z.enum(["admin_required", "reauth_required"]) }),
  405: errorBody,
  409: errorBody.extend({ code: z.literal("signin_required").optional() }),
};
export const repositorySetupContracts = {
  policy: route({
    method: "PATCH",
    path: setup,
    summary: "Inspect or explicitly propose missing project policy files",
    request: z.strictObject({
      repository: z
        .string()
        .max(256)
        .regex(/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/),
      proposal: localRepositoryContracts.inspect.request.shape.proposal,
      approval: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional(),
    }),
    responses: { 200: localRepositoryContracts.inspect.responses[200], ...setupErrors },
  }),
  catalog: route({
    method: "GET",
    path: setup,
    summary: "List repositories available for setup",
    responses: { 200: listing, ...setupErrors },
  }),
  connect: route({
    method: "POST",
    path: setup,
    summary: "Begin repository setup",
    request: z.strictObject({}),
    responses: { 200: z.object({ authorizationUrl: z.string() }), ...setupErrors },
  }),
  save: route({
    method: "PUT",
    path: setup,
    summary: "Save repository and team mappings",
    request: z.strictObject({
      installationId: z.string().nullish(),
      setupId: z.string().optional(),
      expectedGeneration: z.number().int().nonnegative().optional(),
      mappings: z.array(mappings.element.strict()).max(100),
    }),
    responses: {
      200: z.union([z.object({ ok: z.literal(true) }), ...recovery]),
      ...setupErrors,
      409: errorBody.extend({
        code: z.enum(["signin_required", "permissions_required"]).optional(),
      }),
    },
  }),
  status: route({
    method: "GET",
    path: debug,
    summary: "Check availability of issue VM diagnostics",
    responses: { 200: debugState, ...debugErrors },
  }),
  inspect: route({
    method: "POST",
    path: debug,
    summary: "Inspect an issue in the test project",
    request: z.strictObject({ identifier: z.string() }),
    responses: { 200: debugResult, ...debugErrors, 400: errorBody, 503: errorBody },
  }),
};
export const HTTP_CONTRACTS: readonly RouteContract[] = Object.values(repositorySetupContracts);
