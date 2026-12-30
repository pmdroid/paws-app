import { z } from "zod";
import { SESSION_VISIBILITY_PATH } from "../dashboard";
import { route, errorBody, type RouteContract } from "../http-contract";
export const visibilityContract = route({
  method: "POST",
  path: SESSION_VISIBILITY_PATH,
  summary: "Hide or restore a work item in session search",
  request: z.strictObject({ itemId: z.string().min(1), hidden: z.boolean() }),
  responses: {
    200: z.object({ hidden: z.boolean() }),
    400: errorBody,
    401: errorBody,
    403: errorBody,
    404: errorBody,
  },
});
export const HTTP_CONTRACTS: readonly RouteContract[] = [visibilityContract];
