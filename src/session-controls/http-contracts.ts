import { z } from "zod";
import { route, errorBody, type RouteContract } from "../http-contract";

export const MAX_REQUEST_ID = 100;
const request = z
  .object({
    itemId: z.string().min(1),
    message: z.string().trim().min(1).max(10_000),
    requestId: z.string().max(MAX_REQUEST_ID).trim().min(1).optional(),
    startFresh: z.boolean().optional(),
    continueChange: z.boolean().optional(),
  })
  .refine((body) => body.continueChange === undefined || body.startFresh === true);
/* Invariant: `waits` says what the agent of a fresh start waits for. */
const sent = z.object({ ok: z.literal(true), waits: z.string().optional() });
export const messageContract = route({
  method: "POST",
  path: "/api/session/messages",
  summary: "Send a session message",
  request,
  responses: {
    200: sent,
    202: sent.extend({ queued: z.literal(true) }),
    400: errorBody,
    401: errorBody,
    403: errorBody,
    404: errorBody,
    409: errorBody,
  },
});
export const HTTP_CONTRACTS: readonly RouteContract[] = [messageContract];
