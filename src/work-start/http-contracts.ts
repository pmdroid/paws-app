import { z } from "zod";
import { PROPOSED_PRIORITIES } from "../core";
import { errorBody, route, type RouteContract } from "../http-contract";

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
const started = z.object({ itemId: text, key: text, created: z.boolean() });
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
export const workContracts = {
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
};
export const HTTP_CONTRACTS: readonly RouteContract[] = Object.values(workContracts);
