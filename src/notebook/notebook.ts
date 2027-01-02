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
  type NotebookMeta,
  type NotebookScope,
  type NotebookTier,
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

export const NOTEBOOK_EPISODIC_LIMITS = {
  repository: 480_000,
  project: 120_000,
  channel: 0,
  user: 0,
} as const;

export const NOTEBOOK_BRIEF_BUDGETS = {
  repository: 12_000,
  project: 4_000,
} as const;

const OPERATIONS = 8;

export const NOTEBOOK_SCOPE_LIMITS = {
  triggers: 6,
  triggerChars: 60,
  scopeGlobs: 6,
  scopeGlobChars: 120,
} as const;

export type NotebookSettings = {
  readonly tier?: NotebookTier;
  readonly triggers?: readonly string[];
  readonly scope_globs?: readonly string[];
  readonly expires_at?: string;
  readonly expires_note?: string;
};

const EXPIRY_NOTE = 120;

export type NotebookOperation =
  | ({ readonly action: "add"; readonly content: string } & NotebookSettings)
  | ({
      readonly action: "patch";
      readonly old_text: string;
      readonly content: string;
    } & NotebookSettings)
  | ({
      readonly action: "edit";
      readonly old_text: string;
      readonly content?: string;
    } & NotebookSettings)
  | ({ readonly action: "set"; readonly id: string } & NotebookSettings)
  | { readonly action: "remove"; readonly old_text: string; readonly id?: string };

export type Notebook = {
  revision: number;
  // Invariant: Only entries that have not expired. Readers must not show the others to agents.
  entries: NotebookEntryRow[];
  expired: NotebookEntryRow[];
  size: number;
  limit: number;
  episodicSize: number;
  episodicLimit: number;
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

type CapacitySnapshot = Notebook & {
  changeCounts: ReadonlyMap<string, number>;
  full: NotebookTier;
};

/* Invariant: What a page says in its own words, with the numbers. `line` is for every other refusal. */
export type NotebookFault = {
  code: "full" | "too_long" | "no_match" | "many_match" | null;
  line: string;
  size?: number;
  limit?: number;
};

type Refused = Notebook & {
  ok: false;
  reason: string;
  operation: number | null;
  fault: NotebookFault;
  changeCounts?: ReadonlyMap<string, number>;
  full?: NotebookTier;
};

export type NotebookEditResult =
  | (Notebook & { ok: true; applied: NotebookApplied[]; changes: NotebookChangeRow[] })
  | Refused;

export type NotebookUndoResult = (Notebook & { ok: true; changes: NotebookChangeRow[] }) | Refused;

export class Refusal extends Error {
  constructor(
    readonly reason: string,
    readonly operation: number | null = null,
    readonly capacity?: CapacitySnapshot,
    readonly fault: NotebookFault = { code: null, line: reason },
  ) {
    super(reason);
  }
}

class Fault extends Error {
  constructor(
    readonly code: NotebookFault["code"],
    line: string,
    readonly numbers: Pick<NotebookFault, "size" | "limit"> = {},
  ) {
    super(line);
  }
}
const faultOf = (error: Error): NotebookFault => ({
  code: null,
  line: error.message,
  ...(error instanceof Fault ? { code: error.code, ...error.numbers } : {}),
});

const PENDING = "pending:";

type Draft = { id: string; body: string; meta: NotebookMeta };

export const metaOf = (value: Partial<NotebookMeta> | null): NotebookMeta => ({
  tier: value?.tier ?? "core",
  triggers: value?.triggers ?? [],
  scopeGlobs: value?.scopeGlobs ?? [],
  expiresAt: value?.expiresAt ?? null,
  expiresNote: value?.expiresNote ?? null,
});

const isExpired = ({ expiresAt }: Pick<NotebookMeta, "expiresAt">, now: number) =>
  expiresAt !== null && expiresAt <= now;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

function expiryOf(value: string, now: number): number | null {
  const written = value.trim();
  if (written === "") return null;
  const day = DATE.test(written);
  const at =
    day || TIMESTAMP.test(written) ? Date.parse(day ? `${written}T23:59:59.999Z` : written) : NaN;
  if (Number.isNaN(at) || (day && new Date(at).toISOString().slice(0, 10) !== written))
    throw new Error(`expires_at "${written.slice(0, 40)}" must be a date such as 2027-01-31`);
  if (at <= now) throw new Error("expires_at is in the past; remove the entry instead");
  return at;
}

function expiryNoteOf(value: string): string | null {
  const note = collapsed(sanitizedContextText(value, 2_000));
  if (note.length > EXPIRY_NOTE)
    throw new Error(`expires_note is ${note.length} characters, over ${EXPIRY_NOTE}`);
  return note || null;
}

export function notebookExpiryText(entry: Partial<NotebookMeta>): string {
  return [
    entry.expiresAt ? `expires ${new Date(entry.expiresAt).toISOString().slice(0, 10)}` : "",
    entry.expiresNote ? `valid until: ${entry.expiresNote}` : "",
  ]
    .filter(Boolean)
    .join("; ");
}

const sameMeta = (a: NotebookMeta, b: NotebookMeta) => Bun.deepEquals(a, b);

const textWords = (text: string): string[] =>
  text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];

