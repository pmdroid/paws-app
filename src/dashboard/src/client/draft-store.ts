import { journalCaught } from "../journal";
import { workspaceScope } from "./workspace-identity";

/**
 * Private, per-tab text drafts kept in sessionStorage. Each entry is scoped by the signed-in
 * workspace and user, the form, the item and target (question, proposal or message box), and a
 * revision or head commit. The session envelope also carries the session, revision and head so a
 * changed target is invalidated instead of shown again. When storage fails the last known entries
 * stay in memory.
 */
const STORAGE_KEY = "paws.drafts.v1";

export interface DraftTarget {
  form: string;
  targetId: string;
  itemId?: string;
  field?: string;
  sessionId?: string;
  revision?: string;
  head?: string;
}

interface StoredEntry {
  text: string;
  sessionId: string;
  revision: string;
  head: string;
}

type StoredState = Record<string, StoredEntry>;

interface ParsedKey {
  workspaceId: string;
  userId: string;
  form: string;
  itemId: string;
  targetId: string;
  field: string;
}

const cache = new Map<string, StoredEntry>();
const unbound = new Map<string, StoredEntry>();
const dirty = new Set<string>();
const tombstones = new Set<string>();
const clearListeners = new Set<() => void>();

/** Registers a module callback to drop its in-memory draft targets when all drafts are cleared. */
export function onClearTextDrafts(listener: () => void): void {
  clearListeners.add(listener);
}

function storage(): Storage | null {
  try {
    return globalThis.sessionStorage ?? null;
  } catch (error) {
    journalCaught(error, "draft-store.storage", null);
    return null;
  }
}

function parseState(raw: string | null): StoredState | null {
  if (raw === null) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const state: StoredState = Object.create(null);
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value !== "object" || value === null) continue;
      const entry = value as Record<string, unknown>;
      if (typeof entry.text !== "string") continue;
      state[key] = {
        text: entry.text,
        sessionId: typeof entry.sessionId === "string" ? entry.sessionId : "",
        revision: typeof entry.revision === "string" ? entry.revision : "",
        head: typeof entry.head === "string" ? entry.head : "",
      };
    }
    return state;
  } catch {
    return null;
  }
}

function parseKey(key: string): ParsedKey | null {
  try {
    const parsed: unknown = JSON.parse(key);
    if (!Array.isArray(parsed) || parsed.length !== 6) return null;
    const [workspaceId, userId, form, itemId, targetId, field] = parsed;
    if (
      typeof workspaceId !== "string" ||
      typeof userId !== "string" ||
      typeof form !== "string" ||
      typeof itemId !== "string" ||
      typeof targetId !== "string" ||
      typeof field !== "string"
    )
      return null;
    return { workspaceId, userId, form, itemId, targetId, field };
  } catch {
    return null;
  }
}

function identityKey(): [string, string] {
  const scope = workspaceScope();
  return [scope.workspaceId, scope.userId];
}

function draftKey(target: DraftTarget): string {
  const [workspaceId, userId] = identityKey();
  return JSON.stringify([
    workspaceId,
    userId,
    target.form,
    target.itemId ?? "",
    target.targetId,
    target.field ?? "",
  ]);
}

// A draft written before an authoritative identity or target is available is only in memory.
function mayPersist(target: DraftTarget): boolean {
  const [workspace, user] = identityKey();
  return !!workspace && !!user && (target.form === "new-work" || !!target.itemId);
}

function rememberState(state: StoredState): void {
  cache.clear();
  for (const [key, entry] of Object.entries(state)) cache.set(key, entry);
}

function readState(): StoredState {
  const store = storage();
  if (store) {
    try {
      const raw = store.getItem(STORAGE_KEY);
      const parsed = parseState(raw);
      const state = parsed ?? {};
      for (const key of tombstones) delete state[key];
      for (const key of dirty) {
        const entry = cache.get(key);
        if (entry) state[key] = entry;
        else delete state[key];
      }
      rememberState(state);
      return state;
    } catch (error) {
      journalCaught(error, "draft-store.read", null);
    }
  }
  const fallback: StoredState = Object.create(null);
  for (const [key, entry] of cache) if (!tombstones.has(key)) fallback[key] = entry;
  return fallback;
}

