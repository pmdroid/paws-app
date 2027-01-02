import { z } from "zod";
import { PROPOSED_PRIORITIES } from "../core";
import { WORK_SCHEDULE_STATES } from "../db";
import { errorBody, route, type RouteContract } from "../http-contract";
import { FLOW_WHYS } from "../issue-flows";

const text = z.string();
const nullable = text.nullable();
const form = z.object({
  canStart: z.boolean(),
  reason: nullable,
  repositories: text.array(),
  local: z
    .object({
      refusal: nullable,
      missing: z.enum(["agent", "machine"]).array(),
      empty: z.boolean(),
      folders: z.array(z.object({ id: text, name: text, branch: text })),
    })
    .optional(),
});
const started = z.object({
  itemId: text,
  key: text,
  created: z.boolean(),
  admission: z.enum(["queued", "accepted"]).optional(),
  waits: z.object({ message: text, path: nullable }).optional(),
});
const flow = z.object({
  run: text,
  title: text,
  file: nullable,
  why: z.enum(FLOW_WHYS),
  waits: z.object({ step: text, reason: nullable }).array().nullable(),
});
const proposal = z.object({
  itemId: text,
  key: text,
  version: z.number(),
  title: text,
  brief: text,
  acceptanceCriteria: nullable,
  repository: nullable,
  proposedPriority: z.enum(PROPOSED_PRIORITIES),
  proposedBy: text,
  proposedAt: z.number(),
  proposedByName: nullable,
  flow: flow.optional(),
  newIssue: z.object({ state: z.enum(["creating", "lost", "stopped"]), line: text }).optional(),
});
const retry = "Reload the dashboard and try again.";
const inputText = z
  .string({ error: "Title, brief and acceptance criteria must be text." })
  .nullish();
const choice = z.string({ error: "Choose a repository and a priority." }).nullish();
const input = z.object(
  {
    clientToken: z.string({ error: retry }).min(1, retry),
    title: inputText,
    brief: inputText,
    acceptanceCriteria: inputText,
    repository: choice,
    proposedPriority: choice,
  },
  { error: "Send the New work form as JSON." },
);
const edit = z.unknown().optional();
const wantedIssue = "Write the key or the address of the issue.";
const missingItem = "Send the proposal to change.";
const proposalInput = z.object({
  action: z
    .enum(["revise", "start", "dismiss"], { error: "Choose revise, start or dismiss." })
    .optional(),
  itemId: z.string({ error: missingItem }).min(1, missingItem).optional(),
  version: edit,
  fields: edit,
  clientToken: edit,
  title: edit,
  brief: edit,
  acceptanceCriteria: edit,
  repository: edit,
  proposedPriority: edit,
  /* Why: Only when Paws can't find the issue it may have made. Null has it make a new one. */
  lostIssue: z
    .string({ error: wantedIssue })
    .trim()
    .min(1, wantedIssue)
    .max(500, wantedIssue)
    .nullable()
    .optional(),
});
const key = text.min(1).max(200);
const relations = z.object({
  key,
  version: z.number().nonnegative().refine(Number.isInteger),
  dependsOn: key.array(),
  parentKey: key.nullable(),
});
const relationResult = relations.extend({
  ok: z.literal(true),
  readiness: z.enum(["ready", "blocked"]),
  blocking: text.array(),
});
const refused = errorBody.extend({
  reason: z
    .enum([
      "not_found",
      "actor",
      "work_finished",
      "dependency_cycle",
      "too_many_dependencies",
      "managed_relation",
      "parent_cycle",
      "stale_version",
      "unsafe_change",
    ])
    .optional(),
});
const failures = { 400: errorBody, 401: errorBody, 403: errorBody, 404: errorBody, 409: errorBody };
const schedule = z.object({
  id: text,
  workspaceId: text,
  userId: text,
  sourceItemId: text,
  itemId: text,
  title: text,
  brief: text,
  acceptanceCriteria: nullable,
  repository: nullable,
  frequency: z.enum(["daily", "weekly"]),
  localTime: text,
  timeZone: text,
  weekday: z.number(),
  state: z.enum(WORK_SCHEDULE_STATES),
  nextOccurrence: z.number().nullable(),
  failureReason: nullable,
});
const createSchedule = z.object({
  itemId: text,
  version: z.number(),
  frequency: text,
  localTime: text,
  timeZone: text,
});
const template = z.object({
  id: text,
  name: text,
  title: text,
  brief: text,
  acceptanceCriteria: nullable,
  repository: nullable,
});
const nameError = "Add a template name under 200 characters.";
const titleError = "Add a title under 200 characters.";
const briefError = "Describe the work under 16,384 characters.";
const criteria = z
  .string({ error: "The acceptance criteria must be text." })
  .trim()
  .max(16_384, "Keep the acceptance criteria under 16,384 characters.")
  .nullish();
