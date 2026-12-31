import type { PluginField, PluginPage, PluginPageProblem, PluginPageRow } from "../dashboard";
import {
  connectedRepositoriesSteps,
  latestHelperRunsSteps,
  listLocalRepositoriesSteps,
  pluginPageCountSteps,
  pluginPageRowsSteps,
  storedWorkspaceModeSteps,
  trackerHostsSteps,
  visibleWorkSteps,
  workspaceMemberSteps,
  workspacePluginSwitchesSteps,
  type Db,
  type PluginPageCursor,
  type PluginPageReader,
  type PluginPageRows,
  type Q,
  type StoredPluginRow,
} from "../db";
import type { OwnExtensions } from "../extensions";
import { fieldKind, type InstalledExtension } from "../plugin-packages";
import { pluginIdOf } from "../plugin-settings";
import { pluginAddress, type ExtensionPage, type PageButton } from "../plugins";
import { canStartWork } from "../workspace";
import { helperView } from "./helper";

const AT_ONCE = 50;
const LIST_TEXT = 300;
/* Security: The same words for a row that is gone and for one that this person may not see. */
export const NO_ROW = "This row doesn't exist, or you don't have access to it.";

export class PageProblem extends Error {
  constructor(
    readonly problem: PluginPageProblem,
    message: string,
  ) {
    super(message);
  }
}

type Start = Readonly<{ kind: string; pluginId: string; problem: string | null }>;
export type PageOptions = Readonly<{
  store: Db;
  extensions: OwnExtensions;
  starts: () => ReadonlyMap<string, readonly Start[]>;
  /* Why: A test of a slow plugin doesn't wait for 20 seconds. */
  pressMs?: number | undefined;
}>;
export type Reader = PluginPageReader & Readonly<{ workspaceId: string; userId: string }>;
export type OpenPage = Readonly<{
  installed: InstalledExtension;
  page: ExtensionPage;
  of: PluginPageRows;
  fields: readonly PluginField[];
  view: PluginPage;
}>;

const valueOf = (row: StoredPluginRow) => row.value as Record<string, unknown>;
export const fits = ({ when = {} }: PageButton, row: StoredPluginRow) =>
  Object.entries(when).every(([name, value]) => valueOf(row)[name] === value);

type Schema = Readonly<Record<string, unknown>>;
export function fieldsOf(schema: Schema): PluginField[] {
  const required = (schema.required ?? []) as readonly string[];
  return Object.entries((schema.properties ?? {}) as Record<string, Schema>).flatMap(
    ([name, value]) => {
      const kind = fieldKind(value);
      return kind ? [{ name, kind, required: required.includes(name), schema: value }] : [];
    },
  );
}

const linkOf = ({ extension: { definition } }: InstalledExtension, page: ExtensionPage) => ({
  plugin: definition.name,
  title: page.title,
  icon: page.icon,
});

export async function listPages({ store, extensions }: PageOptions, reader: Reader) {
  const { off } = await store.run((q) => workspacePluginSwitchesSteps(q, reader.workspaceId));
  return extensions
    .list()
    .flatMap((installed) => {
      const { definition, page } = installed.extension;
      const shown = page && !off.includes(pluginIdOf(definition));
      return shown && (reader.admin || !page.adminOnly) ? [linkOf(installed, page)] : [];
    })
    .toSorted((a, b) => a.title.localeCompare(b.title));
}

/* Security: The same repositories as the New work form, and none for a person who can't start work. */
function* repositoryChoicesSteps(q: Q, workspaceId: string, userId: string) {
  if (!canStartWork(yield* workspaceMemberSteps(q, workspaceId, userId)).allowed) return [];
  if ((yield* storedWorkspaceModeSteps(q)) === "local")
    return (yield* listLocalRepositoriesSteps(q, workspaceId)).map(({ id, name }) => ({
      ...{ const: id as string, title: name },
    }));
  const names = yield* connectedRepositoriesSteps(q, workspaceId);
  return names.map((name) => ({ const: name, title: name }));
}

export async function openPage(
  { store, extensions, starts }: PageOptions,
  { workspaceId, userId, admin }: Reader,
  plugin: string,
): Promise<OpenPage> {
  const installed = extensions
    .list()
    .find(({ extension }) => extension.definition.name === plugin && extension.page);
  if (!installed) {
    const failed = [...starts().values()]
      .flat()
      .some(
        ({ kind, pluginId, problem }) => kind === "extension" && pluginId === plugin && problem,
      );
    throw failed
      ? new PageProblem(
          "failed",
          "This plugin didn't start. An admin finds the reason in the workspace settings under Plugins.",
        )
      : new PageProblem("removed", "No installed plugin has this page.");
  }
  const { definition, data = [] } = installed.extension;
  const page = installed.extension.page!;
  if (page.adminOnly && !admin)
    throw new PageProblem("no_access", "Only an admin can open this page.");
  const { off } = await store.run((q) => workspacePluginSwitchesSteps(q, workspaceId));
  if (off.includes(pluginIdOf(definition)))
    throw new PageProblem("off", "This plugin is off in this workspace.");
  const shown = data.find(({ name }) => name === page.shows)!;
  const fields = fieldsOf(shown.schema);
  const offered = Object.entries(page.buttons ?? {})
    .filter(([, button]) => admin || !button.adminOnly)
    .map(([id, { label, question = null, form = {} }]) => ({
      ...{ id, label, question },
      fields: fieldsOf(form),
    }));
  const asks = offered.some((button) => button.fields.some(({ kind }) => kind === "repository"));
  const oneOf = asks ? await store.run((q) => repositoryChoicesSteps(q, workspaceId, userId)) : [];
  const buttons = offered.map((button) => ({
    ...button,
    fields: button.fields.map((field) =>
      field.kind === "repository" ? { ...field, schema: { ...field.schema, oneOf } } : field,
    ),
  }));
  return {
    ...{ installed, page, fields },
    of: {
      ...{ workspaceId, package: installed.package, plugin },
      ...{ collection: shown.name, version: shown.version },
    },
    view: {
      ...linkOf(installed, page),
      ...{ fields, columns: [...page.columns], filters: [...(page.filters ?? [])] },
      ...{ sort: page.sort ?? null, buttons },
    },
  };
}

