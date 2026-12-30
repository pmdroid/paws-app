import { z } from "zod";
import { errorBody, route, type RouteContract } from "../http-contract";

export const ALERTS_PATH = "/api/alerts";
const alert = z.object({
  id: z.string(),
  severity: z.enum(["critical", "warning", "info"]),
  title: z.string(),
  detail: z.string(),
  since: z.number(),
  count: z.number().optional(),
  plugin: z.string().optional(),
});
export const alertsContract = route({
  method: "GET",
  path: ALERTS_PATH,
  summary: "List workspace health alerts",
  responses: { 200: z.array(alert), 403: errorBody, 405: errorBody },
});
export const HTTP_CONTRACTS: readonly RouteContract[] = [alertsContract];
