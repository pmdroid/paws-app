import { z } from "zod";
import { errorBody, route, type RouteContract } from "../http-contract";
import { RunnerAgentIdSchema } from "../runner-protocol";

const text = z.string();
const timestamp = z.number();
const flag = z.boolean();
const provider = z.object({
  name: text,
  label: text,
  saved: flag,
  agents: z.array(text),
  state: z.enum(["ready", "missing", "refused", "used-up", "off", "not-installed"]),
  key: z
    .object({
      label: text,
      description: text,
      link: z.object({ label: text, url: text }),
    })
    .nullable(),
});
const limit = z.object({ window: text, usedPercent: z.number(), resetsAt: timestamp.nullable() });
const usage = z.object({
  limits: z.array(limit),
  observedAt: timestamp,
  stale: flag.optional(),
  unavailable: text.optional(),
});
const account = z.object({
  id: text,
  agent: text,
  extraUsage: flag,
  enabled: flag,
  signingIn: flag,
  signIn: z.object({ id: text, label: text }).optional(),
  email: text.optional(),
  noticeAccepted: z.literal(true).optional(),
  health: z.enum(["healthy", "expiring"]).optional(),
  credential: z
    .object({ refreshedAt: timestamp, runner: text.nullable(), expiresAt: timestamp.optional() })
    .nullable(),
  usage: usage.nullable(),
  allowance: z
    .object({ reached: flag, resetsAt: timestamp.nullable(), recheckAt: timestamp.nullable() })
    .optional(),
});
const plugin = z.object({
  id: text,
  label: text,
  installed: flag,
  signIn: z.enum(["token", "device"]).optional(),
});
const list = z.object({
  canManage: z.literal(true),
  admin: flag,
  offAgents: z.array(text),
  accounts: z.array(account),
  providers: z.array(provider),
  plugins: z.array(plugin).optional(),
});
const payer = z.enum(["member", "workspace"]);
const path = "/api/runners/agent-accounts";
const ok = z.object({ ok: z.literal(true) });
const errors = {
  400: errorBody,
  403: errorBody,
  404: errorBody,
  409: errorBody,
  500: errorBody,
  503: errorBody,
};
export const accountContracts = {
  list: route({
    method: "GET",
    path,
    summary: "List accounts and provider availability",
    responses: { 200: list, 400: errorBody, 500: errorBody },
  }),
  create: route({
    method: "POST",
    path,
    summary: "Create an agent account",
    request: z.strictObject({ agent: RunnerAgentIdSchema }),
    responses: {
      201: z.object({ id: text, agent: text }),
      400: errorBody,
      404: errorBody,
      409: errorBody,
      500: errorBody,
    },
  }),
  payer: route({
    method: "GET",
    path: path + "/payer",
    summary: "Read who pays for work",
    responses: {
      200: z.object({ payer, machines: flag.optional(), keys: z.array(provider).optional() }),
      400: errorBody,
      503: errorBody,
    },
  }),
  setPayer: route({
    method: "PUT",
    path: path + "/payer",
    summary: "Choose who pays for work",
    request: z.strictObject({ payer, from: payer.optional() }),
    responses: {
      200: z.object({ payer }),
      400: errorBody,
      403: errorBody,
      409: errorBody.extend({ changed: z.literal(true).optional() }),
      503: errorBody,
    },
  }),
  extraUsage: route({
    method: "PUT",
    path: path + "/:id/extra-usage",
    summary: "Allow or disable extra usage",
    request: z.strictObject({ extraUsage: flag }),
    responses: { 200: ok, ...errors },
  }),
  enabled: route({
    method: "PUT",
    path: path + "/:id/enabled",
    summary: "Enable or disable an account",
    request: z.strictObject({ enabled: flag }),
    responses: { 200: ok, ...errors },
  }),
  remove: route({
    method: "DELETE",
    path: path + "/:id",
    summary: "Remove an agent account",
    responses: { 200: ok.extend({ revoked: z.literal(false).optional() }), ...errors },
  }),
  notice: route({
    method: "POST",
    path: path + "/:id/notice",
    summary: "Accept the sign-in notice",
    responses: {
      200: ok.extend({ acceptedBy: text, acceptedAt: timestamp }),
      400: errorBody,
      403: errorBody,
      404: errorBody,
      409: errorBody,
      500: errorBody,
    },
  }),
};
export const HTTP_CONTRACTS: readonly RouteContract[] = Object.values(accountContracts);
