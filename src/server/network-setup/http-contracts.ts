import { z } from "zod";
import { errorBody, route, type RouteContract } from "../../http-contract";

const revision = z.int().nonnegative();
const runner = z.strictObject({ address: z.string().max(64), url: z.string().max(512) }).nullable();
const delivery = z
  .strictObject({
    method: z.enum(["funnel", "custom"]),
    origin: z.string().max(512),
    host: z.boolean(),
    tracker: z.boolean(),
  })
  .nullable();
export const savedNetwork = z.strictObject({
  workspaceId: z.string(),
  revision,
  deliveryRevision: revision,
  runner,
  delivery,
});
const view = z.object({
  revision,
  runner,
  delivery,
  dashboard: z.string(),
  personal: z.boolean(),
  advanced: z.boolean(),
  trust: z.string(),
  activeRunner: z.string().nullable(),
  activeWebhook: z.string().nullable(),
  webhookPort: z.number().nullable(),
  runnerManaged: z.boolean(),
  webhookManaged: z.boolean(),
  restart: z.boolean(),
  problem: z.string().nullable(),
  networkLabel: z.string(),
  host: z
    .strictObject({
      version: z.string().nullable(),
      problem: z.string().nullable(),
      checks: z.array(z.strictObject({ label: z.string(), detail: z.string() })),
    })
    .optional(),
  routes: z.array(
    z.object({
      path: z.string(),
      verifiedAt: z.number().nullable(),
    }),
  ),
  probe: z
    .object({
      name: z.string().nullable(),
      address: z.string().nullable(),
      message: z.string(),
      funnel: z.enum(["unknown", "occupied", "free", "mapped"]),
      command: z.string(),
    })
    .optional(),
});
const path = "/api/settings/network-setup";
const responses = {
  200: view,
  400: errorBody,
  401: errorBody,
  403: errorBody,
  405: errorBody,
  409: errorBody,
  503: errorBody,
};
export const networkContracts = {
  read: route({
    path,
    method: "GET",
    summary: "Inspect private endpoints and webhook delivery",
    responses,
  }),
  save: route({
    path,
    method: "PUT",
    summary: "Stage private runner and dedicated webhook endpoints",
    request: z.strictObject({
      expectedRevision: revision,
      change: z.discriminatedUnion("kind", [
        z.strictObject({ kind: z.literal("runner"), runner }),
        z.strictObject({ kind: z.literal("delivery"), delivery }),
      ]),
    }),
    responses,
  }),
};
export const HTTP_CONTRACTS: readonly RouteContract[] = Object.values(networkContracts);
