import type { ExtensionPage } from "../../plugins";

export const PLUGIN_PAGES_PATH = "/api/plugin-pages";

export const PLUGIN_FIELD_KINDS = [
  "text",
  "choice",
  "boolean",
  "number",
  "time",
  "link",
  "work",
  "repository",
] as const;
export type PluginField = {
  name: string;
  kind: (typeof PLUGIN_FIELD_KINDS)[number];
  required: boolean;
  /* Why: The JSON Schema of this one value, with its words and limits, as the settings of a plugin have it. */
  schema: Record<string, unknown>;
};

export type PluginPageLink = { plugin: string; title: string; icon: ExtensionPage["icon"] };
export type PluginPagesResponse = { pages: PluginPageLink[] };

export type PluginPageButton = {
  id: string;
  label: string;
  question: string | null;
  fields: PluginField[];
};
export type PluginPage = PluginPageLink & {
  /* Invariant: All values that a page can show. The list shows the columns, in their order. */
  fields: PluginField[];
  columns: string[];
  filters: string[];
  /* Why: The order without a choice of the person. Null means newest first. */
  sort: { by: string; order: "up" | "down" } | null;
  /* Security: Only the buttons that this person may press. */
  buttons: PluginPageButton[];
};

export type PluginWork = { key: string; title: string };
/* Why: What the row's page says about the helper that read the row last. A person can start a stopped one again. */
export type PluginPageHelper = { state: "running" | "stopped"; message: string };
export type PluginPageRow = {
  id: number;
  revision: number;
  repository: string | null;
  createdAt: number;
  updatedAt: number;
  values: Record<string, unknown>;
  /* Security: The addresses that may open, by field. Any other link is only text. */
  links: Record<string, string>;
  /* Security: The work that a value names, by field. Null says that this person may not see it. */
  work: Record<string, PluginWork | null>;
  items: PluginWork[];
  helper: PluginPageHelper | null;
  /* Why: The IDs of the buttons that fit the row as it is now. */
  buttons: string[];
};

export type PluginPageResponse = {
  page: PluginPage;
  rows: PluginPageRow[];
  total: number;
  next: string | null;
};

export const PLUGIN_PRESS_KINDS = [
  "saved",
  "done",
  "refused",
  "conflict",
  "failed",
  "uncertain",
] as const;
/* Why: `uncertain` says that a press broke off, so nobody knows what it did. */
export type PluginPressResult = {
  kind: (typeof PLUGIN_PRESS_KINDS)[number];
  message: string | null;
};
export type PluginPressRequest = {
  /* Invariant: Made once by the browser for one press, so sending it again acts once. */
  id: string;
  row: number;
  revision: number;
  button: string;
  form: Record<string, unknown>;
};
export type PluginPressResponse = {
  result: PluginPressResult;
  page: PluginPage;
  /* Why: Null when the row is gone, or hidden from this person now. */
  row: PluginPageRow | null;
};
export type PluginPressEntry = {
  at: number;
  person: string;
  button: string;
  kind: PluginPressResult["kind"];
};
export type PluginRowResponse = {
  page: PluginPage;
  row: PluginPageRow;
  presses: PluginPressEntry[];
};

export const PLUGIN_PAGE_PROBLEMS = [
  "no_access",
  "off",
  "failed",
  "removed",
  "no_row",
  "invalid",
  "refused",
] as const;
export type PluginPageProblem = (typeof PLUGIN_PAGE_PROBLEMS)[number];
