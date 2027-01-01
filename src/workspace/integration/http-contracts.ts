import { z } from "zod";
import { route, errorBody, type RouteContract } from "../../http-contract";
const path = "/api/workspaces/github-integration";
const status = z.object({
  authority: z.literal("github-app-installation"),
  repositories: z.array(z.object({ repository: z.string(), teamId: z.string() })),
  recovery: z.literal("POST /api/workspaces/github-integration"),
});
export const integrationContracts = {
  read: route({
    method: "GET",
    path,
    summary: "Read GitHub integration settings",
    responses: { 200: status, 403: errorBody },
  }),
  verify: route({
    method: "POST",
    path,
    summary: "Recheck GitHub repository access",
    responses: {
      200: z.object({ ok: z.literal(true) }),
      403: errorBody,
      405: errorBody,
      409: errorBody,
    },
  }),
};
export const HTTP_CONTRACTS: readonly RouteContract[] = Object.values(integrationContracts);
