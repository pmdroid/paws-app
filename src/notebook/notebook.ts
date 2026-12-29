import {
  lockNotebookSteps,
  notebookChangeCountsSteps,
  notebookChangesSteps,
  notebookMarkCountsSteps,
  notebookStateSteps,
  putNotebookMarksSteps,
  searchNotebookSteps,
  writeNotebookSteps,
  type Db,
  type NotebookChangeRow,
  type NotebookEntryRow,
  type NotebookMatchRow,
  type NotebookScope,
  type NotebookWrite,
  type Q,
  type Steps,
} from "../db";
import { sanitizedContextText } from "../project-context";

export const NOTEBOOK_LIMITS = {
  repository: 48_000,
  project: 12_000,
  channel: 4_000,
  user: 4_000,
  entry: 1_000,
} as const;

export const NOTEBOOK_BRIEF_BUDGETS = {
  repository: 12_000,
  project: 4_000,
} as const;

const OPERATIONS = 8;

export type NotebookOperation =
  | { readonly action: "add"; readonly content: string }
  | { readonly action: "patch"; readonly old_text: string; readonly content: string }
  | { readonly action: "edit"; readonly old_text: string; readonly content?: string }
  | { readonly action: "remove"; readonly old_text: string };

export type Notebook = {
  revision: number;
  entries: NotebookEntryRow[];
  size: number;
  limit: number;
};

export type NotebookApplied = {
  action: NotebookOperation["action"];
  entryId: string;
  duplicate: boolean;
};

export type NotebookActor = {
  readonly itemId: string | null;
  readonly actorId: string | null;
  readonly now: number;
};

type CapacitySnapshot = Notebook & { changeCounts: ReadonlyMap<string, number> };

type Refused = Notebook & {
  ok: false;
  reason: string;
  operation: number | null;
  changeCounts?: ReadonlyMap<string, number>;
};

export type NotebookEditResult =
  | (Notebook & { ok: true; applied: NotebookApplied[]; changes: NotebookChangeRow[] })
  | Refused;

export type NotebookUndoResult = (Notebook & { ok: true; changes: NotebookChangeRow[] }) | Refused;

class Refusal extends Error {
  constructor(
    readonly reason: string,
    readonly operation: number | null = null,
    readonly capacity?: CapacitySnapshot,
  ) {
    super(reason);
  }
}

const PENDING = "pending:";

type Draft = { id: string; body: string };

const sizeOf = (entries: readonly { body: string }[]) =>
  entries.reduce((total, entry) => total + entry.body.length, 0);

const collapsed = (text: string) => text.replace(/\s+/g, " ").trim();

function cleaned(content: string): string {
  const text = sanitizedContextText(content, NOTEBOOK_LIMITS.entry * 8);
  if (text.length === 0) throw new Error("content is empty");
  if (text.length > NOTEBOOK_LIMITS.entry)
    throw new Error(
      `content is ${text.length} characters, over the ${NOTEBOOK_LIMITS.entry} limit`,
    );
  return text;
}

function matching<T extends Draft>(entries: readonly T[], oldText: string): T {
  if (oldText.length === 0) throw new Error("old_text is empty");
  const found = entries.filter((entry) => entry.body.includes(oldText));
  if (found.length !== 1)
    throw new Error(
      found.length === 0 ? "old_text matches no entry" : `old_text matches ${found.length} entries`,
    );
  if (found[0]!.id.startsWith(PENDING))
    throw new Error("old_text matches an entry added by this call");
  return found[0]!;
}

function edited(before: string, oldText: string, content: string | undefined): string {
  if (content === undefined)
    throw new Error("content is required; use an empty string to delete the passage");
  const count = before.split(oldText).length - 1;
  if (count > 1)
    throw new Error(`old_text occurs ${count} times in the entry; give a longer passage`);
  const at = before.indexOf(oldText);
  const next = before.slice(0, at) + content + before.slice(at + oldText.length);
  if (collapsed(next) === "") throw new Error("the entry would be empty; use remove");
  const body = cleaned(next);
  if (body === before) throw new Error("the edit changes nothing");
  return body;
}

