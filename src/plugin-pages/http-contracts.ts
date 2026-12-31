import { z } from "zod";
import { PLUGIN_FIELD_KINDS, PLUGIN_PAGE_PROBLEMS, PLUGIN_PRESS_KINDS } from "../dashboard";
import { errorBody, route, type RouteContract } from "../http-contract";
import { PAGE_ICONS } from "../plugins";

const text = z.string();
const number = z.number();
const link = { plugin: text, title: text, icon: z.enum(PAGE_ICONS) };
const field = z.object({
  name: text,
  kind: z.enum(PLUGIN_FIELD_KINDS),
  required: z.boolean(),
  schema: z.record(text, z.unknown()),
});
const button = z.object({
  id: text,
  label: text,
  question: text.nullable(),
  fields: field.array(),
});
const page = z.object({
  ...link,
  fields: field.array(),
  columns: text.array(),
  filters: text.array(),
  sort: z.object({ by: text, order: z.enum(["up", "down"]) }).nullable(),
  buttons: button.array(),
});
const work = z.object({ key: text, title: text });
const row = z.object({
  id: number,
  revision: number,
  repository: text.nullable(),
  createdAt: number,
  updatedAt: number,
  values: z.record(text, z.unknown()),
  links: z.record(text, text),
  work: z.record(text, work.nullable()),
  items: work.array(),
  helper: z.object({ state: z.enum(["running", "stopped"]), message: text }).nullable(),
  buttons: text.array(),
});
const kind = z.enum(PLUGIN_PRESS_KINDS);
const press = z.object({ at: number, person: text, button: text, kind });
const problem = errorBody.extend({ problem: z.enum(PLUGIN_PAGE_PROBLEMS) });
const refused = { 400: problem, 403: problem, 404: problem, 409: problem };

export const pageContracts = {
  list: route({
    method: "GET",
    path: "/api/plugin-pages",
    summary: "List the pages of running plugins that this person may open",
    responses: { 200: z.object({ pages: z.object(link).array() }) },
  }),
  page: route({
    method: "GET",
    path: "/api/plugin-pages/:plugin",
    summary: "Read the rows of a plugin's page",
    responses: {
      200: z.object({ page, rows: row.array(), total: number, next: text.nullable() }),
      ...refused,
    },
  }),
  row: route({
    method: "GET",
    path: "/api/plugin-pages/:plugin/rows/:row",
    summary: "Read one row of a plugin's page",
    responses: { 200: z.object({ page, row, presses: press.array() }), ...refused },
  }),
  helper: route({
    method: "POST",
    path: "/api/plugin-pages/:plugin/rows/:row/helper",
    summary: "Ask the helper of a plugin again about one row",
    responses: { 200: z.object({ page, row, presses: press.array() }), ...refused },
  }),
  press: route({
    method: "POST",
    path: "/api/plugin-pages/:plugin/press",
    summary: "Press a button on a row of a plugin's page",
    request: z.strictObject({
      id: z.uuid(),
      row: number.int().positive(),
      revision: number.int(),
      button: text.max(64),
      form: z.record(text, z.unknown()),
    }),
    responses: {
      200: z.object({
        result: z.object({ kind, message: text.nullable() }),
        page,
        row: row.nullable(),
      }),
      ...refused,
    },
  }),
};
export const HTTP_CONTRACTS: readonly RouteContract[] = Object.values(pageContracts);
