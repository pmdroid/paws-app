import { PluginSwitch, ProjectEdit, ProjectOverride, SESSION_DONE } from "../db";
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

const strings = z.preprocess(
  (input) =>
    Array.isArray(input) ? input.filter((value) => typeof value === "string") : undefined,
  names.optional(),
);
const field = text.optional().catch(undefined);
const hookAction = z.discriminatedUnion("action", [
  z.object({ action: z.literal("remove"), id: field }),
  z.object({
    action: z.literal("add"),
    event: z.preprocess((input) => (typeof input === "string" ? input.trim() : input), event),
    matcher: field,
    command: text.catch(""),
    skill: field,
    agents: strings,
    timeoutSeconds: z.preprocess(
      (value) => (value === undefined || typeof value === "string" ? value : Number(value) || 0),
      z.union([text, number]).optional(),
    ),
  }),
]);
const skillAction = z.object({
  action: z.enum(["find", "add", "update", "agents", "remove"]),
  name: field,
  agents: strings,
  paths: strings,
  hooks: strings,
  source: z
    .union([
      text,
      z.object({ kind: z.literal("npm"), package: field, version: field, subfolder: field }),
      z.object({ kind: z.literal("git"), url: field, ref: field, subfolder: field }),
    ])
    .optional()
    .catch(undefined),
});
const foundHook = z.object({
  id: text,
  source: text,
  event: event.nullable(),
  label: text,
  matcher: text.nullable(),
  command: text,
  timeoutSeconds: number,
  reason: text.nullable(),
});
const foundSkill = z.object({
  path: text,
  name: text,
  description: text,
  added: flag,
  hooks: foundHook.array(),
});
const uploadErrors = {
  ...write,
  ...unavailable,
  404: errorBody,
  409: errorBody,
  411: errorBody,
  413: errorBody,
};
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
  changeHooks: route({
    method: "POST",
    path: "/api/settings/hooks",
    summary: "Add or remove a hook, or upload its script",
    request: hookAction,
    responses: {
      200: hooks.extend({
        notice: text,
        uploaded: z.object({ skill: text, path: text, command: text }).optional(),
      }),
      ...uploadErrors,
    },
  }),
  changeSkills: route({
    method: "POST",
    path: "/api/settings/skills",
    summary: "Find, install or manage workspace skills",
    request: skillAction,
    responses: {
      200: skills.extend({ found: foundSkill.array().optional() }),
      ...uploadErrors,
      502: errorBody,
    },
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
  groupFindings: route({
    method: "POST",
    path: "/api/settings/findings",
    summary: "Turn finding grouping on or off",
    request: findings.pick({ grouping: true }),
    responses: { 200: findings, ...write },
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

export const bodyErrors = {
  type: "Expected JSON",
  length: "Expected JSON",
  size: "Body too large",
  missing: "Missing body",
};
const revisionSchema = z.number().int().nonnegative();
export const save = z.strictObject({
  id: z.string(),
  expectedRevision: revisionSchema,
  values: z.record(z.string(), z.unknown()),
  secrets: z
    .record(
      z.string(),
      z
        .string()
        .trim()
        .regex(/^\S{1,8192}$/),
    )
    .optional(),
});
export const bind = z.strictObject({
  id: z.string(),
  slot: z.string(),
  version: revisionSchema,
  secret: z.string().optional(),
});
export const check = z.strictObject({ id: z.string() });

const record = z.record(z.string(), z.unknown());

const SaveValues = z.strictObject({
  pluginId: z.string(),
  // Invariant: Without a repository these are the values of the person who saves.
  repository: z.string().optional(),
  expectedRevision: z.number().int().nonnegative(),
  values: record,
});

const Press = z.strictObject({
  pluginId: z.string(),
  action: z.string(),
  // Invariant: The form as it is on the page. Left out: the saved one.
  values: record.optional(),
  secrets: z.record(z.string(), z.string()).optional(),
});

export const facts = z.array(z.object({ name: z.string(), text: z.string() }));
export const Result = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("status"),
    state: z.enum(["working", "limited", "rejected", "unreachable"]),
    facts,
  }),
  z.object({ kind: z.literal("message"), text: z.string() }),
  z.object({ kind: z.literal("open"), url: z.string() }),
]);

const pluginPath = "/api/settings/plugins";
const saved = z.object({ saved: z.literal(true) });
const pluginErrors = { ...write, ...unavailable, 404: errorBody, 409: errorBody };
const statusError = errorBody.extend({ status: number.optional() });
const changed = saved.extend({ revision: number });
const switched = z.object({ status: z.literal(200), revision: number, off: names });
const checked = Result.options[0].omit({ kind: true });
const scoped = changed.extend({
  values: record,
  note: text.optional(),
  checkAgain: flag.optional(),
});

const identity = z.object({ id: text, label: text });
const slot = identity.extend({ help: text.optional() });
const binding = slot.extend({
  input: z.enum(["line", "text", "file"]).optional(),
  version: number,
});
const pluginField = z.object({
  id: text,
  label: text.optional(),
  help: text.optional(),
  scope: z.enum(["workspace", "installation", "member", "repository"]).optional(),
  workspaceDefault: flag.optional(),
});
const values = z.record(text, z.json());
const settingSchema = z
  .object({ type: z.literal("object"), properties: values.optional() })
  .catchall(z.json());
