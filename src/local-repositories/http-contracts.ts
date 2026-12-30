import { z } from "zod";
import { route, errorBody, type RouteContract } from "../http-contract";
import { AcceptLocalChangeSchema, FOLDER_REFUSALS } from "./types";

const text = z.string();
const nullable = text.nullable();
const profile = z.strictObject({
  agent: text.min(1).max(100),
  model: text.min(1).max(200).nullable(),
});
const folder = z.object({
  name: text,
  path: text,
  open: z.boolean(),
  git: z.boolean(),
  refusal: nullable,
  added: z.boolean(),
});
const listing = z.object({
  ok: z.literal(true),
  folder,
  parent: nullable,
  folders: folder.array(),
  more: z.boolean(),
});
const change = z
  .object({
    itemId: text,
    baseSha: text,
    headSha: text,
    folder: z.object({ name: text, branch: text, removed: z.boolean() }),
    suggestedBranch: text,
    accepted: z.object({ branch: text, at: z.number().nullable() }).nullable(),
    lockFile: nullable,
    moreWork: z.object({ key: text, title: text }).nullable(),
    commitCount: z.number(),
    commits: z.array(z.object({ sha: text, subject: text })),
    fileCount: z.number(),
    files: z.array(
      z.object({ path: text, added: z.number().nullable(), removed: z.number().nullable() }),
    ),
    diff: nullable,
  })
  .nullable();
const refused = z.literal("refused");
const result = z.union([
  z.object({ outcome: z.literal("accepted"), branch: text, head: text, lockFile: text.optional() }),
  z.object({
    outcome: refused,
    reason: z.enum([
      "bad_name",
      "branch_exists",
      "source_moved",
      "outdated_review",
      "not_writable",
    ]),
  }),
  z.object({ outcome: refused, reason: z.literal("locked"), lockFile: text }),
  z.object({
    outcome: refused,
    reason: z.literal("folder"),
    check: z.object({ usable: z.literal(false), reason: z.enum(FOLDER_REFUSALS), message: text }),
  }),
]);
const access = { 401: errorBody, 403: errorBody };
const denied = errorBody.extend({
  reason: z.enum([...FOLDER_REFUSALS, "invalid", "taken"]).optional(),
});
const path = "/api/local-repositories";
const localChange = "/api/work/local-change";
const inspection = z.strictObject({
  path: text,
  branch: nullable.default(null),
  proposal: z
    .strictObject({
      head: text.regex(/^[a-f0-9]{40}$/),
      implementer: profile.optional(),
      reviewer: profile.optional(),
      command: z.array(text.min(1).max(250)).min(1).max(32).optional(),
    })
    .optional(),
});
const preview = z.object({
  ok: z.literal(true),
  branch: text,
  head: text,
  config: z.enum(["missing", "invalid", "valid"]),
  checks: z.enum(["missing", "invalid", "valid"]),
  agents: text.array(),
  roles: z.array(
    z.object({
      role: z.enum(["implementer", "reviewer"]),
      agent: text,
      model: nullable,
      provider: nullable,
    }),
  ),
  checkIds: text.array(),
  patch: text.optional(),
  approval: text.optional(),
  setupBranch: text.optional(),
  proposalUrl: text.optional(),
});
export const localRepositoryContracts = {
  apply: route({
    method: "PUT",
    path: "/api/local-repositories/inspect",
    summary: "Create an approved setup branch without touching the checkout",
    request: inspection
      .required({ proposal: true })
      .extend({ approval: text.regex(/^[a-f0-9]{64}$/) }),
    responses: { 200: preview, 400: denied, ...access, 500: errorBody },
  }),
  list: route({
    method: "GET",
    path,
    summary: "List the local owner’s registered folders",
    responses: {
      200: z.object({ folders: z.array(z.object({ id: text, name: text, branch: text })) }),
      ...access,
    },
  }),
  inspect: route({
    method: "POST",
    path: "/api/local-repositories/inspect",
    summary: "Inspect the committed policy of a candidate local folder",
    request: inspection,
    responses: {
      200: preview,
      400: denied,
      ...access,
      500: errorBody,
    },
  }),
  register: route({
    method: "POST",
    path,
    summary: "Register a local folder",
    request: z.object({
      path: text,
      name: nullable.default(null),
      branch: nullable.default(null),
      expectedHead: z
        .string()
        .regex(/^[a-f0-9]{40}$/)
        .optional(),
    }),
    responses: {
      201: z.object({ id: text, name: text, branch: text }),
      400: denied,
      ...access,
      500: errorBody,
    },
  }),
  browse: route({
    method: "POST",
    path: "/api/local-repositories/browse",
    summary: "Browse local folders",
    request: z.object({ path: nullable }),
    responses: { 200: listing, 400: errorBody, ...access, 500: errorBody },
  }),
  remove: route({
    method: "DELETE",
    path: "/api/local-repositories/:id",
    summary: "Remove a local folder",
    responses: { 200: z.object({ ok: z.literal(true) }), ...access, 404: errorBody },
  }),
  change: route({
    method: "GET",
    path: localChange,
    summary: "Review a local change",
    responses: { 200: change, 401: errorBody, 500: errorBody },
  }),
  accept: route({
    method: "POST",
    path: localChange,
    summary: "Accept a local change",
    request: AcceptLocalChangeSchema,
    responses: { 200: result, 400: errorBody, ...access, 500: errorBody },
  }),
};
export const HTTP_CONTRACTS: readonly RouteContract[] = Object.values(localRepositoryContracts);
