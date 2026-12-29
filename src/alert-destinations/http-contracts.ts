import { z } from "zod";
import { errorBody, route, type RouteContract } from "../http-contract";
import { chatServiceSchema, chatUrlSchema } from "./chat";
import { emailSchema, emailSettingsSchema } from "./email";
const chatInput = z.strictObject({
  chat: z
    .strictObject({
      service: chatServiceSchema,
      url: chatUrlSchema.optional(),
      enabled: z.boolean(),
    })
    .nullable(),
});
const emailInput = z.strictObject({
  email: emailSettingsSchema
    .extend({ password: emailSchema.shape.password.optional(), enabled: z.boolean() })
    .nullable(),
});
const testInput = z.strictObject({ test: z.enum(["chat", "email"]) });

const state = {
  enabled: z.boolean(),
  last: z.object({ status: z.string(), error: z.string().nullable(), at: z.number() }).nullable(),
};
const listing = z.object({
  chat: z.object({ ...state, service: chatServiceSchema }).nullable(),
  email: z.object({ ...emailSettingsSchema.shape, ...state }).nullable(),
});
const path = "/api/settings/alert-destinations";
const denied = { 403: errorBody, 404: errorBody, 405: errorBody };
export const destinationContracts = {
  list: route({
    method: "GET",
    path,
    summary: "Read redacted alert destinations",
    responses: { 200: listing, ...denied },
  }),
  save: route({
    method: "PUT",
    path,
    summary: "Change an alert destination",
    request: z.union([chatInput, emailInput]),
    responses: { 200: listing, ...denied, 400: errorBody },
  }),
  test: route({
    method: "POST",
    path,
    summary: "Send a test alert",
    request: testInput,
    responses: {
      200: z.object({ sent: z.literal(true) }),
      ...denied,
      400: errorBody,
      422: errorBody,
      429: errorBody,
    },
  }),
};
export const HTTP_CONTRACTS: readonly RouteContract[] = Object.values(destinationContracts);