const form = z.object({ schema: settingSchema, fields: pluginField.array(), defaults: values });
const action = identity.extend({
  kind: z.enum(["check", "connect", "run"]),
  confirm: text.optional(),
});
const status = z.object({ connected: flag.optional(), facts }).nullable().optional();
const member = form.extend({ revision: number, values, status, actions: action.array() });
const row = z.object({
  repository: text,
  revision: number,
  values,
  note: text.optional(),
  checkAgain: flag.optional(),
});
const repository = form.extend({ rows: row.array() });
const entry = identity.extend({
  version: text,
  package: text.optional(),
  state: z.enum(["running", "waiting_for_restart", "failed", "off"]).optional(),
  reason: text.optional(),
  runningVersion: text.nullable().optional(),
  schemaVersion: number.optional(),
  schema: z.union([settingSchema, z.literal(false)]),
  scope: z.enum(["workspace", "installation"]).optional(),
  fields: pluginField.array().optional(),
  restartRequired: flag,
  repositoryKeys: names,
  ownSettings: flag,
  canEdit: flag,
  problem: text.optional(),
  secrets: slot.array().optional(),
  revision: number,
  workspace: values,
  defaults: values,
  bindings: binding.array(),
  canCheck: flag,
  probeFolders: identity.array().optional(),
  defaultProvider: z.object({ current: text.nullable(), choices: identity.array() }).optional(),
  status,
  actions: action.array().optional(),
  presets: slot.extend({ values }).array().optional(),
  links: z.array(z.object({ label: text, url: text })).optional(),
  copy: z
    .array(
      z.object({
        id: z.enum(["webhook-url", "callback-url"]),
        label: text,
        value: text.nullable(),
      }),
    )
    .optional(),
  member: member.optional(),
  repository: repository.optional(),
});
const switches = z.object({
  revision: number,
  entries: identity.extend({ enabled: flag }).array(),
});
const pluginHealth = z.object({
  state: z.enum(["working", "attention", "failing"]),
  checkedAt: number.nullable(),
  text: text.optional(),
  fix: text.optional(),
});
const audit = z.object({
  id: number,
  actorId: text.nullable(),
  actorName: text.nullable(),
  action: text,
  subject: text,
  createdAt: number,
});
const role = z.object({ tools: names, notes: names });
const access = z
  .object({
    commit: text,
    agent: names,
    checks: names,
    preview: names,
    implementer: role,
    reviewer: role,
  })
  .nullable();
const listing = z
  .union([
    z.object({ entries: entry.array(), repositories: names.optional(), switches }),
    z.strictObject({ entries: z.array(z.strictObject({ id: text, label: text, member })) }),
    z.object({ health: z.record(text, pluginHealth) }),
    z.object({ log: audit.array() }),
    z.object({ access }),
  ])
  .meta({ $id: "urn:paws:plugin-settings-listing" });

const projectPath = "/api/settings/plugins/projects";
const projectView = z
  .object({
    tracker: text,
    trackerLabel: text,
    revision: z.int(),
    ceiling: z.int().nullable(),
    defaults: z.object({ sessionDone: z.enum(SESSION_DONE), sessionQuietMinutes: z.int() }),
    projects: z.array(
      z.object({
        id: text,
        name: text,
        teams: names,
        lead: text.nullable(),
        repositories: names,
        override: ProjectOverride,
      }),
    ),
  })
  .meta({ $id: "urn:paws:project-controls" });
export const pluginContracts = {
  projects: route({
    method: "GET",
    path: projectPath,
    summary: "Read tracker projects, inherited session defaults and running limits",
    responses: { 200: projectView, ...pluginErrors },
  }),
  editProject: route({
    method: "PUT",
    path: projectPath,
    summary: "Change a project override or the project running ceiling",
    request: ProjectEdit,
    responses: { 200: projectView, ...pluginErrors },
  }),
  list: route({
    method: "GET",
    path: pluginPath,
    summary: "Read plugin settings, health, audit history or repository access",
    responses: { 200: listing, ...pluginErrors },
  }),
  save: route({
    method: "PUT",
    path: pluginPath,
    summary: "Save plugin settings or switch a plugin on or off",
    request: z.union([PluginSwitch, save]),
    responses: {
      200: z.union([changed, switched]),
      ...pluginErrors,
      403: statusError,
      409: statusError,
    },
  }),
  bind: route({
    method: "POST",
    path: pluginPath,
    summary: "Check a plugin or update its binding",
    request: z.union([check, bind]),
    responses: { 200: z.union([saved, checked]), ...pluginErrors },
  }),
  remove: route({
    method: "DELETE",
    path: pluginPath,
    summary: "Remove a plugin binding",
    request: bind,
    responses: { 200: saved, ...pluginErrors },
  }),
  actions: route({
    method: "POST",
    path: "/api/settings/plugins/actions",
    summary: "Run a plugin action",
    request: Press,
    responses: {
      200: z.object({ result: Result }),
      ...pluginErrors,
      502: errorBody,
      504: errorBody,
    },
  }),
  values: route({
    method: "PUT",
    path: "/api/settings/plugins/values",
    summary: "Save member or repository plugin values",
    request: SaveValues,
    responses: { 200: scoped, ...pluginErrors },
  }),
};
export const HTTP_CONTRACTS: readonly RouteContract[] = [
  ...Object.values(workflowContracts),
  ...Object.values(pluginContracts),
];