function duplicateOf(entries: readonly Draft[], body: string) {
  return entries.find((entry) => collapsed(entry.body) === collapsed(body));
}

function limitReason(scope: NotebookScope, entries: readonly { body: string }[]): string | null {
  const size = sizeOf(entries);
  const limit = NOTEBOOK_LIMITS[scope.kind];
  return size > limit
    ? `the notebook would hold ${size} characters, over its ${limit} limit`
    : null;
}

function checkLimit(scope: NotebookScope, entries: readonly { body: string }[]): void {
  const reason = limitReason(scope, entries);
  if (reason) throw new Refusal(`${reason}; remove or shorten entries in the same call`);
}

function plan(current: readonly Draft[], operations: readonly NotebookOperation[]) {
  const entries: Draft[] = current.map((entry) => ({ id: entry.id, body: entry.body }));
  const writes: NotebookWrite[] = [];
  const applied: NotebookApplied[] = [];
  for (const [index, operation] of operations.entries()) {
    try {
      if (operation.action === "add") {
        const body = cleaned(operation.content);
        const existing = duplicateOf(entries, body);
        const entryId =
          existing?.id ?? `${PENDING}${writes.filter((w) => w.action === "add").length}`;
        applied.push({ action: "add", entryId, duplicate: existing !== undefined });
        if (existing) continue;
        entries.push({ id: entryId, body });
        writes.push({ action: "add", body });
        continue;
      }
      const entry = matching(entries, operation.old_text);
      applied.push({ action: operation.action, entryId: entry.id, duplicate: false });
      if (operation.action === "remove") {
        writes.push({ action: "remove", entryId: entry.id, before: entry.body });
        entries.splice(entries.indexOf(entry), 1);
        continue;
      }
      const body =
        operation.action === "edit"
          ? edited(entry.body, operation.old_text, operation.content)
          : cleaned(operation.content);
      writes.push({ action: "patch", entryId: entry.id, before: entry.body, body });
      entry.body = body;
    } catch (error) {
      throw new Refusal(`operation ${index + 1}: ${(error as Error).message}`, index);
    }
  }
  return { writes, applied, entries };
}

function* stateSteps(q: Q, scope: NotebookScope): Steps<Notebook> {
  const { revision, entries } = yield* notebookStateSteps(q, scope);
  return { revision, entries, size: sizeOf(entries), limit: NOTEBOOK_LIMITS[scope.kind] };
}

async function refusing<T>(
  db: Db,
  scope: NotebookScope,
  body: (q: Q) => Steps<T>,
): Promise<T | Refused> {
  try {
    return await db.transaction(body);
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    const state = error.capacity ?? (await db.run((q) => stateSteps(q, scope)));
    return { ok: false, reason: error.reason, operation: error.operation, ...state };
  }
}

export function readNotebook(db: Db, scope: NotebookScope): Promise<Notebook> {
  return db.run((q) => stateSteps(q, scope));
}

export function notebookChanges(
  db: Db,
  scope: NotebookScope,
  limit = 50,
): Promise<NotebookChangeRow[]> {
  return db.run((q) => notebookChangesSteps(q, scope, { limit: Math.min(limit, 200) }));
}