function listOf(
  values: readonly string[],
  name: string,
  limits: { readonly count: number; readonly chars: number },
): string[] {
  const clean = values.map((value) => collapsed(sanitizedContextText(value, 2_000)));
  const list = [...new Set(clean.filter(Boolean))];
  if (list.length > limits.count)
    throw new Error(`${name} holds ${list.length} values, over the ${limits.count} limit`);
  const long = list.find((value) => value.length > limits.chars);
  if (long)
    throw new Error(`a value in ${name} is ${long.length} characters, over ${limits.chars}`);
  return list;
}

function triggersOf(values: readonly string[]): string[] {
  const { triggers: count, triggerChars: chars } = NOTEBOOK_SCOPE_LIMITS;
  const triggers = listOf(values, "triggers", { count, chars });
  const short = triggers.find((trigger) => textWords(trigger).join("").length < 3);
  if (short) throw new Error(`trigger "${short}" needs at least 3 letters or digits`);
  return triggers;
}

function globsOf(values: readonly string[]): string[] {
  const { scopeGlobs: count, scopeGlobChars: chars } = NOTEBOOK_SCOPE_LIMITS;
  const globs = listOf(values, "scope_globs", { count, chars });
  for (const glob of globs) {
    if (glob.startsWith("/") || glob.split("/").includes(".."))
      throw new Error(`path "${glob}" must be relative to the repository`);
    if (!/[\p{L}\p{N}]/u.test(glob)) throw new Error(`path "${glob}" would match every file`);
  }
  return globs;
}

function changedMeta(meta: NotebookMeta, settings: NotebookSettings, now: number): NotebookMeta {
  return {
    tier: settings.tier ?? meta.tier,
    triggers: settings.triggers ? triggersOf(settings.triggers) : meta.triggers,
    scopeGlobs: settings.scope_globs ? globsOf(settings.scope_globs) : meta.scopeGlobs,
    expiresAt:
      settings.expires_at === undefined ? meta.expiresAt : expiryOf(settings.expires_at, now),
    expiresNote:
      settings.expires_note === undefined ? meta.expiresNote : expiryNoteOf(settings.expires_note),
  };
}

const sizeOf = (entries: readonly { body: string }[]) =>
  entries.reduce((total, entry) => total + entry.body.length, 0);

const collapsed = (text: string) => text.replace(/\s+/g, " ").trim();

function cleaned(content: string): string {
  const text = sanitizedContextText(content, NOTEBOOK_LIMITS.entry * 8);
  if (text.length === 0) throw new Error("content is empty");
  if (text.length > NOTEBOOK_LIMITS.entry)
    throw new Fault(
      "too_long",
      `content is ${text.length} characters, over the ${NOTEBOOK_LIMITS.entry} limit`,
      { size: text.length, limit: NOTEBOOK_LIMITS.entry },
    );
  return text;
}

