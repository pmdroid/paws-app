import { z } from "zod";
import { errorBody, route, type RouteContract } from "../http-contract";
import { RunnerCommandSchema, RunnerHealthResultSchema } from "../runner-protocol";

type CommandSchema = (typeof RunnerCommandSchema.options)[number];
type HealthSchema = Extract<
  CommandSchema,
  { shape: { type: z.ZodLiteral<"probe" | "login_check"> } }
>;
const command = z.union(
  RunnerCommandSchema.options.filter(
    (schema): schema is HealthSchema =>
      schema.shape.type.value === "probe" || schema.shape.type.value === "login_check",
  ),
);
const history = z.object({
  lastSeenAt: z.number().nullable(),
  checks: z.array(
    z.object({
      command,
      expiresAt: z.number(),
      receivedAt: z.number().nullable(),
      result: RunnerHealthResultSchema.nullable(),
    }),
  ),
});

export const runnerHealthContract = route({
  method: "GET",
  path: "/api/runners/:id/health",
  summary: "Read a runner's recent health checks",
  responses: { 200: history, 403: errorBody },
});
export const HTTP_CONTRACTS: readonly RouteContract[] = [runnerHealthContract];
