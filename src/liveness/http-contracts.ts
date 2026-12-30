import { z } from "zod";
import { WORK_ITEM_STATES } from "../core";
import { errorBody, route, type RouteContract } from "../http-contract";

const driver = z.enum(["job", "runner", "question", "wait", "person", "none"]);
const stuckWork = z.object({
  counts: z.record(driver, z.int().nonnegative()),
  items: z.array(
    z.object({
      itemId: z.string(),
      key: z.string(),
      state: z.enum(WORK_ITEM_STATES),
      stateSince: z.int(),
      stateAgeMs: z.int().nonnegative(),
      driver,
      since: z.int(),
      lastProgressAt: z.int().nullable(),
      waitReason: z.string().nullable(),
      waitText: z.string().nullable(),
      jobId: z.int().nullable(),
      jobKind: z.string().nullable(),
      questionDeliveryFailed: z.boolean(),
    }),
  ),
});

export type StuckWork = z.infer<typeof stuckWork>;
export type ItemDriver = StuckWork["items"][number];

export const stuckWorkContract = route({
  method: "GET",
  path: "/api/stuck-work",
  summary: "Show what can move each unfinished workspace item forward",
  responses: { 200: stuckWork, 401: errorBody, 403: errorBody, 405: errorBody },
});
export const HTTP_CONTRACTS: readonly RouteContract[] = [stuckWorkContract];
