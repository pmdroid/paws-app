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

export type PluginPage = PluginPageLink & {
  /* Invariant: All values that a page can show. The list shows the columns, in their order. */
  fields: PluginField[];
  columns: string[];
  filters: string[];
  /* Why: The order without a choice of the person. Null means newest first. */
  sort: { by: string; order: "up" | "down" } | null;
};

export type PluginWork = { key: string; title: string };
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
};

export type PluginPageResponse = {
  page: PluginPage;
  rows: PluginPageRow[];
  total: number;
  next: string | null;
};
export type PluginRowResponse = { page: PluginPage; row: PluginPageRow };

export const PLUGIN_PAGE_PROBLEMS = [
  "no_access",
  "off",
  "failed",
  "removed",
  "no_row",
  "invalid",
] as const;
export type PluginPageProblem = (typeof PLUGIN_PAGE_PROBLEMS)[number];