function matching<T extends Draft>(entries: readonly T[], oldText: string): T {
  if (oldText.length === 0) throw new Error("old_text is empty");
  const found = entries.filter((entry) => entry.body.includes(oldText));
  if (found.length !== 1)
    throw found.length === 0
      ? new Fault("no_match", "old_text matches no entry")
      : new Fault("many_match", `old_text matches ${found.length} entries`);
  if (found[0]!.id.startsWith(PENDING))
    throw new Error("old_text matches an entry added by this call");
  return found[0]!;
}

function edited(before: string, oldText: string, content: string): string {
  const count = before.split(oldText).length - 1;
  if (count > 1)
    throw new Error(`old_text occurs ${count} times in the entry; give a longer passage`);
  const at = before.indexOf(oldText);
  const next = before.slice(0, at) + content + before.slice(at + oldText.length);
  if (collapsed(next) === "") throw new Error("the entry would be empty; use remove");
  return cleaned(next);
}

function nextBody(
  before: string,
  operation: Extract<NotebookOperation, { action: "patch" | "edit" | "set" }>,
): string {
  if (operation.action === "set") return before;
  if (operation.action === "patch") return cleaned(operation.content);
  if (operation.content !== undefined) return edited(before, operation.old_text, operation.content);
  const { tier, triggers, scope_globs, expires_at, expires_note } = operation;
  if ([tier, triggers, scope_globs, expires_at, expires_note].every((part) => part === undefined))
    throw new Error("content is required; use an empty string to delete the passage");
  return before;
}

function identified<T extends Draft>(entries: readonly T[], id: string): T {
  const entry = entries.find((candidate) => candidate.id === id);
  if (!entry || id.startsWith(PENDING)) throw new Error("the entry is no longer in the notebook");
  return entry;
}

function duplicateOf<T extends { body: string }>(entries: readonly T[], body: string) {
  return entries.find((entry) => collapsed(entry.body) === collapsed(body));
}

type Sized = {
  readonly body: string;
  readonly tier: NotebookTier;
  readonly expiresAt: number | null;
};

const inTier = <T extends { readonly tier: NotebookTier }>(
  entries: readonly T[],
  tier: NotebookTier,
) => entries.filter((entry) => entry.tier === tier);

function overLimit(
  scope: NotebookScope,
  all: readonly Sized[],
  now: number,
): { reason: string; tier: NotebookTier; code: "full" | null } | null {
  const entries = all.filter((entry) => !isExpired(entry, now));
  const size = sizeOf(inTier(entries, "core"));
  const limit = NOTEBOOK_LIMITS[scope.kind];
  if (size > limit)
    return {
      reason: `the notebook would hold ${size} characters, over its ${limit} limit`,
      tier: "core",
      code: "full",
    };
  const episodic = inTier(entries, "episodic");
  const episodicLimit = NOTEBOOK_EPISODIC_LIMITS[scope.kind];
  if (episodic.length > 0 && episodicLimit === 0)
    return { reason: "this notebook has no episodic notes", tier: "episodic", code: null };
  const episodicSize = sizeOf(episodic);
  if (episodicSize > episodicLimit)
    return {
      reason: `the episodic notes would hold ${episodicSize} characters, over their ${episodicLimit} limit`,
      tier: "episodic",
      code: null,
    };
  return null;
}

export function checkLimit(scope: NotebookScope, entries: readonly Sized[], now: number): void {
  const over = overLimit(scope, entries, now);
  if (!over) return;
  const line = `${over.reason}; remove or shorten entries in the same call`;
  throw new Refusal(line, null, undefined, { code: over.code, line });
}