function flush(): void {
  if (dirty.size === 0 && tombstones.size === 0) return;
  const store = storage();
  if (!store) return;
  let state: StoredState;
  try {
    const raw = store.getItem(STORAGE_KEY);
    state = parseState(raw) ?? {};
  } catch (error) {
    journalCaught(error, "draft-store.flush.read", null);
    return;
  }
  for (const key of tombstones) delete state[key];
  for (const key of dirty) {
    const entry = cache.get(key);
    if (entry) state[key] = entry;
    else delete state[key];
  }
  try {
    store.setItem(STORAGE_KEY, JSON.stringify(state));
    dirty.clear();
    tombstones.clear();
    rememberState(state);
  } catch (error) {
    journalCaught(error, "draft-store.flush.write", null);
  }
}

function matches(entry: StoredEntry, target: DraftTarget): boolean {
  return (
    entry.sessionId === (target.sessionId ?? "") &&
    entry.revision === (target.revision ?? "") &&
    entry.head === (target.head ?? "")
  );
}

function removeKey(key: string): void {
  cache.delete(key);
  dirty.delete(key);
  tombstones.add(key);
  flush();
}

/** The stored text for `target`, after checking its session, revision and head still match. */
export function readTextDraft(target: DraftTarget): string {
  const key = draftKey(target);
  const entry = mayPersist(target) ? readState()[key] : unbound.get(key);
  if (!entry) return "";
  if (!matches(entry, target)) {
    unbound.delete(key);
    if (mayPersist(target)) removeKey(key);
    return "";
  }
  return entry.text;
}

/** Stores private text for `target`, or removes it with null or empty text. */
export function writeTextDraft(target: DraftTarget, text: string | null): void {
  const key = draftKey(target);
  if (text === null || text === "") {
    unbound.delete(key);
    if (mayPersist(target)) removeKey(key);
    return;
  }
  const entry: StoredEntry = {
    text,
    sessionId: target.sessionId ?? "",
    revision: target.revision ?? "",
    head: target.head ?? "",
  };
  if (!mayPersist(target)) {
    unbound.set(key, entry);
    return;
  }
  cache.set(key, entry);
  tombstones.delete(key);
  dirty.add(key);
  flush();
}

/**
 * Removes drafts for one form target in the current workspace and user. With `itemId`, an
 * unbound legacy entry and that item's entries are removed, while another item's stay.
 */
export function clearTextDrafts(form: string, targetId: string, itemId?: string): void {
  const state = readState();
  const [workspaceId, userId] = identityKey();
  let changed = false;
  for (const key of [...Object.keys(state), ...unbound.keys()]) {
    const scope = parseKey(key);
    if (
      !scope ||
      scope.workspaceId !== workspaceId ||
      scope.userId !== userId ||
      scope.form !== form ||
      scope.targetId !== targetId ||
      (itemId !== undefined && scope.itemId !== "" && scope.itemId !== itemId)
    )
      continue;
    unbound.delete(key);
    delete state[key];
    cache.delete(key);
    dirty.delete(key);
    tombstones.add(key);
    changed = true;
  }
  if (changed) flush();
}

/** Removes drafts of one item whose target is no longer open. */
export function pruneTextDrafts(
  form: string,
  itemId: string,
  keep: (targetId: string) => boolean,
): void {
  const state = readState();
  const [workspaceId, userId] = identityKey();
  let changed = false;
  for (const key of [...Object.keys(state), ...unbound.keys()]) {
    const scope = parseKey(key);
    if (
      !scope ||
      scope.workspaceId !== workspaceId ||
      scope.userId !== userId ||
      scope.form !== form ||
      scope.itemId !== itemId ||
      keep(scope.targetId)
    )
      continue;
    unbound.delete(key);
    delete state[key];
    cache.delete(key);
    dirty.delete(key);
    tombstones.add(key);
    changed = true;
  }
  if (changed) flush();
}

/** Clears every private draft in this tab, on logout or revoked access. */
export function clearAllTextDrafts(): void {
  cache.clear();
  unbound.clear();
  dirty.clear();
  tombstones.clear();
  for (const listener of clearListeners) listener();
  const store = storage();
  if (!store) return;
  try {
    store.removeItem(STORAGE_KEY);
  } catch (error) {
    journalCaught(error, "draft-store.clear", null);
    try {
      store.setItem(STORAGE_KEY, "{}");
    } catch (caughtError2) {
      journalCaught(caughtError2, "draft-store.clear.write", null);
    }
  }
}
