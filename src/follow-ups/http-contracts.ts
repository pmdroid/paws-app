import { z } from "zod";
import { WORK_ITEM_STATES } from "../core";
import { FOLLOW_UP_START_PATH, FOLLOW_UP_DISMISS_PATH } from "../dashboard";
import { route, errorBody, type RouteContract } from "../http-contract";

const followUp = z.object({ itemId: z.string() });
const saved = z.object({
  identifier: z.string(),
  state: z.enum(WORK_ITEM_STATES),
  started: z.boolean(),
  waits: z.string().optional(),
});
const refusal = errorBody.extend({
  reason: z
    .enum([
      "invalid",
      "actor",
      "repository",
      "not_found",
      "not_proposed",
      "approval",
      "changed",
      "flow",
    ])
    .optional(),
});
const responses = {
  200: saved,
  400: refusal,
  401: errorBody,
  403: refusal,
  404: refusal,
  409: refusal,
  500: errorBody,
};
export const startContract = route({
  method: "POST",
  path: FOLLOW_UP_START_PATH,
  summary: "Start a follow-up",
  request: followUp.extend({ version: z.number().refine(Number.isInteger) }),
  responses,
});
export const dismissContract = route({
  method: "POST",
  path: FOLLOW_UP_DISMISS_PATH,
  summary: "Dismiss a follow-up",
  request: followUp,
  responses,
});
export const HTTP_CONTRACTS: readonly RouteContract[] = [startContract, dismissContract];
