import { z } from "zod";
import { errorBody, route, type RouteContract } from "../http-contract";
import { MAIN_MOVED, MERGE_ORDERS, parseExperimentalSettings } from "../config";
import { HOOK_EVENTS } from "../core";

const text = z.string(),
  number = z.number(),
  flag = z.boolean(),
  names = text.array();
const read = { 403: errorBody, 405: errorBody };
const write = { ...read, 400: errorBody };
const unavailable = { 503: errorBody };
const brief = z.object({ template: text.nullable(), defaultTemplate: text, placeholders: names });
const preview = z.object({
  identifier: text,
  text,
  total: number,
  sections: z.array(z.object({ name: text, characters: number })),
});
const event = z.enum(HOOK_EVENTS);
const hooks = z.object({
  hooks: z.array(
    z.object({
      id: text,
      event,
      matcher: text.nullable(),
      command: text,
      timeoutSeconds: number,
      agents: names,
      skill: text.nullable(),
    }),
  ),
  events: z.array(z.object({ id: event, label: text })),
  skills: z.array(z.object({ name: text, agents: names })),
  limit: number,
  limitBytes: number,
});
const source = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("npm"), package: text, subfolder: text.optional() }),
  z.object({ kind: z.literal("git"), url: text, ref: text.optional(), subfolder: text.optional() }),
  z.object({ kind: z.literal("upload"), folder: text }),
]);
const roots = z.object({ projects: z.record(text, z.object({ root: text })) });
const skills = z.object({
  skills: z.array(
    z.object({
      name: text,
      source,
      version: text,
      sha256: text,
      sizeBytes: number,
      agents: names,
      createdAt: number,
      updatedAt: number,
      removedAt: number.nullable(),
    }),
  ),
  rollouts: z.array(
    z.object({
      name: text,
      total: number,
      upToDate: number,
      installing: names,
      waiting: z.array(z.object({ runner: text, tasks: number })),
      outOfDate: names,
      failed: names,
    }),
  ),
  updates: z.record(text, text).optional(),
  limitBytes: number,
  projectRoots: roots.optional(),
  notice: text.optional(),
});
const ci = z.object({
  ciFixAttempts: number,
  source: z.object({ source: z.literal("environment"), variable: text }).optional(),
});
const merging = ci.extend({
  default: z.object({ order: z.enum(MERGE_ORDERS), mainMoved: z.enum(MAIN_MOVED) }),
  autoApproveHighRisk: flag,
  overlapHold: flag,
  parallel: number.optional(),
  conflictProneAfter: number,
  conflictProneDays: number,
  riskGate: z.object({ on: flag, reason: text.optional() }).optional(),
  upToDateRule: names.optional(),
  hotFiles: z
    .array(
      z.object({
        repository: text,
        path: text,
        conflicts: number,
        items: names,
        held: flag.optional(),
        holds: z.array(z.object({ held: text, holder: text })).optional(),
      }),
    )
    .optional(),
});
const queue = z.object({ startTimeoutHours: number, maxRunningPerOwner: number.nullable() });
const queueView = z.object({ queue, merge: ci, revision: text });
const findings = z.object({ grouping: flag, groupingTime: text });
const experimental = z.object({
  prLabelTool: flag,
  pullRequestArtifacts: flag,
  notebookFlush: flag,
});
export const workflowContracts = {
  brief: route({
    method: "GET",
    path: "/api/settings/brief",
    summary: "Read the workspace brief",
    responses: { 200: brief, ...read, ...unavailable },
  }),
  saveBrief: route({
    method: "PUT",
    path: "/api/settings/brief",
    summary: "Save or reset the workspace brief",
    request: brief.pick({ template: true }),
    responses: { 200: brief, ...write, ...unavailable },
  }),
  preview: route({
    method: "POST",
    path: "/api/settings/brief/preview",
    summary: "Preview a brief for a work item",
    request: z.object({ template: text, identifier: z.unknown().optional() }),
    responses: { 200: preview, ...write, 404: errorBody, 502: errorBody },
  }),
  hooks: route({
    method: "GET",
    path: "/api/settings/hooks",
    summary: "List hooks and events",
    responses: { 200: hooks, ...read },
  }),
  skills: route({
    method: "GET",
    path: "/api/settings/skills",
    summary: "List skills and rollouts",
    responses: { 200: skills, ...read },
  }),
  saveSkills: route({
    method: "PUT",
    path: "/api/settings/skills",
    summary: "Update project skill roots",
    request: z.object({ projectRoots: z.unknown().optional() }),
    responses: { 200: skills, ...write },
  }),
  merging: route({
    method: "GET",
    path: "/api/settings/merging",
    summary: "Read merge settings",
    responses: { 200: merging, ...read, ...unavailable },
  }),
  saveMerging: route({
    method: "PUT",
    path: "/api/settings/merging",
    summary: "Update merge policy",
    request: z.looseObject({ default: z.unknown().optional() }),
    responses: {
      200: merging,
      ...write,
      ...unavailable,
      400: errorBody.extend({ field: text.optional() }),
    },
  }),
  queue: route({
    method: "GET",
    path: "/api/settings/queue",
    summary: "Read queue settings",
    responses: { 200: queueView, ...read, ...unavailable },
  }),
  saveQueue: route({
    method: "PUT",
    path: "/api/settings/queue",
    summary: "Update queue settings",
    request: z.looseObject({ queue: z.unknown().optional(), revision: z.unknown().optional() }),
    responses: {
      200: queueView,
      ...write,
      ...unavailable,
      409: errorBody.extend({ revision: text }),
    },
  }),
  findings: route({
    method: "GET",
    path: "/api/settings/findings",
    summary: "Read finding grouping settings",
    responses: { 200: findings, ...read },
  }),
  saveFindings: route({
    method: "PUT",
    path: "/api/settings/findings",
    summary: "Change finding grouping time",
    request: findings.pick({ groupingTime: true }),
    responses: { 200: findings, ...write, ...unavailable },
  }),
  experimental: route({
    method: "GET",
    path: "/api/settings/experimental",
    summary: "Read experimental features",
    responses: { 200: experimental, ...read },
  }),
  saveExperimental: route({
    method: "PUT",
    path: "/api/settings/experimental",
    summary: "Change experimental features",
    request: z.preprocess(parseExperimentalSettings, experimental.partial()),
    responses: { 200: experimental, ...write },
  }),
};
export const HTTP_CONTRACTS: readonly RouteContract[] = Object.values(workflowContracts);
export const bodyErrors = {
  type: "Expected JSON",
  length: "Expected JSON",
  size: "Body too large",
  missing: "Missing body",
};
