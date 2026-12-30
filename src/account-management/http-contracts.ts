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
  requirements: z.record(RunnerAgentIdSchema, z.enum(["subscription", "api_key", "either"])),
  accounts: z.array(account),
  providers: z.array(provider),
  plugins: z.array(plugin).optional(),
});
const payer = z.enum(["member", "workspace"]);
const path = "/api/runners/agent-accounts";
const payerPath = "/api/runners/agent-accounts/payer";
const ok = z.object({ ok: z.literal(true) });
const errors = {
  400: errorBody,
  403: errorBody,
  404: errorBody,
  409: errorBody,
  500: errorBody,
  503: errorBody,
};
const personal = "/api/runners/agent-accounts/provider-keys/:provider";
const workspace = "/api/runners/agent-accounts/workspace/provider-keys/:provider";
const pastedKey = z.strictObject({ key: text.trim().regex(/^\S{1,512}$/) });
const keyErrors = { 400: errorBody, 503: errorBody };
const save = { 200: ok, ...keyErrors, 404: errorBody, 409: errorBody };
const consent = errorBody.extend({ notice: z.object({ text, url: text }).optional() });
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
    path: payerPath,
    summary: "Read who pays for work",
    responses: {
      200: z.object({ payer, machines: flag.optional(), keys: z.array(provider).optional() }),
      400: errorBody,
      503: errorBody,
    },
  }),
  setPayer: route({
    method: "PUT",
    path: payerPath,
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
    path: "/api/runners/agent-accounts/:id/extra-usage",
    summary: "Allow or disable extra usage",
    request: z.strictObject({ extraUsage: flag }),
    responses: { 200: ok, ...errors },
  }),
  enabled: route({
    method: "PUT",
    path: "/api/runners/agent-accounts/:id/enabled",
    summary: "Enable or disable an account",
    request: z.strictObject({ enabled: flag }),
    responses: { 200: ok, ...errors },
  }),
  remove: route({
    method: "DELETE",
    path: "/api/runners/agent-accounts/:id",
    summary: "Remove an agent account",
    responses: { 200: ok.extend({ revoked: z.literal(false).optional() }), ...errors },
  }),
  notice: route({
    method: "POST",
    path: "/api/runners/agent-accounts/:id/notice",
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
  signIn: route({
    method: "POST",
    path: "/api/runners/agent-accounts/:id/sign-in",
    summary: "Explain the sign-in method for an account",
    responses: errors,
  }),
  poll: route({
    method: "GET",
    path: "/api/runners/agent-accounts/:id/device",
    summary: "Check device sign-in progress",
    responses: {
      200: z.object({ state: z.enum(["pending", "signed-in", "denied", "expired"]) }),
      ...errors,
    },
  }),
  signOut: route({
    method: "DELETE",
    path: "/api/runners/agent-accounts/:id/credential",
    summary: "Sign out an account",
    responses: { 200: ok.extend({ revoked: z.literal(false).optional() }), ...errors },
  }),
  token: route({
    method: "PUT",
    path: "/api/runners/agent-accounts/:id/token",
    summary: "Complete sign-in with a pasted token",
    request: z.strictObject({ token: text.trim().min(1).max(512) }),
    responses: { 200: ok, ...errors },
  }),
  finish: route({
    method: "PUT",
    path: "/api/runners/agent-accounts/:id/browser-sign-in",
    summary: "Complete browser sign-in",
    request: z.strictObject({ address: text.trim().min(1).max(4096) }),
    responses: { 200: ok, ...errors, 409: consent },
  }),
  save: route({
    method: "PUT",
    path: personal,
    summary: "Save a personal provider key",
    request: pastedKey,
    responses: save,
  }),
  checkKey: route({
    method: "POST",
    path: "/api/runners/agent-accounts/provider-keys/:provider/check",
    summary: "Check the current member’s saved provider key",
    responses: save,
  }),
  checkWorkspaceKey: route({
    method: "POST",
    path: "/api/runners/agent-accounts/workspace/provider-keys/:provider/check",
    summary: "Check the workspace’s saved provider key as an admin",
    responses: { ...save, 403: errorBody },
  }),
  removeKey: route({
    method: "DELETE",
    path: personal,
    summary: "Remove a personal provider key",
    responses: { 200: ok, ...keyErrors },
  }),
  saveWorkspace: route({
    method: "PUT",
    path: workspace,
    summary: "Save a workspace provider key",
    request: pastedKey,
    responses: { ...save, 403: errorBody },
  }),
  removeWorkspace: route({
    method: "DELETE",
    path: workspace,
    summary: "Remove a workspace provider key",
    responses: { 200: ok, ...keyErrors, 403: errorBody },
  }),
};
export const HTTP_CONTRACTS: readonly RouteContract[] = Object.values(accountContracts);