const templateInput = z
  .object(
    {
      name: z.string({ error: nameError }).trim().min(1, nameError).max(200, nameError),
      title: z.string({ error: titleError }).trim().min(1, titleError).max(200, titleError),
      brief: z.string({ error: briefError }).trim().min(1, briefError).max(16_384, briefError),
      acceptanceCriteria: criteria,
      criteria: z.unknown().optional(),
      repository: z.unknown().optional(),
    },
    { error: "Send the template as JSON." },
  )
  .transform(({ criteria: alias, ...fields }) => ({
    ...fields,
    acceptanceCriteria: fields.acceptanceCriteria ?? alias ?? null,
  }))
  .pipe(
    z.object({
      name: text,
      title: text,
      brief: text,
      acceptanceCriteria: criteria.nonoptional(),
      repository: z.string({ error: "The repository must be text." }).trim().nullish(),
    }),
  )
  .transform((fields) => ({
    ...fields,
    acceptanceCriteria: fields.acceptanceCriteria || null,
    repository: fields.repository || null,
  }));
const archive = z.object({ itemId: text, version: z.number(), archived: z.boolean() });
const access = { 401: errorBody, 403: errorBody };
const templateErrors = { 400: errorBody, ...access, 404: errorBody };
const projectScope = z.object({
  source: text.min(1).max(128),
  installId: text.max(200),
  connectedAt: z.number(),
});
const routeErrors = { ...failures, 503: errorBody };
export const workContracts = {
  projects: route({
    method: "GET",
    path: "/api/work/project-routes",
    summary: "List accessible tracker projects and their code targets",
    responses: {
      200: projectScope
        .extend({
          label: text,
          next: nullable,
          revision: z.number(),
          projects: z.array(z.object({ id: text, name: text, repository: nullable })),
        })
        .nullable(),
      ...routeErrors,
    },
  }),
  bindProject: route({
    method: "PUT",
    path: "/api/work/project-routes",
    summary: "Route a tracker project to an approved code target",
    request: projectScope
      .extend({
        projectId: text.min(1).max(256),
        repository: text.min(1).max(256),
        expectedRevision: z.number().int().nonnegative(),
        cursor: text.max(2048).nullable(),
        enabled: z.boolean(),
      })
      .strict(),
    responses: { 200: z.object({ revision: z.number() }), ...routeErrors },
  }),
  form: route({
    method: "GET",
    path: "/api/work",
    summary: "Read New work options",
    responses: { 200: form, 401: errorBody },
  }),
  start: route({
    method: "POST",
    path: "/api/work",
    summary: "Start work with JSON or a multipart form",
    request: input,
    responses: {
      200: started,
      201: started,
      ...failures,
      409: errorBody.extend({ saved: text.optional() }),
      408: errorBody,
      413: errorBody,
      429: errorBody,
      503: errorBody,
    },
  }),
  proposals: route({
    method: "GET",
    path: "/api/work/proposals",
    summary: "List visible proposals",
    responses: { 200: z.object({ proposals: proposal.array() }), 401: errorBody, 403: errorBody },
  }),
  propose: route({
    method: "POST",
    path: "/api/work/proposals",
    summary: "Save, revise, start or dismiss a proposal",
    request: proposalInput,
    responses: { 200: proposal, 201: proposal, ...failures },
  }),
  relations: route({
    method: "PUT",
    path: "/api/work/relations",
    summary: "Set blockers and parent",
    request: relations,
    responses: {
      200: relationResult,
      400: refused,
      401: errorBody,
      403: refused,
      404: refused,
      409: refused,
    },
  }),
  schedules: route({
    method: "GET",
    path: "/api/work/schedules",
    summary: "List your work schedules",
    responses: { 200: z.object({ schedules: schedule.array() }), ...access },
  }),
  createSchedule: route({
    method: "POST",
    path: "/api/work/schedules",
    summary: "Schedule recurring proposals",
    request: createSchedule,
    responses: { 201: schedule, ...failures },
  }),
  updateSchedule: route({
    method: "PATCH",
    path: "/api/work/schedules/:id",
    summary: "Pause, resume or end a schedule",
    request: z.object({ action: z.enum(["pause", "resume", "end"]) }),
    responses: { 200: schedule, ...failures },
  }),
  templates: route({
    method: "GET",
    path: "/api/work/templates",
    summary: "List your work templates",
    responses: { 200: z.object({ templates: template.array() }), ...access },
  }),
  createTemplate: route({
    method: "POST",
    path: "/api/work/templates",
    summary: "Save a work template",
    request: templateInput,
    responses: { 201: template, ...templateErrors },
  }),
  updateTemplate: route({
    method: "PUT",
    path: "/api/work/templates/:id",
    summary: "Update a work template",
    request: templateInput,
    responses: { 200: template, ...templateErrors },
  }),
  removeTemplate: route({
    method: "DELETE",
    path: "/api/work/templates/:id",
    summary: "Remove a work template",
    responses: { 200: z.object({ ok: z.literal(true) }), ...access, 404: errorBody },
  }),
  archive: route({
    method: "PUT",
    path: "/api/work/archive",
    summary: "Archive or restore work",
    request: archive.extend({
      itemId: text.trim().min(1),
      version: z.number().nonnegative().refine(Number.isInteger),
    }),
    responses: {
      200: archive,
      ...failures,
      409: errorBody.extend({ stale: z.literal(true).optional() }),
    },
  }),
};
export const HTTP_CONTRACTS: readonly RouteContract[] = Object.values(workContracts);
