import { z } from "zod";
import { route, errorBody, type RouteContract } from "../http-contract";

const SETTINGS = {
  tier: z.enum(["core", "episodic"]).optional(),
  triggers: z.array(z.string()).max(50).optional(),
  scope_globs: z.array(z.string()).max(50).optional(),
  expires_at: z.string().max(100).optional(),
  expires_note: z.string().max(2_000).optional(),
};
const EDIT = z.object({
  operations: z.array(
    z.discriminatedUnion("action", [
      z.object({ action: z.literal("add"), content: z.string(), ...SETTINGS }),
      z.object({ action: z.literal("set"), id: z.string().min(1).max(64), ...SETTINGS }),
      z.object({ action: z.literal("patch"), old_text: z.string(), content: z.string() }),
      z.object({
        action: z.literal("remove"),
        old_text: z.string().default(""),
        id: z.string().min(1).max(64).optional(),
      }),
    ]),
  ),
});
export const ORIGIN = z.union([
  z.strictObject({ itemId: z.string().min(1).max(64) }),
  z.strictObject({ actorId: z.string().min(1).max(64) }),
]);
const FORGET = z.object({
  by: ORIGIN,
  revision: z.number().int().nonnegative(),
  entries: z
    .array(z.object({ id: z.string().min(1).max(64), action: z.enum(["remove", "revert"]) }))
    .min(1)
    .max(1_000),
});
const UNDO = z.object({ changeId: z.string().min(1).max(64) });

const scope = z.object({ id: z.string(), kind: z.enum(["user", "repository", "project"]) });
const summary = scope.extend({ name: z.string(), size: z.number(), limit: z.number() });
const meta = z.object({
  tier: z.enum(["core", "episodic"]),
  triggers: z.array(z.string()),
  scopeGlobs: z.array(z.string()),
  expiresAt: z.number().nullable(),
  expiresNote: z.string().nullable(),
});
const label = z.object({ item: z.string().nullable(), actor: z.string().nullable() });
const change = label.extend({
  id: z.string(),
  entryId: z.string(),
  action: z.enum(["add", "patch", "remove"]),
  before: z.string().nullable(),
  after: z.string().nullable(),
  beforeMeta: meta.partial().nullable(),
  afterMeta: meta.partial().nullable(),
  at: z.number(),
  undoable: z.boolean(),
});
const fault = z.object({
  code: z.enum(["full", "too_long", "no_match", "many_match"]).nullable(),
  line: z.string(),
  size: z.number().optional(),
  limit: z.number().optional(),
});
const notebook = scope.extend({
  revision: z.number(),
  size: z.number(),
  limit: z.number(),
  episodicSize: z.number(),
  episodicLimit: z.number(),
  entries: z.array(
    meta.extend({ id: z.string(), body: z.string(), updatedAt: z.number(), expired: z.boolean() }),
  ),
  origins: z.array(
    z.object({
      by: z.union([z.object({ itemId: z.string() }), z.object({ actorId: z.string() })]),
      label: z.string(),
    }),
  ),
  changes: z.array(change),
});
const preview = z.object({
  by: ORIGIN,
  revision: z.number(),
  entries: z.array(
    z.object({
      id: z.string(),
      lineage: z.enum(["single", "mixed", "removed"]),
      body: z.string(),
      others: z.array(label),
      earlier: z.string().nullable(),
    }),
  ),
});
const path = "/api/notebooks/:kind/:id";
const forgetPath = "/api/notebooks/:kind/:id/forget";
const errors = { 404: errorBody, 405: errorBody };
const mutations = {
  200: notebook,
  400: errorBody,
  ...errors,
  409: errorBody.extend({ operation: z.number().nullable(), fault, notebook }),
};
export const notebookContracts = {
  list: route({
    method: "GET",
    path: "/api/notebooks",
    summary: "List visible notebooks",
    responses: { 200: z.object({ notebooks: z.array(summary) }), 405: errorBody },
  }),
  read: route({
    method: "GET",
    path,
    summary: "Read a notebook and its history",
    responses: { 200: notebook, ...errors },
  }),
  edits: route({
    method: "POST",
    path: "/api/notebooks/:kind/:id/edits",
    summary: "Edit notebook entries",
    request: EDIT,
    responses: mutations,
  }),
  undo: route({
    method: "POST",
    path: "/api/notebooks/:kind/:id/undo",
    summary: "Undo a notebook change",
    request: UNDO,
    responses: mutations,
  }),
  preview: route({
    method: "GET",
    path: forgetPath,
    summary: "Preview entries from an item or actor",
    responses: { 200: preview, 400: errorBody, ...errors },
  }),
  forget: route({
    method: "POST",
    path: forgetPath,
    summary: "Remove or revert selected notebook entries",
    request: FORGET,
    responses: mutations,
  }),
};
export const HTTP_CONTRACTS: readonly RouteContract[] = Object.values(notebookContracts);
