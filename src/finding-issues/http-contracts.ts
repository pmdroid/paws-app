import { z } from "zod";
import { FINDING_ISSUE_PATH } from "../dashboard";
import { route, errorBody, type RouteContract } from "../http-contract";

const text = z.string();
const saved = z.object({ identifier: text, url: text.nullable(), filed: z.boolean() });
export const findingContract = route({
  method: "POST",
  path: FINDING_ISSUE_PATH,
  summary: "Save a review finding as a follow-up",
  request: z.object({
    itemId: text,
    reviewId: text,
    location: text,
    explanation: text.max(100_000),
  }),
  responses: {
    200: saved,
    400: errorBody,
    401: errorBody,
    403: errorBody,
    404: errorBody,
    409: errorBody,
    500: errorBody,
  },
});
export const HTTP_CONTRACTS: readonly RouteContract[] = [findingContract];
