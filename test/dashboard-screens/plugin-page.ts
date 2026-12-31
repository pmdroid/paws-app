import findingsPlugin from "../../packages/plugin-findings/src";
import {
  PLUGIN_PAGES_PATH,
  type PluginPage,
  type PluginPageResponse,
  type PluginPageRow,
  type PluginPagesResponse,
  type PluginRowResponse,
} from "../../src/dashboard/src/plugin-pages";
import { fieldsOf } from "../../src/plugin-pages/read";
import { SCREEN_NOW, statusApi, type Screen } from "./screen";

const now = Date.parse(SCREEN_NOW);
const HOUR = 3_600_000;
/* Why: The page is the one the Findings plugin declares, so its pictures change with the plugin. */
const { page: declared, data } = findingsPlugin();
const { title, icon, columns, filters = [], sort = null, buttons = {} } = declared!;
const link = { plugin: "findings", title, icon };
const page: PluginPage = {
  ...{ ...link, columns: [...columns], filters: [...filters], sort },
  fields: fieldsOf(data![0]!.schema),
  buttons: Object.entries(buttons).map(([id, { label, question = null, form = {} }]) => ({
    ...{ id, label, question },
    fields: fieldsOf(form),
  })),
};

const open = {
  explanation:
    "The refund total is rounded for each line, so an order with many lines can pay back a few cents too much.",
  ...{ severity: "P1", status: "open", location: "src/billing/refunds.ts:84" },
  ...{ review: "independent-review", reason: "pre-existing", seen: now - 2 * HOUR },
};
const row = (
  id: number,
  values: Record<string, unknown>,
  pressable: string[],
  patch: Partial<PluginPageRow> = {},
): PluginPageRow => ({
  ...{ id, revision: 1, repository: "acme/platform", links: {}, work: {} },
  ...{ createdAt: now - 30 * HOUR, updatedAt: now - 30 * HOUR },
  helper: null,
  items: [{ key: "ENG-104", title: "Refund orders with a discount" }],
  ...{ values: { ...open, ...values }, buttons: pressable, ...patch },
});
const filed = "https://linear.app/acme/issue/ENG-131";
const rows = [
  row(1, {}, ["file", "dismiss"]),
  row(
    2,
    {
      explanation: "The export job reads every order into memory before it writes the first line.",
      ...{ severity: "P2", status: "filed", location: "src/exports/orders.ts:31" },
      ...{ reason: "below failOn", seen: now - 5 * HOUR, issue: "ENG-131", issueUrl: filed },
    },
    [],
    { links: { issueUrl: filed } },
  ),
  row(
    3,
    {
      explanation: "The sign-in test waits for a fixed time and fails on a slow machine.",
      ...{ severity: "P3", status: "unclear", location: "test/sign-in.test.ts:212" },
      ...{ review: "Agent", reason: "noticed", seen: now - 26 * HOUR },
    },
    ["again", "dismiss_unclear"],
    {
      helper: { state: "stopped", message: "The helper read more than one run may read." },
    },
  ),
  row(
    4,
    {
      explanation: "The old price table has no index on its product.",
      ...{ severity: "P3", status: "dismissed", location: "src/db/prices.ts:12" },
      ...{ seen: now - 28 * HOUR, because: "The table goes away next month." },
    },
    ["reopen"],
  ),
];

const list = `${PLUGIN_PAGES_PATH}/${link.plugin}`;
const api = {
  ...statusApi(),
  [PLUGIN_PAGES_PATH]: { pages: [link] } satisfies PluginPagesResponse,
  [list]: { page, rows, total: rows.length, next: null } satisfies PluginPageResponse,
  [`${list}/rows/1`]: { page, row: rows[0]!, presses: [] } satisfies PluginRowResponse,
};
export default [
  { name: "plugin-page", path: "/pages/findings", ready: ".pp-table", api },
  {
    name: "plugin-page-open-row",
    path: "/pages/findings?row=1",
    ready: ".pp-values",
    widths: [1440, 1024, 390],
    api,
  },
] satisfies Screen[];