const optionsOf = ({ kind, schema }: PluginField): readonly unknown[] =>
  kind === "boolean"
    ? [true, false]
    : ((schema.oneOf as { const: unknown }[] | undefined)?.map((option) => option.const) ??
      (schema.enum as unknown[]));

/* Why: A copied address can name a filter that the plugin no longer has. Then the page shows all rows, as its filters say. */
function filtersOf({ page, fields }: OpenPage, search: URLSearchParams) {
  return Object.fromEntries(
    (page.filters ?? []).flatMap((name) => {
      const wanted = search.get(`is.${name}`);
      const field = fields.find((entry) => entry.name === name)!;
      const value = optionsOf(field).find((option) => String(option) === wanted);
      return value === undefined ? [] : [[name, value]];
    }),
  );
}

function sortOf({ page, fields }: OpenPage, search: URLSearchParams) {
  const by = search.get("sort");
  const sorts = fields.some(
    ({ name, kind }) => name === by && page.columns.includes(name) && kind !== "work",
  );
  if (by && sorts)
    return { by, order: search.get("order") === "down" ? ("down" as const) : ("up" as const) };
  return page.sort ?? { by: null, order: "down" as const };
}

const cursorText = (cursor: PluginPageCursor) =>
  Buffer.from(JSON.stringify([cursor.value, cursor.id])).toString("base64url");
function cursorOf(text: string | null): PluginPageCursor | null {
  if (text === null) return null;
  const wrong = new PageProblem("invalid", "Paws can't go on from here. Open the page again.");
  try {
    const [value, id] = JSON.parse(Buffer.from(text, "base64url").toString()) as unknown[];
    if (typeof value === "string") JSON.parse(value);
    if ((typeof value === "string" || value === null) && Number.isSafeInteger(id))
      return { value, id: id as number };
  } catch {
    throw wrong;
  }
  throw wrong;
}

/* Security: Everything that names work or an address is decided here, for this person. The browser only draws it. */
export function* rowViewsSteps(
  q: Q,
  { installed, page, view, fields }: OpenPage,
  { keys }: Reader,
  rows: readonly StoredPluginRow[],
  shown: readonly string[] | null,
) {
  const drawn = fields.filter(({ name }) => shown?.includes(name) ?? true);
  const every = (kind: PluginField["kind"]) =>
    rows.flatMap((row) =>
      drawn.flatMap((field) => {
        const value = valueOf(row)[field.name];
        return field.kind === kind && typeof value === "string" ? [value] : [];
      }),
    );
  const work = yield* visibleWorkSteps(
    q,
    [...new Set([...every("work"), ...rows.flatMap(({ itemIds }) => itemIds)])],
    keys,
  );
  const runs = yield* latestHelperRunsSteps(
    q,
    installed.extension.helper ? rows.map(({ id }) => id) : [],
  );
  const own = installed.extension.definition.hosts ?? [];
  const others = every("link").flatMap((value) =>
    URL.canParse(value) && !own.includes(new URL(value).host) ? [new URL(value).host] : [],
  );
  const hosts = [...own, ...(yield* trackerHostsSteps(q, [...new Set(others)], keys))];
  return rows.map((row): PluginPageRow => {
    const shape: Pick<PluginPageRow, "values" | "links" | "work"> = {
      values: {},
      links: {},
      work: {},
    };
    for (const { name, kind } of drawn) {
      const value = valueOf(row)[name];
      if (value === undefined || value === null) continue;
      if (kind === "work") {
        shape.work[name] = work.get(String(value)) ?? null;
        continue;
      }
      const address = kind === "link" ? pluginAddress(value, hosts) : null;
      if (address) shape.links[name] = address;
      shape.values[name] =
        shown && typeof value === "string" && value.length > LIST_TEXT
          ? `${value.slice(0, LIST_TEXT)}…`
          : value;
    }
    return {
      ...{ id: row.id, revision: row.revision, repository: row.scope || null },
      ...{ createdAt: row.createdAt, updatedAt: row.updatedAt, ...shape },
      items: row.itemIds.flatMap((id) => work.get(id) ?? []),
      helper: helperView(runs.get(row.id), row),
      buttons: view.buttons.flatMap(({ id }) => (fits(page.buttons![id]!, row) ? [id] : [])),
    };
  });
}

export function readRows(
  { store }: PageOptions,
  open: OpenPage,
  reader: Reader,
  search: URLSearchParams,
) {
  const read = { of: open.of, reader, where: filtersOf(open, search) };
  const after = cursorOf(search.get("after"));
  return store.run(function* (q) {
    const { rows, next } = yield* pluginPageRowsSteps(q, {
      ...{ ...read, sort: sortOf(open, search), after, limit: AT_ONCE },
    });
    return {
      page: open.view,
      rows: yield* rowViewsSteps(q, open, reader, rows, open.page.columns),
      total: yield* pluginPageCountSteps(q, read),
      next: next && cursorText(next),
    };
  });
}
