import { z } from "zod";
import { route, errorBody, type RouteContract } from "../http-contract";
const state = z.object({
  refusal: z.string().nullable(),
  instance: z.string(),
  live: z.array(z.string()),
  working: z.number(),
});
const path = "/api/settings/restart";
export const restartContracts = {
  read: route({
    method: "GET",
    path,
    summary: "Check restart availability",
    responses: { 200: state, 403: errorBody },
  }),
  restart: route({
    method: "POST",
    path,
    summary: "Request a restart",
    responses: { 202: state, 403: errorBody, 405: errorBody, 409: errorBody },
  }),
};
export const HTTP_CONTRACTS: readonly RouteContract[] = Object.values(restartContracts);
