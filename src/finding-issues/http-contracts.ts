import { z } from "zod";
import { ACCEPTANCE_PATH, FINDING_ISSUE_PATH } from "../dashboard";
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
export const acceptanceContract = route({
  method: "POST",
  path: ACCEPTANCE_PATH,
  summary: "Settle an acceptance point or undo a decision",
  request: z.strictObject({
    itemId: text.min(1),
    review: text.min(1),
    point: text.min(1),
    decision: z.enum(["counts_as_met", "not_needed", "undo"]),
  }),
  responses: {
    200: z.object({ saved: z.boolean() }),
    400: errorBody,
    401: errorBody,
    403: errorBody,
    404: errorBody,
    409: errorBody,
  },
});
export const HTTP_CONTRACTS: readonly RouteContract[] = [findingContract, acceptanceContract];
