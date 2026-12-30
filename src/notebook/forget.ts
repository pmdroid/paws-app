import {
  lockNotebookSteps,
  notebookLineageSteps,
  notebookStateSteps,
  writeNotebookSteps,
  type Db,
  type NotebookChangeRow,
  type NotebookEntryRow,
  type NotebookMeta,
  type NotebookOrigin,
  type NotebookScope,
  type NotebookWrite,
  type Q,
  type Steps,
} from "../db";
import {
  checkLimit,
  metaOf,
  Refusal,
  refusing,
  stateSteps,
  type NotebookActor,
  type NotebookEditResult,
} from "./notebook";

type Contributor = { readonly itemId: string | null; readonly actorId: string | null };

export type ForgetEntry = {
  readonly id: string;
  /* Why: "single" entries hold nothing but this origin's text. "mixed" ones also hold the work of others, and "removed" ones are gone already. */
  readonly lineage: "single" | "mixed" | "removed";
  readonly body: string;
  readonly others: Contributor[];
  /* Why: What the entry said before this origin changed it. Null when putting that back would also undo a later change by someone else. */
  readonly earlier: string | null;
};

export type ForgetPreview = { readonly revision: number; readonly entries: ForgetEntry[] };

export type ForgetRequest = {
  readonly by: NotebookOrigin;
  readonly revision: number;
  readonly entries: readonly { readonly id: string; readonly action: "remove" | "revert" }[];
};

type Traced = ForgetEntry & {
  readonly current: NotebookEntryRow | undefined;
  readonly earlierMeta: Partial<NotebookMeta> | null;
};

const madeBy = (change: NotebookChangeRow, by: NotebookOrigin) =>
  "itemId" in by ? change.itemId === by.itemId : change.actorId === by.actorId;

function traced(
  id: string,
  changes: readonly NotebookChangeRow[],
  current: NotebookEntryRow | undefined,
  by: NotebookOrigin,
): Traced {
  const foreign = changes.filter((change) => !madeBy(change, by));
  const others = [
    ...new Map(
      foreign.map(({ itemId, actorId }) => [`${itemId}:${actorId}`, { itemId, actorId }]),
    ).values(),
  ];
  const body = current?.body ?? changes.findLast((change) => change.before !== null)?.before ?? "";
  // Invariant: An entry whose first change isn't an add is older than its history, so someone else may have written it.
  const single = foreign.length === 0 && changes[0]?.action === "add";
  const first = changes[changes.findLastIndex((change) => !madeBy(change, by)) + 1];
  const revertible = current !== undefined && !single && first?.action === "patch";
  return {
    id,
    lineage: current === undefined ? "removed" : single ? "single" : "mixed",
    body,
    others,
    earlier: revertible ? first.before : null,
    earlierMeta: revertible ? first.beforeMeta : null,
    current,
  };
}

function* tracedSteps(
  q: Q,
  scope: NotebookScope,
  by: NotebookOrigin,
): Steps<{
  revision: number;
  entries: Traced[];
  all: NotebookEntryRow[];
}> {
  const { revision, entries: all } = yield* notebookStateSteps(q, scope);
  const lineages = Map.groupBy(yield* notebookLineageSteps(q, scope, by), (row) => row.entryId);
  return {
    revision,
    all,
    entries: [...lineages].map(([id, changes]) =>
      traced(
        id,
        changes,
        all.find((entry) => entry.id === id),
        by,
      ),
    ),
  };
}

export async function previewForget(
  db: Db,
  scope: NotebookScope,
  by: NotebookOrigin,
): Promise<ForgetPreview> {
  const { revision, entries } = await db.transaction((q) => tracedSteps(q, scope, by));
  return {
    revision,
    entries: entries.map(({ id, lineage, body, others, earlier }) => ({
      ...{ id, lineage, body, others, earlier },
    })),
  };
}

export function applyForget(
  db: Db,
  scope: NotebookScope,
  request: ForgetRequest,
  actor: NotebookActor,
): Promise<NotebookEditResult> {
  const { now } = actor;
  return refusing(db, scope, now, function* (q) {
    yield* lockNotebookSteps(q, scope, now);
    const { revision, entries, all } = yield* tracedSteps(q, scope, request.by);
    // Invariant: People choose from what the preview showed, so a notebook that changed since needs a new preview.
    if (revision !== request.revision)
      throw new Refusal("the notebook changed since this preview; preview it again");
    if (request.entries.length === 0) throw new Refusal("choose at least one entry");
    const next = new Map(all.map((entry) => [entry.id, { body: entry.body, ...metaOf(entry) }]));
    const chosen = new Set<string>();
    const writes = request.entries.map(({ id, action }): NotebookWrite => {
      const entry = entries.find((candidate) => candidate.id === id);
      if (!entry?.current || chosen.has(id))
        throw new Refusal("an entry you chose is not in this preview");
      chosen.add(id);
      const beforeMeta = metaOf(entry.current);
      const before = { entryId: id, before: entry.current.body, beforeMeta };
      if (action === "remove") {
        next.delete(id);
        return { action: "remove", ...before };
      }
      if (entry.earlier === null)
        throw new Refusal("an entry you chose has no earlier text to put back");
      const meta = entry.earlierMeta === null ? beforeMeta : metaOf(entry.earlierMeta);
      next.set(id, { body: entry.earlier, ...meta });
      return { action: "patch", ...before, body: entry.earlier, meta };
    });
    if (writes.some((write) => write.action === "patch"))
      checkLimit(scope, [...next.values()], now);
    const changes = yield* writeNotebookSteps(q, scope, { writes, ...actor });
    const applied = changes.map(({ action, entryId }) => ({ action, entryId, duplicate: false }));
    return { ok: true as const, applied, changes, ...(yield* stateSteps(q, scope, now)) };
  });
}
