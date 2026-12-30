import { z } from "zod";
import { WEBHOOK_EVENT_TYPES } from "../db";
import { errorBody, route, type RouteContract } from "../http-contract";

const text = z.string(),
  flag = z.boolean(),
  events = z.enum(WEBHOOK_EVENT_TYPES).array(),
  projectId = text.nullable();
const subscription = z.object({
  id: text,
  url: text,
  projectId,
  events,
  enabled: flag,
  verified: flag,
});
const delivery = z.object({
  eventId: text,
  type: text,
  attemptedAt: z.number().nullable(),
  status: text,
});
const setup = z.object({
  expiresAt: z.number(),
  state: z.enum(["completed", "pending", "issued"]),
  projectId,
  events,
  callbackOrigin: text.nullable(),
});
const listing = z.object({
  subscriptions: subscription.extend({ deliveries: delivery.array() }).array(),
  setup: setup.nullable(),
  projects: z.array(z.object({ id: text, name: text })),
  eventTypes: events,
  receiverHints: z.array(z.object({ invite: text, issued: text })),
});
const receipt = z.object({
  workspaceId: text,
  subscription: subscription.extend({ revision: z.number() }),
});
const errors = { 403: errorBody, 405: errorBody, 429: errorBody };
export const webhookContracts = {
  list: route({
    method: "GET",
    path: "/api/settings/webhooks",
    summary: "List webhook deliveries and setup status",
    responses: { 200: listing, 403: errorBody },
  }),
  remove: route({
    method: "DELETE",
    path: "/api/settings/webhooks/:id",
    summary: "Remove a subscription",
    responses: {
      200: z.object({ deleted: z.literal(true) }),
      ...errors,
      404: errorBody,
      409: errorBody,
    },
  }),
  revoke: route({
    method: "DELETE",
    path: "/api/settings/webhooks/setup",
    summary: "Revoke webhook setup",
    responses: { 200: z.object({ revoked: z.literal(true) }), ...errors },
  }),
  redeem: route({
    method: "POST",
    path: "/api/webhook-setup/v1/redeem",
    summary: "Verify a webhook callback",
    request: z.strictObject({
      url: text,
      secret: text.regex(/^[0-9a-f]{64}$/),
      expectedProjectId: projectId.optional(),
    }),
    responses: {
      200: receipt,
      ...errors,
      400: errorBody,
      401: errorBody,
      409: errorBody,
      422: errorBody,
    },
  }),
};
export const HTTP_CONTRACTS: readonly RouteContract[] = Object.values(webhookContracts);
