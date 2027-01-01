import { z } from "zod";
import { ISSUE_VM_STATES } from "../core";
import { errorBody, route, type RouteContract } from "../http-contract";
import { ISSUE_VM_PHASES } from "./phase";

const text = z.string(),
  num = z.number(),
  nullable = text.nullable();
const size = z.object({ vcpus: num, memoryGb: num, diskGb: num });
const spec = size.extend({
  diskGb: num.nullable(),
  packages: text.array(),
  probeAgent: text.optional(),
  probeProfiles: z
    .array(z.object({ agent: text, model: nullable, effort: text.optional() }))
    .optional(),
});
const vm = z.object({
  id: text,
  provider: text,
  state: z.enum(ISSUE_VM_STATES).exclude(["deleted"]),
  stateSince: num,
  createdAt: num,
  operation: nullable,
  spec: spec.nullable(),
  failure: nullable,
  identifier: nullable,
  title: text,
  memberName: nullable,
  hostRunnerName: nullable,
  runnerName: nullable,
  runnerId: nullable,
  own: z.boolean(),
  providerLabel: text.optional(),
  installed: z.literal(false).optional(),
  providerVmId: nullable.optional(),
  phase: z.enum(ISSUE_VM_PHASES).optional(),
  detail: nullable.optional(),
});
const list = z.object({
  vms: z
    .union([
      vm,
      vm
        .pick({
          identifier: true,
          title: true,
          state: true,
          phase: true,
          own: true,
          stateSince: true,
          installed: true,
        })
        .extend({ own: z.literal(true) }),
    ])
    .array(),
  allowance: z.object({ inUse: num, limit: num, grantEndsAt: num.nullable() }),
});
const grant = z.object({
  id: text,
  memberUserId: text,
  limit: num,
  endsAt: num,
  grantedBy: text,
  createdAt: num,
  revokedAt: num.nullable(),
});
const grantView = z.object({ grant });
const members = z.object({
  failingDeletes: z.array(
    z.object({
      id: text,
      itemId: nullable,
      memberUserId: text,
      provider: text,
      failure: nullable,
      since: num,
      retryAt: num.nullable(),
    }),
  ),
  members: z.array(
    z.object({
      userId: text,
      name: nullable,
      role: text,
      inUse: z.object({ creating: num, awake: num, asleep: num, total: num }),
      limit: num,
      grant: grant.nullable(),
    }),
  ),
});
const ownSpend = z.object({ month: text, spentUsd: num.nullable(), monthlyLimitUsd: num });
const priced = size.extend({ hourlyUsd: num.nullable(), stoppedHourlyUsd: num.nullable() });
const spend = ownSpend.extend({
  memberMonthlyLimitUsd: num,
  prices: z.record(text, num.nullable()),
  catalog: z.object({
    checkedAt: nullable,
    labels: z.record(text, text),
    sizes: z.record(text, priced.array()),
    limits: z.record(text, size.array()),
  }),
});
const order = text.array();
const denied = { 403: errorBody, 405: errorBody };
const invalid = { ...denied, 400: errorBody };
const jsonObject = "Expected a JSON object";
const member = "memberUserId is required";
const limit = "limit must be a whole number from 1 to 50";
const ends = "endsAt must be a time in milliseconds or an ISO date";
const grantInput = z.preprocess(
  (body) => (Array.isArray(body) ? {} : body),
  z.object(
    {
      memberUserId: z.string({ error: member }).min(1, member),
      limit: z.int({ error: limit }).min(1, limit).max(50, limit),
      endsAt: z
        .union([text, num])
        .transform((value) => (typeof value === "string" ? Date.parse(value) : value))
        .pipe(z.int({ error: ends })),
    },
    { error: jsonObject },
  ),
);
export const MAX_USD = 1_000_000;
const amount = num.min(0).max(MAX_USD).optional();
const spendInput = z.preprocess(
  (body) => (Array.isArray(body) ? {} : body),
  z
    .object(
      {
        monthlyLimitUsd: amount,
        memberMonthlyLimitUsd: amount,
      },
      { error: jsonObject },
    )
    .refine(
      (value) => Object.keys(value).length > 0,
      "Expected monthlyLimitUsd or memberMonthlyLimitUsd",
    ),
);
export const issueVmContracts = {
  list: route({
    method: "GET",
    path: "/api/runners/issue-vms",
    summary: "List visible issue VMs and own allowance",
    responses: { 200: list, 405: errorBody },
  }),
  members: route({
    method: "GET",
    path: "/api/settings/issue-vm/members",
    summary: "List member allowances and deletion failures",
    responses: { 200: members, ...denied },
  }),
  create: route({
    method: "POST",
    path: "/api/settings/issue-vm/grants",
    summary: "Grant a temporary VM allowance",
    request: grantInput,
    responses: { 201: grantView, ...invalid, 404: errorBody },
  }),
  revoke: route({
    method: "DELETE",
    path: "/api/settings/issue-vm/grants/:id",
    summary: "Revoke a temporary VM allowance",
    responses: { 200: grantView, ...denied, 404: errorBody },
  }),
  order: route({
    method: "GET",
    path: "/api/settings/issue-vm/provider-order",
    summary: "Read cloud VM provider order",
    responses: { 200: order, ...denied },
  }),
  saveOrder: route({
    method: "PUT",
    path: "/api/settings/issue-vm/provider-order",
    summary: "Set cloud VM provider order",
    request: order,
    responses: { 200: order, ...invalid },
  }),
  ownSpend: route({
    method: "GET",
    path: "/api/settings/issue-vm/own-spend",
    summary: "Read your monthly VM spend",
    responses: { 200: ownSpend, ...denied },
  }),
  spend: route({
    method: "GET",
    path: "/api/settings/issue-vm/spend",
    summary: "Read workspace VM spend and prices",
    responses: { 200: spend, ...denied },
  }),
  saveSpend: route({
    method: "PUT",
    path: "/api/settings/issue-vm/spend",
    summary: "Set workspace VM spending limits",
    request: spendInput,
    responses: { 200: spend, ...invalid },
  }),
};
export const HTTP_CONTRACTS: readonly RouteContract[] = Object.values(issueVmContracts);
