import { z } from "zod";
import { WORKFLOW_MACHINES, WORKFLOW_RUN_SHOWN_STATES, WORKFLOW_STEP_STATES } from "../core";
import { PLUGIN_FIELD_KINDS, WORK_STATUS } from "../dashboard";
import { errorBody, route, type RouteContract } from "../http-contract";

const text = z.string();
const maybe = text.nullable();
const number = z.number();
const values = z.record(text, z.unknown());
const run = z.object({
  ...{ id: text, team: maybe, workflow: text, workflowTitle: text, title: text },
  ...{ state: z.enum(WORKFLOW_RUN_SHOWN_STATES), since: number, waitsForMe: z.boolean() },
});
const work = z.object({ key: text, title: text }).nullable();
const shown = z.object({
  ...{ title: maybe, link: maybe, hidden: number },
  parts: z.object({ label: text, text: maybe, at: number.nullable() }).array(),
  things: z
    .object({ id: text, title: text, link: maybe, work, group: maybe, count: number.nullable() })
    .array(),
});
const form = z.object({
  fields: z
    .object({
      ...{ name: text, kind: z.enum(PLUGIN_FIELD_KINDS), required: z.boolean(), schema: values },
    })
    .array(),
  value: values,
});
const step = z.object({
  ...{ name: text, title: text, after: text.array(), state: z.enum(WORKFLOW_STEP_STATES) },
  ...{ optional: z.boolean(), tries: number, result: shown.nullable() },
  says: z.object({ line: text, detail: maybe }).nullable(),
  looked: z.object({ commands: text.array(), commit: maybe }).nullable(),
  ...{ choice: maybe, reason: maybe, hint: maybe, by: maybe, mayRetry: z.boolean() },
  ...{ write: form.nullable(), worked: form.nullable() },
});
const page = run.extend({
  ...{ generatedAt: text, status: WORK_STATUS },
  ...{ revision: number, open: z.boolean(), replacedBy: maybe, why: maybe, blocked: maybe, work },
  file: z.object({ path: text, commit: maybe, link: maybe }).nullable(),
  trigger: z.object({ title: text, shown }),
  steps: step.array(),
  asks: z
    .object({
      ...{ step: text, title: text, show: shown, form: form.nullable(), notes: shown.array() },
      ...{ missing: text.array(), mayAskAgain: z.boolean() },
      buttons: z.object({ choice: text, label: text }).array(),
    })
    .array(),
  machines: z.object({ step: text, title: text, repository: maybe, minutes: number }).array(),
});

const seen = number.int().nonnegative();
const name = text.min(1).max(30);
const filled = z.record(text.max(100), z.unknown());
const press = z.discriminatedUnion("do", [
  z.strictObject({
    ...{ do: z.literal("press"), seen, step: name, choice: text.max(100) },
    ...{ value: filled.optional(), belongsTo: text.max(20).optional() },
  }),
  z.strictObject({ do: z.literal("again"), seen, step: name, hint: text.max(2000).optional() }),
  z.strictObject({ do: z.enum(["write", "it-worked"]), seen, step: name, value: filled }),
  z.strictObject({ do: z.literal("machine"), seen, step: name, go: z.boolean() }),
  z.strictObject({ do: z.literal("retry"), seen, step: name }),
  z.strictObject({ do: z.literal("stop"), seen }),
]);
const file = z.object({
  ...{ id: text, team: maybe, path: text, link: maybe, title: maybe, problem: maybe },
  triggers: z
    .object({ title: text, settings: z.object({ name: text, value: text }).array() })
    .array(),
  runs: z.boolean(),
});
const team = {
  people: text.max(100).array().max(500),
  repositories: text.max(300).array().max(200),
  machines: z.enum(WORKFLOW_MACHINES),
};
const settings = z.object({
  ...{ repository: maybe, repositories: text.array() },
  people: z.object({ id: text, name: text }).array(),
  teams: z.object({ ...team, name: text, machinesBy: maybe }).array(),
});
const none = { 404: errorBody };
const admins = { 400: errorBody, 403: errorBody, 409: errorBody };

export const workflowContracts = {
  overview: route({
    method: "GET",
    path: "/api/workflows",
    summary: "Read the workflow files and the last commit that Paws read",
    responses: {
      200: z.object({
        source: z
          .object({ repository: text, commit: maybe, link: maybe, readAt: number.nullable() })
          .extend({ problem: maybe })
          .nullable(),
        ...{ files: file.array(), teams: text.array() },
      }),
    },
  }),
  read: route({
    method: "POST",
    path: "/api/workflows/read",
    summary: "Read the workflow files again soon",
    responses: { 200: z.object({ ok: z.literal(true) }), 403: errorBody },
  }),
  waiting: route({
    method: "GET",
    path: "/api/workflows/waiting",
    summary: "Count the workflow runs that wait for this person",
    responses: { 200: z.object({ count: number }) },
  }),
  runs: route({
    method: "GET",
    path: "/api/workflows/runs",
    summary: "List the workflow runs that this person may see, 50 at a time",
    responses: { 200: z.object({ runs: run.array(), next: maybe }), 400: errorBody },
  }),
  run: route({
    method: "GET",
    path: "/api/workflows/runs/:run",
    summary: "Read one workflow run",
    responses: { 200: page, ...none },
  }),
  press: route({
    method: "POST",
    path: "/api/workflows/runs/:run",
    summary: "Decide, retry, write or stop something in a workflow run",
    request: press,
    responses: {
      200: z.discriminatedUnion("kind", [
        z.object({ kind: z.enum(["saved", "changed"]), page }),
        z.object({ kind: z.literal("refused"), reason: text }),
      ]),
      ...{ 400: errorBody, ...none },
    },
  }),
  settings: route({
    method: "GET",
    path: "/api/workflows/settings",
    summary: "Read the configuration repository and the teams for workflows",
    responses: { 200: settings, 403: errorBody },
  }),
  source: route({
    method: "PUT",
    path: "/api/workflows/source",
    summary: "Choose the repository that holds the workflow files",
    request: z.strictObject({ repository: text.max(300).nullable() }),
    responses: { 200: settings, ...admins },
  }),
  saveTeam: route({
    method: "PUT",
    path: "/api/workflows/teams/:team",
    summary: "Add or change a team for workflows",
    request: z.strictObject(team),
    responses: { 200: settings, ...admins },
  }),
  removeTeam: route({
    method: "DELETE",
    path: "/api/workflows/teams/:team",
    summary: "Remove a team for workflows",
    responses: { 200: settings, ...admins },
  }),
};
export const HTTP_CONTRACTS: readonly RouteContract[] = Object.values(workflowContracts);