function plan(current: readonly Draft[], operations: readonly NotebookOperation[], now: number) {
  const entries: Draft[] = current.map(({ id, body, meta }) => ({ id, body, meta }));
  const writes: NotebookWrite[] = [];
  const applied: NotebookApplied[] = [];
  for (const [index, operation] of operations.entries()) {
    try {
      if (operation.action === "add") {
        const body = cleaned(operation.content);
        const meta = changedMeta(metaOf(null), operation, now);
        const existing = duplicateOf(entries, body);
        if (existing && isExpired(existing.meta, now)) {
          const { id: entryId, meta: beforeMeta } = existing;
          applied.push({ action: "add", entryId, duplicate: false });
          writes.push({
            action: "patch",
            entryId,
            before: existing.body,
            beforeMeta,
            body,
            meta,
          });
          Object.assign(existing, { body, meta });
          continue;
        }
        const entryId =
          existing?.id ?? `${PENDING}${writes.filter((w) => w.action === "add").length}`;
        applied.push({ action: "add", entryId, duplicate: existing !== undefined });
        if (existing) continue;
        entries.push({ id: entryId, body, meta });
        writes.push({ action: "add", body, meta });
        continue;
      }
      const entry =
        "id" in operation && operation.id !== undefined
          ? identified(entries, operation.id)
          : matching(
              entries.filter(({ meta }) => !isExpired(meta, now)),
              "old_text" in operation ? operation.old_text : "",
            );
      const before = { before: entry.body, beforeMeta: entry.meta };
      applied.push({ action: operation.action, entryId: entry.id, duplicate: false });
      if (operation.action === "remove") {
        writes.push({ action: "remove", entryId: entry.id, ...before });
        entries.splice(entries.indexOf(entry), 1);
        continue;
      }
      const meta = changedMeta(entry.meta, operation, now);
      const body = nextBody(entry.body, operation);
      if (operation.action !== "patch" && body === entry.body && sameMeta(meta, entry.meta))
        throw new Error("the edit changes nothing");
      writes.push({ action: "patch", entryId: entry.id, ...before, body, meta });
      entry.body = body;
      entry.meta = meta;
    } catch (error) {
      const fault = faultOf(error as Error);
      throw new Refusal(`operation ${index + 1}: ${fault.line}`, index, undefined, fault);
    }
  }
  return { writes, applied, entries };
}

export function* stateSteps(q: Q, scope: NotebookScope, now: number): Steps<Notebook> {
  const { revision, entries: all } = yield* notebookStateSteps(q, scope);
  const entries = all.filter((entry) => !isExpired(entry, now));
  return {
    revision,
    entries,
    expired: all.filter((entry) => isExpired(entry, now)),
    size: sizeOf(inTier(entries, "core")),
    limit: NOTEBOOK_LIMITS[scope.kind],
    episodicSize: sizeOf(inTier(entries, "episodic")),
    episodicLimit: NOTEBOOK_EPISODIC_LIMITS[scope.kind],
  };
}

export async function refusing<T>(
  db: Db,
  scope: NotebookScope,
  now: number,
  body: (q: Q) => Steps<T>,
): Promise<T | Refused> {
  try {
    return await db.transaction(body);
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    const state = error.capacity ?? (await db.run((q) => stateSteps(q, scope, now)));
    return {
      ok: false,
      reason: error.reason,
      operation: error.operation,
      fault: error.fault,
      ...state,
    };
  }
}

