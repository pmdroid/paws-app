import { z } from "zod";
import { ISSUE_SOURCE_INSTALL_STATES } from "../db";
import { errorBody, route, type RouteContract } from "../http-contract";
const source = z.object({
  source: z.string(),
  label: z.string(),
  state: z.enum(ISSUE_SOURCE_INSTALL_STATES),
  account: z.object({ id: z.string(), name: z.string().nullable() }).nullable(),
  problem: z.string().nullable(),
});
export const sourceContracts = {
  identities: route({
    method: "GET",
    path: "/api/settings/issue-sources/identities",
    summary: "List the current member’s issue source links",
    responses: {
      200: z.object({
        sources: z.array(z.object({ source: z.string(), label: z.string(), linked: z.boolean() })),
      }),
    },
  }),
  list: route({
    method: "GET",
    path: "/api/settings/issue-sources",
    summary: "List issue source connections",
    responses: {
      200: z.object({ sources: source.array() }),
      403: errorBody,
      404: errorBody,
      405: errorBody,
    },
  }),
};
export const HTTP_CONTRACTS: readonly RouteContract[] = Object.values(sourceContracts);
