import {
  countPluginRowsSteps,
  deletePluginRowSteps,
  insertPluginRowSteps,
  linkPluginRowSteps,
  listPluginRowsSteps,
  lockPluginRowsSteps,
  newestPluginPackageSteps,
  pluginMayLinkSteps,
  pluginRowSteps,
  updatePluginRowSteps,
  type Db,
  type Q,
  type Steps,
  type StoredPluginRow,
} from "../db";
import { checkRow, rowHash, type PluginManifest } from "../plugin-packages";
import type { Collection, DataPart, Removed, Row, Saved } from "../plugins";
import { retryRacedWrite } from "../work-start";
import type { Owner, Place } from "./own";

const MAX_ROWS = 10_000;
const MAX_PAGE = 100;
const MAX_KEY = 200;

const shown = (row: StoredPluginRow): Row => ({
  key: row.rowKey,
  value: row.value as object,
  revision: row.revision,
  repository: row.scope || null,
  itemIds: row.itemIds,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

/* Why: After a conversion the content that was first added is gone. A row that nobody changed since still tells it. */
const isRepeat = ({ addedHash, revision, value }: StoredPluginRow, hash: string) =>
  addedHash ? addedHash === hash : revision > 1 || rowHash(value) === hash;

type Refused = Readonly<{ kind: "invalid"; reason: string }>;
/* Invariant: Runs in the transaction that changes the row, so the work that it starts and the change are saved together or not at all. */
type LinkSteps = (q: Q, row: StoredPluginRow) => Steps<string | undefined | Refused>;

export function pluginRows(
  store: Db,
  owner: Owner,
  place: Place,
  collections: readonly Collection[],
) {
  const scope = place.repository ?? "";
  const declared = ({ name }: Collection) => {
    const own = collections.find((entry) => entry.name === name);
    if (!own) throw new Error(`The extension doesn't list the collection "${name}".`);
    return own;
  };
  /* Invariant: Rows of another version of the plugin have another shape. This version must neither read nor write them. */
  const requireVersion = ({ name, version }: Collection, found: number | undefined) => {
    if (found !== version)
      throw new Error(
        `The plugin was updated or removed, so "${name}" belongs to another version.`,
      );
  };
  const current = (of: Collection, row: StoredPluginRow | null) => {
    if (row) requireVersion(of, row.version);
    return row;
  };
  const write = <T>(of: Collection, body: (q: Q) => Steps<T>) =>
    // Why: Two people can start the same work at once. The second try then finds the work of the first.
    retryRacedWrite(store, function* (q) {
      yield* lockPluginRowsSteps(q, owner.package);
      const newest = (yield* newestPluginPackageSteps(q, owner.package))?.manifest;
      const { data = [] } = (newest ?? {}) as Partial<PluginManifest>;
      requireVersion(of, data.find(({ name }) => name === of.name)?.version);
      return yield* body(q);
    });
  const at = ({ name }: Collection, key: string) => ({ collection: name, scope, key });
  const reread = function* (q: Q, of: Collection, key: string): Steps<Row> {
    return shown((yield* pluginRowSteps(q, owner, at(of, key)))!);
  };
  const mayLink = function* (q: Q, itemId: string | undefined): Steps<boolean> {
    if (itemId === undefined) return true;
    return yield* pluginMayLinkSteps(q, itemId, {
      workspaceId: owner.workspaceId,
      repository: place.repository,
    });
  };
  const NOT_LINKED = {
    kind: "invalid",
    reason: "The work to link isn't in this workspace and repository.",
  } as const;

  async function changeAnd(
    from: Collection,
    key: string,
    revision: number,
    patch: object,
    link: LinkSteps,
  ): Promise<Saved> {
    const of = declared(from);
    return write(of, function* (q): Steps<Saved> {
      const held = current(of, yield* pluginRowSteps(q, owner, at(of, key)));
      if (!held) return { kind: "missing", reason: "There is no such row any more." };
      if (held.revision !== revision) return { kind: "changed", row: shown(held) };
      const checked = checkRow(of, { ...(held.value as object), ...patch });
      if ("kind" in checked) return checked;
      const linked = yield* link(q, held);
      if (typeof linked === "object") return linked;
      yield* updatePluginRowSteps(q, held.id, checked.value, Date.now());
      if (linked !== undefined) yield* linkPluginRowSteps(q, held.id, linked);
      return { kind: "saved", row: yield* reread(q, of, key) };
    });
  }

  const part = {
    async get(from: Collection, key: string): Promise<Row | null> {
      const of = declared(from);
      const row = current(of, await store.run((q) => pluginRowSteps(q, owner, at(of, key))));
      return row && shown(row);
    },

    async list(
      from: Collection,
      where: object = {},
      { after = "0", limit = MAX_PAGE }: { after?: string; limit?: number } = {},
    ) {
      const of = declared(from);
      const start = Number(after);
      if (!Number.isSafeInteger(start) || start < 0 || !Number.isInteger(limit) || limit < 1)
        throw new Error("A page needs the cursor of the page before it and a limit of 1 to 100.");
      const most = Math.min(limit, MAX_PAGE);
      const rows = await store.run((q) =>
        listPluginRowsSteps(q, owner, {
          collection: of.name,
          scope,
          where: where as Readonly<Record<string, unknown>>,
          after: start,
          limit: most + 1,
        }),
      );
      for (const row of rows) current(of, row);
      const page = rows.slice(0, most);
      return {
        rows: page.map(shown),
        next: rows.length > most ? String(page.at(-1)!.id) : null,
      };
    },

    async add(to: Collection, key: string, value: object, itemId?: string): Promise<Saved> {
      const of = declared(to);
      if (typeof key !== "string" || !key || key.length > MAX_KEY || /\0/.test(key))
        return { kind: "invalid", reason: `A key has 1 to ${MAX_KEY} characters.` };
      const checked = checkRow(of, value);
      if ("kind" in checked) return checked;
      return write(of, function* (q): Steps<Saved> {
        if (!(yield* mayLink(q, itemId))) return NOT_LINKED;
        const held = current(of, yield* pluginRowSteps(q, owner, at(of, key)));
        if (held && !isRepeat(held, checked.hash))
          return { kind: "conflict", reason: "Another row was already added under this key." };
        if (!held && (yield* countPluginRowsSteps(q, owner)) >= MAX_ROWS)
          return {
            kind: "full",
            reason: `This plugin already keeps ${MAX_ROWS} rows. Remove some first.`,
          };
        const id =
          held?.id ??
          (yield* insertPluginRowSteps(q, {
            ...owner,
            ...at(of, key),
            version: of.version,
            value: checked.value,
            addedHash: checked.hash,
            now: Date.now(),
          }));
        if (itemId !== undefined) yield* linkPluginRowSteps(q, id, itemId);
        return { kind: held ? "exists" : "saved", row: yield* reread(q, of, key) };
      });
    },

    change: (
      from: Collection,
      key: string,
      revision: number,
      patch: object,
      itemId?: string,
    ): Promise<Saved> =>
      changeAnd(from, key, revision, patch, function* (q) {
        return (yield* mayLink(q, itemId)) ? itemId : NOT_LINKED;
      }),

    async remove(from: Collection, key: string, revision: number): Promise<Removed> {
      const of = declared(from);
      return write(of, function* (q): Steps<Removed> {
        const held = current(of, yield* pluginRowSteps(q, owner, at(of, key)));
        if (held && held.revision !== revision) return { kind: "changed", row: shown(held) };
        if (held) yield* deletePluginRowSteps(q, held.id);
        return { kind: "removed" };
      });
    },
  };
  // Why: Rows are checked against their schema and not against a type, so the types end here.
  return { part: part as DataPart, changeAnd };
}