export function editNotebook(
  db: Db,
  scope: NotebookScope,
  operations: readonly NotebookOperation[],
  actor: NotebookActor,
  options?: { capacityDetails: boolean },
): Promise<NotebookEditResult> {
  return refusing(db, scope, function* (q) {
    if (operations.length < 1 || operations.length > OPERATIONS)
      throw new Refusal(`a call carries 1 to ${OPERATIONS} operations`);
    yield* lockNotebookSteps(q, scope, actor.now);
    const current = yield* stateSteps(q, scope);
    const { writes, applied, entries } = plan(current.entries, operations);
    const reason = limitReason(scope, entries);
    if (reason) {
      if (!options?.capacityDetails)
        throw new Refusal(`${reason}; remove or shorten entries in the same call`);
      const changeCounts = yield* notebookChangeCountsSteps(q, scope);
      throw new Refusal(`${reason}; remove entries in the same call`, null, {
        ...current,
        changeCounts,
      });
    }
    const changes =
      writes.length === 0 ? [] : yield* writeNotebookSteps(q, scope, { writes, ...actor });
    const added = changes
      .filter((change) => change.action === "add")
      .map((change) => change.entryId);
    for (const entry of applied)
      if (entry.entryId.startsWith(PENDING))
        entry.entryId = added[Number(entry.entryId.slice(PENDING.length))]!;
    return { ok: true as const, applied, changes, ...(yield* stateSteps(q, scope)) };
  });
}

function undoWrite(
  scope: NotebookScope,
  entries: readonly NotebookEntryRow[],
  change: NotebookChangeRow,
): NotebookWrite {
  const entry = entries.find((candidate) => candidate.id === change.entryId);
  if (change.action === "remove") {
    const body = change.before!;
    if (entry) throw new Refusal("the entry is already in the notebook");
    if (duplicateOf(entries, body)) throw new Refusal("the same text is in the notebook again");
    checkLimit(scope, [...entries, { body }]);
    return { action: "add", entryId: change.entryId, body };
  }
  if (!entry) throw new Refusal("the entry is no longer in the notebook");
  if (entry.body !== change.after) throw new Refusal("the entry has changed since");
  const body = change.before;
  if (body === null) return { action: "remove", entryId: entry.id, before: entry.body };
  checkLimit(
    scope,
    entries.map((other) => (other === entry ? { body } : other)),
  );
  return { action: "patch", entryId: entry.id, before: entry.body, body };
}

export function undoableChange(
  scope: NotebookScope,
  entries: readonly NotebookEntryRow[],
  change: NotebookChangeRow,
): boolean {
  try {
    undoWrite(scope, entries, change);
    return true;
  } catch (error) {
    if (error instanceof Refusal) return false;
    throw error;
  }
}

export function undoNotebookChange(
  db: Db,
  scope: NotebookScope,
  changeId: string,
  actor: NotebookActor,
): Promise<NotebookUndoResult> {
  return refusing(db, scope, function* (q) {
    yield* lockNotebookSteps(q, scope, actor.now);
    const [change] = yield* notebookChangesSteps(q, scope, { id: changeId });
    if (!change) throw new Refusal("no such change in this notebook");
    const { entries } = yield* notebookStateSteps(q, scope);
    const write = undoWrite(scope, entries, change);
    const changes = yield* writeNotebookSteps(q, scope, { writes: [write], ...actor });
    return { ok: true as const, changes, ...(yield* stateSteps(q, scope)) };
  });
}

export function renderNotebook(entries: readonly { body: string }[]): string {
  return entries.map((entry) => `- ${entry.body}`).join("\n");
}

export const NOTEBOOK_MARKS = 8;

const NOTEBOOK_MARK_NOTE = 200;

export type NotebookMark = {
  readonly id: string;
  readonly verdict: string;
  readonly note?: string;
};

export type NotebookMarkCounts = ReadonlyMap<string, { useful: number; wrong: number }>;

export function notebookMarkCounts(db: Db, scope: NotebookScope): Promise<NotebookMarkCounts> {
  return db.run((q) => notebookMarkCountsSteps(q, scope));
}

