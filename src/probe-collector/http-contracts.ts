import { z } from "zod";
import { route, errorBody, type RouteContract } from "../http-contract";
export const StartSchema = z.strictObject({
  workspaceId: z.string().min(1),
  userId: z.string().min(1),
  repository: z
    .string()
    .regex(
      /^(?:local:[A-Za-z0-9_-]{1,100}|[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9_.-]{1,100})$/,
    )
    .refine((name) => !/^\.{1,2}$/.test(name.split("/")[1]!)),
});
export const requestSchema = StartSchema.extend({
  action: z.enum(["collect", "read", "keep"]).default("collect"),
  id: z.string().optional(),
  revision: z.int().positive().optional(),
  keep: z.array(z.string().min(1).max(64)).max(100).optional(),
});
const text = z.string();
const kind = z.enum(["review_thread", "pull_comment", "closeout_finding", "doc"]);
const candidate = z.object({
  id: text,
  summary: text,
  decidable: z.boolean(),
  reason: text.optional(),
  sources: z.array(z.object({ source: text, kind, url: text, quote: text })),
  breaks: z.array(z.union([z.object({ commit: text }), z.object({ pull: z.number() })])),
});
export const collection = z.object({
  id: text,
  main: text,
  candidates: z.array(candidate),
  omitted: z.int().nonnegative(),
  included: z.int().nonnegative().optional(),
  collectedAt: z.number().optional(),
  revision: z.int().positive().optional(),
  itemId: text.optional(),
  kept: text.array().optional(),
});
export type Collection = z.infer<typeof collection>;
export const collectContract = route({
  method: "POST",
  path: "/api/settings/probes/collect",
  summary: "Collect or review repository rules",
  request: requestSchema.extend({
    workspaceId: z.unknown().optional(),
    userId: z.unknown().optional(),
  }),
  responses: {
    200: z.object({
      message: text,
      collection: collection.optional(),
      itemId: text.optional(),
      waitsAt: text.optional(),
    }),
    202: z.object({ message: text, jobId: z.number().optional() }),
    400: errorBody,
    403: errorBody,
    404: errorBody,
    405: errorBody,
    409: errorBody,
  },
});
export const HTTP_CONTRACTS: readonly RouteContract[] = [collectContract];
