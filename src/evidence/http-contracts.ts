import { z } from "zod";
import { errorBody, route, type RouteContract } from "../http-contract";

export const visualReviewChanges = route({
  method: "POST",
  path: "/api/visual-review-changes",
  summary: "Submit review notes and marked screenshots as a multipart form",
  responses: {
    200: z.object({ ok: z.literal(true), marks: z.int().nonnegative() }),
    400: errorBody,
    401: errorBody,
    403: errorBody,
    409: errorBody,
    413: errorBody,
  },
});
export const HTTP_CONTRACTS: readonly RouteContract[] = [visualReviewChanges];
