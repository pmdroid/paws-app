import { z } from "zod";
import { errorBody, route, type RouteContract } from "../http-contract";
import { gitHubAppSchema } from "../config";

const connect = "/api/workspaces/github-connect";
const app = "/api/workspaces/github-app";
const denied = errorBody.extend({ code: z.enum(["admin_required", "reauth_required"]) });
const access = { canManage: z.literal(true), requiresSignIn: z.boolean() };
const connection = z.union([
  z.object({ ...access, status: z.literal("setup_required") }),
  z.object({
    ...access,
    status: z.enum([
      "needs_repositories",
      "needs_installation",
      "needs_access",
      "connected",
      "needs_connection",
    ]),
    installationUrl: z.string(),
    repositoryCount: z.number(),
    withoutAccess: z.array(
      z.object({ repository: z.string(), missingPermissions: z.array(z.string()) }),
    ),
    lastDelivery: z.object({ event: z.string(), receivedAt: z.number() }).nullable(),
  }),
]);
const settings = z.object({
  configured: z.boolean(),
  needsPrivateKey: z.boolean(),
  needsWebhookSecret: z.boolean(),
  appId: z.string().optional(),
  clientId: z.string().optional(),
  canManage: z.literal(true),
  webhookUrl: z.string().nullable(),
  permissions: z.record(z.string(), z.string()),
  events: z.array(z.string()),
  sources: z.record(z.string(), z.object({ source: z.enum(["settings", "unset"]) })),
});
/* Invariant: `pending` says that a new secret is saved and waits for another try. */
const pending = errorBody.extend({ pending: z.literal(true).optional() });
const failures = { 403: denied, 409: errorBody, 503: errorBody };
export const gitHubContracts = {
  status: route({
    method: "GET",
    path: connect,
    summary: "Check the workspace GitHub installation",
    responses: { 200: connection, ...failures },
  }),
  connect: route({
    method: "POST",
    path: connect,
    summary: "Connect a GitHub installation",
    request: z.strictObject({
      installationId: z
        .string()
        .regex(/^[1-9][0-9]{0,19}$/)
        .optional(),
    }),
    responses: {
      200: z.union([
        z.object({ authorizationUrl: z.string() }),
        z.object({ installationUrl: z.string() }),
      ]),
      400: errorBody,
      ...failures,
    },
  }),
  settings: route({
    method: "GET",
    path: app,
    summary: "Read GitHub App setup and permissions",
    responses: { 200: settings, 403: denied },
  }),
  configure: route({
    method: "POST",
    path: app,
    summary: "Configure the GitHub App",
    request: gitHubAppSchema.partial({
      privateKeyPem: true,
      clientSecret: true,
      webhookSecret: true,
    }),
    responses: {
      200: z.union([z.object({ configured: z.literal(true) }), z.object({ redirect: z.string() })]),
      400: errorBody,
      429: errorBody,
      ...failures,
    },
  }),
  rotate: route({
    method: "POST",
    path: "/api/workspaces/github-app/webhook-secret",
    summary: "Rotate the GitHub webhook secret",
    responses: {
      200: z.object({ rotated: z.literal(true) }),
      403: denied,
      409: pending,
      502: pending,
      503: pending,
    },
  }),
};

const signIn = z.object({
  id: z.string(),
  provider: z.string(),
  kind: z.enum(["browser", "device", "token"]),
  label: z.string(),
  description: z.string(),
  link: z.object({ label: z.string(), url: z.string() }),
  notice: z.object({ text: z.string(), url: z.string() }).optional(),
});
const installedAgent = z.object({
  id: z.string(),
  label: z.string(),
  signIns: z.array(signIn),
  models: z
    .array(z.object({ id: z.string(), label: z.string(), efforts: z.array(z.string()) }))
    .optional(),
  supports: z.object({
    accountRules: z.boolean(),
    extraUsage: z.boolean(),
    review: z.boolean(),
  }),
});
export const agentsContract = route({
  method: "GET",
  path: "/api/agents",
  summary: "List installed agents and their capabilities",
  responses: {
    200: z.object({ admin: z.boolean(), agents: z.array(installedAgent) }),
    405: errorBody,
  },
});
export const HTTP_CONTRACTS: readonly RouteContract[] = [
  ...Object.values(gitHubContracts),
  agentsContract,
];
