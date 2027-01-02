import { z } from "zod";
import { STEP_ACTORS, STEP_MEANINGS } from "../core";
import { PLUGIN_PACKAGE_SOURCES } from "../db";
import { errorBody, route, type RouteContract } from "../http-contract";

const install = z.union([
  z.strictObject({
    package: z.string().max(214),
    source: z.literal("clone"),
    provider: z.string().max(64).optional(),
  }),
  z.strictObject({
    package: z.string().max(214),
    version: z.string().max(64),
    preview: z.literal(true).optional(),
    provider: z.string().max(64).optional(),
  }),
]);
const defaultProvider = z.strictObject({
  agent: z.string().max(64),
  provider: z.string().max(64),
});
const turnOn = z.strictObject({ package: z.string().max(214) });
const remove = z.strictObject({
  package: z.string().max(214),
  deleteData: z.literal(true).optional(),
});

const text = z.string(),
  flag = z.boolean(),
  source = z.enum(["clone", "npm"]).nullable();
const identity = z.object({ id: text, label: text, package: text });
const providers = identity.extend({ installed: flag, source }).array().optional();
const moved = identity
  .extend({ detection: text.optional(), kind: text, version: text.nullable(), source, providers })
  .array();
const manifest = identity.extend({
  kind: text,
  version: text,
  needs: text.array(),
  data: z.object({ name: text, version: z.number() }).array().optional(),
});
const plugin = manifest.extend({
  sha256: text,
  rebuildable: flag,
  installedAt: z.number(),
  rows: z.number().optional(),
  detection: text.optional(),
  automatic: flag.optional(),
  source: z.enum(PLUGIN_PACKAGE_SOURCES),
  state: z.enum(["running", "waiting_for_restart", "failed", "turned_off", "off"]),
  problem: text.nullable(),
});
const listing = z.object({
  moved,
  available: moved,
  canInstall: flag,
  needsRestart: flag,
  pluginsOff: flag,
  plugins: plugin.array(),
});
const who = z.enum(STEP_ACTORS).nullable();
const parts = z.object({
  check: flag,
  programs: z.object({ name: text, version: text, hosts: text.array() }).array(),
  events: text.array(),
  tools: z.object({ name: text, changes: flag }).array(),
  skills: text.array(),
  data: text.array(),
  page: text.nullable(),
  request: flag,
  requests: flag,
  signals: flag,
  triggers: text.array(),
  steps: z
    .object({
      ...{ title: text, by: z.enum(["code", "helper", "agent"]), outside: flag },
      states: z
        .object({
          ...{ name: text, line: text, outside: text.nullable(), detail: text.nullable() },
          means: z.enum(STEP_MEANINGS),
          facts: z
            .object({ name: text, kind: z.enum(["count", "public", "name", "text"]) })
            .array(),
          who,
        })
        .array(),
    })
    .array(),
  servers: flag,
});
const words = z.object({
  stages: text.array(),
  failures: z.object({ line: text, who }).array(),
});
const answer = z.union([
  z.object({
    preview: manifest.extend({ providers, parts: parts.optional(), words: words.optional() }),
  }),
  z.object({
    installed: manifest.pick({ package: true, version: true }),
    unchanged: flag.optional(),
  }),
]);
const path = "/api/settings/plugin-packages";
const denied = { 403: errorBody, 405: errorBody },
  errors = { ...denied, 400: errorBody };
export const packageContracts = {
  list: route({
    method: "GET",
    path,
    summary: "List installed and available plugin packages",
    responses: { 200: listing, ...denied },
  }),
  install: route({
    method: "POST",
    path,
    summary: "Preview or install a plugin package",
    request: install,
    responses: { 200: answer, ...errors, 408: errorBody, 413: errorBody, 503: errorBody },
  }),
  provider: route({
    method: "PUT",
    path,
    summary: "Set the default agent provider",
    request: defaultProvider,
    responses: { 200: z.object({ saved: z.literal(true) }), ...errors },
  }),
  turnOn: route({
    method: "PATCH",
    path,
    summary: "Turn on a plugin that Paws turned off",
    request: turnOn,
    responses: { 200: z.object({ turnedOn: z.literal(true) }), ...errors, 404: errorBody },
  }),
  remove: route({
    method: "DELETE",
    path,
    summary: "Remove a plugin package",
    request: remove,
    responses: {
      200: z.object({
        removed: z.literal(true),
        stops: z.enum(["now", "after_work", "at_restart"]),
      }),
      ...errors,
      404: errorBody,
    },
  }),
};
export const HTTP_CONTRACTS: readonly RouteContract[] = Object.values(packageContracts);
