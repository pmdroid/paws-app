import { z } from "zod";
import { WORK_LIVES, WORK_REASONS, WORK_STEPS } from "../../core";
import { errorBody, route, type RouteContract } from "../../http-contract";

const errors = { 400: errorBody, 401: errorBody, 404: errorBody, 405: errorBody, 503: errorBody };
const work = z.object({
  item_id: z.string(),
  key: z.string(),
  /* Invariant: `not_started` is a proposal. Else these are the words of `saidOf`. */
  status: z.enum([...WORK_LIVES, "not_started"]),
  reason: z.enum(WORK_REASONS).nullable(),
  step: z.enum(WORK_STEPS).nullable(),
  url: z.string(),
  /* Invariant: There when the work waits before its agent starts. `url` is the page where a person goes on. */
  waits: z.object({ message: z.string(), url: z.string().nullable() }).optional(),
});
const start = z.strictObject({
  request_id: z.string().regex(/^[0-9a-f]{64}$/),
  title: z
    .string()
    .max(200)
    .regex(/\S/)
    .regex(/^\P{Cc}+$/u),
  description: z
    .string()
    .max(20_000)
    .regex(/\S/)
    .regex(/^[\P{Cc}\n\r\t]+$/u),
  repository: z
    .string()
    .regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/)
    .nullish(),
});

export const hootContracts = {
  connection: route({
    method: "GET",
    path: "/api/integrations/hoot/v1/connection",
    summary: "Check the Hoot connection",
    responses: {
      200: z.object({ ok: z.literal(true), creates: z.literal("paws_work") }),
      ...errors,
    },
  }),
  current: route({
    method: "GET",
    path: "/api/integrations/hoot/v1/links/current",
    summary: "Check the linked Paws account",
    responses: { 200: z.object({ valid: z.literal(true) }), ...errors },
  }),
  revoke: route({
    method: "POST",
    path: "/api/integrations/hoot/v1/links/revoke",
    summary: "Revoke the Hoot account link",
    responses: { 200: z.object({ revoked: z.literal(true) }), ...errors },
  }),
  start: route({
    method: "POST",
    path: "/api/integrations/hoot/v1/work",
    summary: "Start Paws work from Hoot",
    request: start,
    responses: { 200: work, ...errors, 403: errorBody, 409: errorBody, 429: errorBody },
  }),
  status: route({
    method: "GET",
    path: "/api/integrations/hoot/v1/work/:id",
    summary: "Read work started by this Hoot connection",
    responses: { 200: work, ...errors },
  }),
};

export const HTTP_CONTRACTS: readonly RouteContract[] = Object.values(hootContracts);