export function readNotebook(db: Db, scope: NotebookScope, now = Date.now()): Promise<Notebook> {
  return db.run((q) => stateSteps(q, scope, now));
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
  const { now } = actor;
  return refusing(db, scope, now, function* (q) {
    if (operations.length < 1 || operations.length > OPERATIONS)
      throw new Refusal(`a call carries 1 to ${OPERATIONS} operations`);
    yield* lockNotebookSteps(q, scope, now);
    const current = yield* stateSteps(q, scope, now);
    const { writes, applied, entries } = plan(
      [...current.entries, ...current.expired].map((entry) => ({
        ...{ id: entry.id, body: entry.body, meta: metaOf(entry) },
      })),
      operations,
      now,
    );
    const over = overLimit(
      scope,
      entries.map(({ body, meta }) => ({ body, ...meta })),
      now,
    );
    if (over) {
      const { reason, code } = over;
      const line = `${reason}; remove or shorten entries in the same call`;
      if (!options?.capacityDetails) throw new Refusal(line, null, undefined, { code, line });
      const changeCounts = yield* notebookChangeCountsSteps(q, scope);
      throw new Refusal(`${reason}; remove entries in the same call`, null, {
        ...current,
        changeCounts,
        full: over.tier,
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
    return { ok: true as const, applied, changes, ...(yield* stateSteps(q, scope, now)) };
  });
}

function undoWrite(
  scope: NotebookScope,
  entries: readonly NotebookEntryRow[],
  change: NotebookChangeRow,
  now: number,
): NotebookWrite {
  const entry = entries.find((candidate) => candidate.id === change.entryId);
  if (change.action === "remove") {
    const body = change.before!;
    if (entry) throw new Refusal("the entry is already in the notebook");
    if (duplicateOf(entries, body)) throw new Refusal("the same text is in the notebook again");
    const meta = metaOf(change.beforeMeta);
    checkLimit(scope, [...entries, { body, ...meta }], now);
    return { action: "add", entryId: change.entryId, body, meta };
  }
  if (!entry) throw new Refusal("the entry is no longer in the notebook");
  const beforeMeta = metaOf(entry);
  if (
    entry.body !== change.after ||
    (change.afterMeta !== null && !sameMeta(beforeMeta, metaOf(change.afterMeta)))
  )
    throw new Refusal("the entry has changed since");
  const body = change.before;
  const current = { entryId: entry.id, before: entry.body, beforeMeta };
  if (body === null) return { action: "remove", ...current };
  const meta = change.beforeMeta === null ? beforeMeta : metaOf(change.beforeMeta);
  checkLimit(
    scope,
    entries.map((other) => (other === entry ? { body, ...meta } : other)),
    now,
  );
  return { action: "patch", ...current, body, meta };
}

export function undoableChange(
  scope: NotebookScope,
  entries: readonly NotebookEntryRow[],
  change: NotebookChangeRow,
  now: number,
): boolean {
  try {
    undoWrite(scope, entries, change, now);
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
  const { now } = actor;
  return refusing(db, scope, now, function* (q) {
    yield* lockNotebookSteps(q, scope, now);
    const [change] = yield* notebookChangesSteps(q, scope, { id: changeId });
    if (!change) throw new Refusal("no such change in this notebook");
    const { entries } = yield* notebookStateSteps(q, scope);
    const write = undoWrite(scope, entries, change, now);
    const changes = yield* writeNotebookSteps(q, scope, { writes: [write], ...actor });
    return { ok: true as const, changes, ...(yield* stateSteps(q, scope, now)) };
  });
}

const expirySuffix = (entry: Partial<NotebookMeta>) => {
  const expiry = notebookExpiryText(entry);
  return expiry && ` (${expiry})`;
};

export function renderNotebook(
  entries: readonly ({ readonly body: string } & Partial<NotebookMeta>)[],
): string {
  return entries.map((entry) => `- ${entry.body}${expirySuffix(entry)}`).join("\n");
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
  return [...new Set(textWords(query))].slice(0, SEARCH_WORDS);
}

const markScore = (marks: NotebookMarkCounts, id: string) => {
  const count = marks.get(id);
  return count ? count.useful - count.wrong : 0;
};

const markWeight = (score: number) => (score < 0 ? 1 / (1 - score) : 1 + Math.log2(1 + score) / 2);

const EPISODIC_HALF_LIFE_MS = 30 * 86_400_000;

type RankedEntry = BriefEntry & { readonly relevance: number; readonly tier: NotebookTier };

const freshness = ({ tier, updatedAt }: RankedEntry, now: number) =>
  tier === "core" ? 1 : 2 ** (-Math.max(0, now - updatedAt) / EPISODIC_HALF_LIFE_MS);

export function rankNotebookMatches<T extends RankedEntry>(
  matches: readonly T[],
  marks: NotebookMarkCounts,
  now: number,
): T[] {
  const rank = (entry: T) =>
    entry.relevance * markWeight(markScore(marks, entry.id)) * freshness(entry, now);
  return matches.toSorted((a, b) => rank(b) - rank(a) || newestFirst(a, b));
}

export async function searchNotebook(
  db: Db,
  scope: NotebookScope,
  query: string,
  now: number,
): Promise<NotebookSearch> {
  const words = notebookSearchWords(query);
  const { matches, marks } = await db.run(function* (q) {
    return {
      matches: yield* searchNotebookSteps(q, scope, words, now),
      marks: yield* notebookMarkCountsSteps(q, scope),
    };
  });
  const whole = matches.filter((entry) => entry.everyWord);
  const everyWord = whole.length > 0;
  return {
    entries: rankNotebookMatches(everyWord ? whole : matches, marks, now),
    everyWord,
    marks,
  };
}

type BriefEntry = { readonly id: string; readonly body: string; readonly updatedAt: number };

type NotebookBriefSelection<T> = {
  shown: T[];
  omitted: number;
  omittedChars: number;
};

const newestFirst = (a: BriefEntry, b: BriefEntry) =>
  b.updatedAt - a.updatedAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

export type NotebookIssue = { readonly text: string; readonly paths: readonly string[] };

type NotebookScopeMatch = (entry: Pick<NotebookMeta, "triggers" | "scopeGlobs">) => boolean;

const PATH_IN_TEXT = /[\w@.-]+(?:\/[\w@.*-]+)*\/?/g;

const plainPath = (path: string) => path.replace(/^(?:\.\/)+/, "").replace(/[./]+$/, "");

/* Why: A named folder matches a glob over its files, so src/merge matches src/merge/**. */
export function notebookScopeMatcher(issue: NotebookIssue): NotebookScopeMatch {
  const words = ` ${textWords(issue.text).join(" ")} `;
  const written = (issue.text.match(PATH_IN_TEXT) ?? []).filter((part) => /\/|\.\w+$/.test(part));
  const named = [...written, ...issue.paths].map(plainPath);
  const paths = [...new Set(named)]
    .filter((path) => /[\p{L}\p{N}]/u.test(path))
    .flatMap((path) => [path, `${path}/_`]);
  return ({ triggers, scopeGlobs }) =>
    triggers.some((trigger) => words.includes(` ${textWords(trigger).join(" ")} `)) ||
    scopeGlobs.some((pattern) => {
      const glob = new Bun.Glob(pattern);
      return paths.some((path) => glob.match(path));
    });
}

export const isScopedEntry = (entry: Partial<NotebookMeta>) =>
  !!entry.triggers?.length || !!entry.scopeGlobs?.length;

const SCOPED_ENTRIES = 5;

export function notebookBriefEntries<T extends BriefEntry & Partial<NotebookMeta>>(
  entries: readonly T[],
  marks: NotebookMarkCounts,
  budget: number,
  matches: NotebookScopeMatch = () => false,
): NotebookBriefSelection<T> {
  const length = (entry: T) => entry.body.length + expirySuffix(entry).length;
  const total = entries.reduce((sum, entry) => sum + length(entry), 0);
  if (total <= budget) return { shown: [...entries], omitted: 0, omittedChars: 0 };
  const taken = new Set<T>();
  let used = 0;
  const fill = (ranked: readonly T[], limit: number) => {
    for (const entry of ranked)
      if (!taken.has(entry) && used + length(entry) <= limit) {
        taken.add(entry);
        used += length(entry);
      }
  };
  const score = (entry: T) => markScore(marks, entry.id);
  const ranked = [...entries].sort((a, b) => score(b) - score(a) || newestFirst(a, b));
  const general = ranked.filter((entry) => !isScopedEntry(entry));
  const matched = ranked.filter((entry) => isScopedEntry(entry) && matches(metaOf(entry)));
  fill(matched.slice(0, SCOPED_ENTRIES), Math.floor(budget / 2));
  fill(general.toSorted(newestFirst), used + Math.floor((budget - used) / 3));
  fill(general, budget);
  fill(matched, budget);
  const shown = entries.filter((entry) => taken.has(entry));
  const left = entries.filter((entry) => !taken.has(entry));
  return { shown, omitted: left.length, omittedChars: sizeOf(left) };
}