export function markNotebook(
  db: Db,
  scope: NotebookScope,
  marks: readonly NotebookMark[],
  actor: { readonly itemId: string; readonly now: number },
): Promise<{ marked: number; refused: string[] }> {
  return db.transaction(function* (q) {
    const { entries } = yield* notebookStateSteps(q, scope);
    const ids = new Set(entries.map((entry) => entry.id));
    const refused: string[] = [];
    const rows = new Map<string, Parameters<typeof putNotebookMarksSteps>[2][number]>();
    for (const [index, mark] of marks.entries()) {
      const note = mark.note === undefined ? null : sanitizedContextText(mark.note, 2_000);
      const verdict = mark.verdict === "useful" || mark.verdict === "wrong" ? mark.verdict : null;
      const reason = !verdict
        ? "verdict must be useful or wrong"
        : !ids.has(mark.id)
          ? `no entry ${mark.id} in this notebook`
          : note !== null && note.length > NOTEBOOK_MARK_NOTE
            ? `note is ${note.length} characters, over the ${NOTEBOOK_MARK_NOTE} limit`
            : null;
      if (reason || !verdict) refused.push(`mark ${index + 1}: ${reason}`);
      else
        rows.set(mark.id, {
          entryId: mark.id,
          itemId: actor.itemId,
          verdict,
          note: note || null,
          at: actor.now,
        });
    }
    yield* putNotebookMarksSteps(q, scope, [...rows.values()]);
    return { marked: rows.size, refused };
  });
}

const SEARCH_WORDS = 32;

export type NotebookSearch = {
  readonly entries: NotebookMatchRow[];
  readonly everyWord: boolean;
  readonly marks: NotebookMarkCounts;
};

export function notebookSearchWords(query: string): string[] {
  const words = query.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
  return [...new Set(words)].slice(0, SEARCH_WORDS);
}

const markScore = (marks: NotebookMarkCounts, id: string) => {
  const count = marks.get(id);
  return count ? count.useful - count.wrong : 0;
};

const markWeight = (score: number) => (score < 0 ? 1 / (1 - score) : 1 + Math.log2(1 + score) / 2);

export function rankNotebookMatches<T extends BriefEntry & { readonly relevance: number }>(
  matches: readonly T[],
  marks: NotebookMarkCounts,
): T[] {
  const rank = (entry: T) => entry.relevance * markWeight(markScore(marks, entry.id));
  return matches.toSorted((a, b) => rank(b) - rank(a) || newestFirst(a, b));
}

export async function searchNotebook(
  db: Db,
  scope: NotebookScope,
  query: string,
): Promise<NotebookSearch> {
  const words = notebookSearchWords(query);
  const { matches, marks } = await db.run(function* (q) {
    return {
      matches: yield* searchNotebookSteps(q, scope, words),
      marks: yield* notebookMarkCountsSteps(q, scope),
    };
  });
  const whole = matches.filter((entry) => entry.everyWord);
  const everyWord = whole.length > 0;
  return { entries: rankNotebookMatches(everyWord ? whole : matches, marks), everyWord, marks };
}

type BriefEntry = { readonly id: string; readonly body: string; readonly updatedAt: number };

type NotebookBriefSelection<T> = {
  shown: T[];
  omitted: number;
  omittedChars: number;
};

const newestFirst = (a: BriefEntry, b: BriefEntry) =>
  b.updatedAt - a.updatedAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

export function notebookBriefEntries<T extends BriefEntry>(
  entries: readonly T[],
  marks: NotebookMarkCounts,
  budget: number,
): NotebookBriefSelection<T> {
  if (sizeOf(entries) <= budget) return { shown: [...entries], omitted: 0, omittedChars: 0 };
  const taken = new Set<T>();
  let used = 0;
  const fill = (ranked: readonly T[], limit: number) => {
    for (const entry of ranked)
      if (!taken.has(entry) && used + entry.body.length <= limit) {
        taken.add(entry);
        used += entry.body.length;
      }
  };
  const score = (entry: T) => markScore(marks, entry.id);
  fill([...entries].sort(newestFirst), Math.floor(budget / 3));
  fill(
    [...entries].sort((a, b) => score(b) - score(a) || newestFirst(a, b)),
    budget,
  );
  const shown = entries.filter((entry) => taken.has(entry));
  const left = entries.filter((entry) => !taken.has(entry));
  return { shown, omitted: left.length, omittedChars: sizeOf(left) };
}
