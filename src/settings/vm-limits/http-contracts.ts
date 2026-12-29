import { z } from "zod";
import { errorBody, route, type RouteContract } from "../../http-contract";
import { parseIssueVmSettings } from "../../config";

const limits = z.object({
  perMember: z.number(),
  workspaceMax: z.number(),
  deleteAfterHours: z.number(),
});
const path = "/api/settings/issue-vm";
const responses = { 200: limits, 403: errorBody, 405: errorBody, 503: errorBody };
export const vmLimitContracts = {
  limits: route({ method: "GET", path, summary: "Read issue VM limits", responses }),
  saveLimits: route({
    method: "PUT",
    path,
    summary: "Set issue VM limits",
    request: z.preprocess(parseIssueVmSettings, limits.partial()),
    responses: { ...responses, 400: errorBody },
  }),
};
export const HTTP_CONTRACTS: readonly RouteContract[] = Object.values(vmLimitContracts);
