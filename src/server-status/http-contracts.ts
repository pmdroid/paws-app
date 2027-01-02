import { z } from "zod";
import { route, errorBody, type RouteContract } from "../http-contract";

const text = z.string();
const flag = z.boolean();
const plugin = z.enum(["ready", "restart", "missing"]);
const account = z.object({
  agent: text,
  type: z.enum(["subscription", "api_key", "either"]),
  state: z.enum(["wrong_type", "missing", "expired"]),
});
const setup = z.object({
  role: z.enum(["admin", "member"]),
  codeHost: flag,
  issueVms: flag,
  issueVmAllowance: flag,
  vmProviders: z.array(text),
  agent: flag,
  delegated: flag,
  local: flag.optional(),
  dataFolder: text.optional(),
  workspacePays: flag.optional(),
  accountNeeds: z.array(account).optional(),
  plugins: z.object({ codeHost: plugin, agent: plugin, place: plugin }).optional(),
});
const check = z.object({
  name: text,
  label: text.optional(),
  ok: flag,
  detail: text,
  fix: text.optional(),
  note: flag.optional(),
  warn: flag.optional(),
  owner: text.optional(),
  owned: flag.optional(),
  plugin: z
    .object({ id: text, label: text, version: text, checkedAt: z.number().nullable() })
    .optional(),
});
export const statusContracts = {
  setup: route({
    method: "GET",
    path: "/api/setup",
    summary: "Read setup progress",
    responses: { 200: setup, 401: errorBody, 403: errorBody, 405: errorBody, 503: errorBody },
  }),
  preview: route({
    method: "POST",
    path: "/api/questions/preview",
    summary: "Approve a preview",
    request: z.object({ itemId: text, runId: text, url: text, head: text }),
    responses: { 200: z.object({ ok: z.literal(true) }), 409: z.object({ ok: z.literal(false) }) },
  }),
  doctor: route({
    method: "GET",
    path: "/api/settings/doctor",
    summary: "Check workspace health",
    responses: { 200: z.object({ checks: z.array(check) }), 403: errorBody, 405: errorBody },
  }),
};
export const HTTP_CONTRACTS: readonly RouteContract[] = Object.values(statusContracts);
