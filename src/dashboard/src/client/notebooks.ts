import { journalCaught } from "../journal";
import { readCsrfToken } from "./csrf";
import { esc } from "./format";
import { renderMarkup } from "./theme";
import { saveBar, settingsFold, settingsRow, settingsSection } from "./ui/design-markup";

type Kind = "user" | "project" | "repository";
type Summary = { kind: Kind; id: string; name: string; size: number; limit: number };
type Entry = { id: string; body: string };
type Change = {
  id: string;
  action: "add" | "patch" | "remove";
  before: string | null;
  after: string | null;
  item: string | null;
  actor: string | null;
  at: number;
  undoable: boolean;
};
type Notebook = {
  kind: Kind;
  id: string;
  size: number;
  limit: number;
  entries: Entry[];
  changes: Change[];
};
type Operation =
  | { action: "add"; content: string }
  | { action: "patch"; old_text: string; content: string }
  | { action: "remove"; old_text: string };
type Draft = { base: Entry[]; text: string };

type NotebookView = {
  tab: Kind;
  list: Summary[] | null;
  notebooks: Record<string, Notebook>;
  open: string[];
  allChanges: string[];
  drafts: Record<string, Draft>;
  errors: Record<string, string>;
  busy: string | null;
  notice: string | null;
};

const OPERATIONS_PER_CALL = 8;
const CHANGES_SHOWN = 5;

export const NOTEBOOK_EMPTY = "Nothing here yet. Agents add what the next agent should know.";
export const NOTEBOOK_OWN_EMPTY = "Nothing yet. Write down what you want to keep.";
export const NOTEBOOK_FULL = "This notebook is full. Remove or shorten a note first.";
export const NOTEBOOK_CHANGED =
  "This notebook changed while you were editing. Your text now includes the new notes. Check it and save again.";

const TABS: { kind: Kind; label: string; hint: string; none: string }[] = [
  {
    kind: "user",
    label: "Yours",
    hint: "Only you can see it. Leave a blank line between notes.",
    none: "",
  },
  {
    kind: "project",
    label: "Projects",
    hint: "Agents read these notes when they work on this project. Leave a blank line between notes.",
    none: "No project notebooks yet. Agents add what the next agent should know.",
  },
  {
    kind: "repository",
    label: "Repositories",
    hint: "Agents read these notes when they work in this repository. Leave a blank line between notes.",
    none: "No repository notebooks yet. Agents add what the next agent should know.",
  },
];

const VERBS = { add: "added", patch: "changed", remove: "removed" } as const;

const count = (value: number) => value.toLocaleString("en-US");
const text = (value: string) => esc(value).replaceAll("\n", "<br>");
const keyOf = ({ kind, id }: { kind: Kind; id: string }) => `${kind}:${id}`;
const joined = (notes: readonly string[]) => notes.join("\n\n");
const paragraphs = (value: string) =>
  value
    .split(/\n(?:[^\S\n]*\n)+/)
    .map((part) => part.trim())
    .filter(Boolean);

function when(at: number): string {
  const sameYear = new Date(at).getFullYear() === new Date().getFullYear();
  return new Intl.DateTimeFormat("en-US", {
    ...(sameYear ? {} : { year: "numeric" }),
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(at);
}

export function notebookError(reason: string): string {
  if (/would hold \d+ characters, over its \d+ limit/.test(reason)) return NOTEBOOK_FULL;
  const plain = reason.replace(/^operation \d+: /, "");
  const long = /^content is (\d+) characters, over the (\d+) limit$/.exec(plain);
  if (long)
    return `One note is ${count(Number(long[1]))} characters. Keep each note to ${count(Number(long[2]))}, or split it with a blank line.`;
  if (plain === "old_text matches no entry") return NOTEBOOK_CHANGED;
  if (/^old_text matches \d+ entries$/.test(plain))
    return "Two notes hold the same text. Change or remove the longer one first.";
  return `${plain.charAt(0).toUpperCase()}${plain.slice(1)}${/[.!?]$/.test(plain) ? "" : "."}`;
}

function notesIn(value: string, known: readonly Entry[]): string[] {
  const parts = paragraphs(value.replaceAll("\r\n", "\n"));
  const long = known
    .map((entry) => ({ body: entry.body, parts: paragraphs(entry.body) }))
    .filter((entry) => entry.parts.length > 1);
  const notes: string[] = [];
  for (let at = 0; at < parts.length;) {
    const whole = long.find((entry) => entry.parts.every((part, i) => parts[at + i] === part));
    notes.push(whole?.body ?? parts[at]!);
    at += whole?.parts.length ?? 1;
  }
  return notes;
}

function likeness(a: string, b: string): number {
  const [left, right] = [a, b].map((value) => new Set(value.toLowerCase().match(/\w+/g) ?? []));
  const shared = [...left!].filter((word) => right!.has(word)).length;
  return shared / Math.max(left!.size, right!.size, 1);
}

export function notebookOperations({ base, text: value }: Draft): Operation[] {
  const old = base.map((entry) => entry.body);
  const written = notesIn(value, base).filter((note) => {
    const same = old.indexOf(note);
    if (same >= 0) old.splice(same, 1);
    return same < 0;
  });
  const patches: Operation[] = [];
  const adds: Operation[] = [];
  const only = old.length === 1 && written.length === 1;
  for (const content of written) {
    const [match] = old
      .map((body) => ({ body, score: only ? 1 : likeness(body, content) }))
      .filter(({ score }) => score >= 0.3)
      .toSorted((a, b) => b.score - a.score);
    if (match) {
      old.splice(old.indexOf(match.body), 1);
      patches.push({ action: "patch", old_text: match.body, content });
    } else adds.push({ action: "add", content });
  }
  const removes = old.map((body): Operation => ({ action: "remove", old_text: body }));
  return [...removes, ...patches, ...adds];
}

export function rebaseNotebookDraft(draft: Draft, next: Entry[]): Draft {
  const same =
    draft.base.length === next.length &&
    draft.base.every((entry, i) => entry.id === next[i]!.id && entry.body === next[i]!.body);
  if (same) return draft;
  const notes = notesIn(draft.text, draft.base);
  for (const entry of draft.base) {
    const at = notes.indexOf(entry.body);
    if (at < 0) continue;
    const current = next.find((candidate) => candidate.id === entry.id);
    if (current) notes[at] = current.body;
    else notes.splice(at, 1);
  }
  for (const entry of next)
    if (!draft.base.some((known) => known.id === entry.id) && !notes.includes(entry.body))
      notes.push(entry.body);
  return { base: next, text: joined(notes) };
}

const draftSize = (draft: Draft) =>
  notesIn(draft.text, draft.base).reduce((total, note) => total + note.length, 0);

function characters(size: number, limit: number): string {
  const over = size - limit;
  return `${count(size)} of ${count(limit)} characters${over > 0 ? `. Remove ${count(over)} to save.` : ""}`;
}

function alert(message: string | undefined): string {
  return message ? `<p class="notebook-error" role="alert">${esc(message)}</p>` : "";
}

function renderChange(view: NotebookView, key: string, change: Change): string {
  const who = change.actor ?? (change.item ? "An agent" : "Someone");
  const item = change.item ? ` for <span class="mono">${esc(change.item)}</span>` : "";
  const body = (label: string, value: string) => `<p class="ds-hint">${label}${text(value)}</p>`;
  const detail =
    change.action === "patch"
      ? `${body("Now: ", change.after ?? "")}${body("Before: ", change.before ?? "")}`
      : body("", change.after ?? change.before ?? "");
  const blocked = view.busy || view.drafts[key] ? "disabled" : "";
  const undo = change.undoable
    ? `<button class="btn compact" data-variant="ghost" type="button" data-notebook-undo="${esc(change.id)}" data-notebook-key="${esc(key)}" ${blocked}>Undo</button>`
    : "";
  return `<li><div><p>${esc(who)} ${VERBS[change.action]} a note${item}</p>${detail}${alert(view.errors[`undo:${change.id}`])}</div><time datetime="${new Date(change.at).toISOString()}">${esc(when(change.at))}</time>${undo}</li>`;
}

function renderNotebook(view: NotebookView, summary: Summary): string {
  const key = keyOf(summary);
  const notebook = view.notebooks[key];
  if (!notebook)
    return view.errors[key]
      ? `${alert(view.errors[key])}<button class="btn compact" type="button" data-notebook-retry="${esc(key)}">Try again</button>`
      : '<p class="ds-hint" role="status">Loading notes…</p>';
  const { hint } = TABS.find((tab) => tab.kind === summary.kind)!;
  const draft = view.drafts[key];
  const id = `notes-${key}`;
  const value = draft?.text ?? joined(notebook.entries.map((entry) => entry.body));
  const notes = `<textarea id="${esc(id)}" data-notebook-notes="${esc(key)}" placeholder="${summary.kind === "user" ? NOTEBOOK_OWN_EMPTY : NOTEBOOK_EMPTY}" aria-describedby="${esc(id)}-hint ${esc(id)}-size" ${view.busy ? "readonly" : ""}>${esc(value)}</textarea><p class="ds-hint" id="${esc(id)}-size">${characters(draft ? draftSize(draft) : notebook.size, notebook.limit)}</p>`;
  const changes = notebook.changes.toSorted((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1));
  const shown = view.allChanges.includes(key) ? changes : changes.slice(0, CHANGES_SHOWN);
  const more =
    shown.length < changes.length
      ? `<button class="btn compact" data-variant="ghost" type="button" data-notebook-changes="${esc(key)}">Show all ${changes.length} changes</button>`
      : "";
  const history =
    changes.length === 0
      ? '<p class="ds-hint">No changes yet.</p>'
      : `<ol class="notebook-changes" role="list" aria-label="Recent changes">${shown.map((change) => renderChange(view, key, change)).join("")}</ol>${more}`;
  const undoHint = draft
    ? "Save or discard your edit before you undo a change."
    : "Undo restores the previous version.";
  return `${settingsRow({ label: "Notes", controlId: id, hint }, notes)}${settingsRow({ label: "Recent changes", hint: undoHint }, history)}`;
}

function renderTabs(view: NotebookView, list: Summary[]): string {
  const tabs = TABS.map(({ kind, label }) => {
    const total = kind === "user" ? 0 : list.filter((notebook) => notebook.kind === kind).length;
    return `<button class="ds-tab" type="button" data-notebook-tab="${kind}" aria-pressed="${view.tab === kind}">${label}${total ? ` <span class="ds-count">${total}</span>` : ""}</button>`;
  }).join("");
  return `<div data-design-primitive=""><div class="ds-tabs" role="group" aria-label="Notebooks">${tabs}</div></div>`;
}

function renderNotebooks(view: NotebookView): string {
  if (!view.list)
    return view.errors.list
      ? `<div>${alert(view.errors.list)}<button class="btn compact" type="button" data-notebook-retry="list">Try again</button></div>`
      : '<p class="ds-hint" role="status">Loading notebooks…</p>';
  const listed = view.list.filter((notebook) => notebook.kind === view.tab);
  const tab = TABS.find(({ kind }) => kind === view.tab)!;
  const body =
    view.tab === "user"
      ? `${settingsSection("Your notebook")}${listed.map((notebook) => renderNotebook(view, notebook)).join("")}`
      : `${settingsSection(tab.label)}${
          listed
            .map((notebook) => {
              const key = keyOf(notebook);
              return settingsFold(
                {
                  id: `notebook-${key}`,
                  open: view.open.includes(key),
                  label: notebook.name,
                  value: characters(notebook.size, notebook.limit),
                },
                renderNotebook(view, notebook),
              );
            })
            .join("") || `<p class="ds-hint notebook-none">${tab.none}</p>`
        }`;
  return `<form class="notebook" id="notebooks-form">${renderTabs(view, view.list)}${body}</form>`;
}

function renderBar(view: NotebookView): string {
  if (!view.list) return "";
  const pending = Object.keys(view.drafts).map((key) => {
    const summary = view.list?.find((notebook) => keyOf(notebook) === key);
    return summary?.kind === "user" ? "your notebook" : (summary?.name ?? "another notebook");
  });
  const status = view.busy
    ? view.busy
    : pending.length
      ? `Unsaved changes in ${new Intl.ListFormat("en-US").format(pending)}`
      : view.notice;
  const disabled = view.busy ? " disabled" : "";
  return saveBar(
    `<button class="btn primary" type="submit" form="notebooks-form" aria-keyshortcuts="Meta+S Control+S"${disabled}>Save</button><button class="btn" data-variant="ghost" type="reset" form="notebooks-form" aria-keyshortcuts="Escape"${disabled}>Discard changes</button><div class="notebook-status">${view.errors.save ? alert(view.errors.save) : `<p role="status">${esc(status ?? "")}</p>`}</div><span class="notebook-keys" aria-hidden="true"><kbd class="ds-key">⌘S</kbd>Save<kbd class="ds-key">esc</kbd>Discard</span>`,
  );
}

const blank = (): NotebookView => ({
  tab: "user",
  list: null,
  notebooks: {},
  open: [],
  allChanges: [],
  drafts: {},
  errors: {},
  busy: null,
  notice: null,
});

const without = <T>(record: Record<string, T>, key: string): Record<string, T> => {
  const { [key]: _dropped, ...rest } = record;
  return rest;
};

export function createNotebooks(): {
  mount(root: HTMLElement | null, engine: string | null): void;
} {
  let root: HTMLElement | null = null;
  let engine: string | null = null;
  let view = blank();
  const bar = () => document.querySelector("#page-chrome");
  const paintBar = () => {
    const chrome = bar();
    if (root && chrome) renderMarkup(chrome, renderBar(view));
  };
  const paint = (preserveEdits = true) => {
    if (!root) return;
    renderMarkup(root, renderNotebooks(view), { preserveEdits });
    paintBar();
  };
  const receive = (notebook: Notebook) => {
    const key = keyOf(notebook);
    const draft = view.drafts[key];
    if (draft)
      view.drafts = { ...view.drafts, [key]: rebaseNotebookDraft(draft, notebook.entries) };
    view.notebooks = { ...view.notebooks, [key]: notebook };
    view.list = (view.list ?? []).map((summary) =>
      keyOf(summary) === key ? { ...summary, size: notebook.size } : summary,
    );
  };
  const request = async (at: string, path: string, body?: unknown): Promise<unknown> => {
    const current = engine;
    if (!current) return null;
    view.errors = without(view.errors, at);
    try {
      const response = await fetch(new URL(path, current), {
        method: body === undefined ? "GET" : "POST",
        cache: "no-store",
        headers: {
          Accept: "application/json",
          ...(body === undefined
            ? {}
            : { "Content-Type": "application/json", "x-paws-csrf": readCsrfToken(document) }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const data = await response.json().catch(() => ({}));
      if (current !== engine) return null;
      if (response.ok) return data;
      if (data.notebook) receive(data.notebook as Notebook);
      view.errors = {
        ...view.errors,
        [at]:
          typeof data.error === "string" && data.error
            ? notebookError(data.error)
            : `Request failed (${response.status}).`,
      };
    } catch (error) {
      journalCaught(error, "notebooks.createNotebooks.request", null);
      if (current === engine)
        view.errors = {
          ...view.errors,
          [at]: error instanceof Error ? error.message : "Could not load.",
        };
    }
    return null;
  };
  const pathOf = (key: string) => {
    const split = key.indexOf(":");
    return `/api/notebooks/${key.slice(0, split)}/${encodeURIComponent(key.slice(split + 1))}`;
  };
  const load = async (key: string) => {
    const notebook = await request(key, pathOf(key));
    if (notebook) receive(notebook as Notebook);
    paint();
  };
  const loadAll = async () => {
    const data = (await request("list", "/api/notebooks")) as { notebooks: Summary[] } | null;
    if (data) view.list = data.notebooks.toSorted((a, b) => a.name.localeCompare(b.name));
    paint();
    const wanted = (view.list ?? [])
      .filter((notebook) => notebook.kind === "user" || view.open.includes(keyOf(notebook)))
      .map(keyOf);
    await Promise.all(wanted.map(load));
  };
  const save = async () => {
    if (view.busy) return;
    view.errors = without(view.errors, "save");
    const drafts = Object.entries(view.drafts);
    view.notice = drafts.length ? "Saved" : "No unsaved changes";
    if (drafts.length === 0) return paintBar();
    view.busy = "Saving…";
    paint();
    for (const [key, draft] of drafts) {
      const operations = notebookOperations(draft);
      let saved = true;
      for (let at = 0; saved && at < operations.length; at += OPERATIONS_PER_CALL) {
        const notebook = await request("save", `${pathOf(key)}/edits`, {
          operations: operations.slice(at, at + OPERATIONS_PER_CALL),
        });
        if (notebook) receive(notebook as Notebook);
        else saved = false;
      }
      if (!saved) break;
      view.drafts = without(view.drafts, key);
    }
    view.busy = null;
    paint(false);
  };
  const undo = async (key: string, changeId: string) => {
    view.busy = "Undoing…";
    view.notice = null;
    paint();
    const notebook = await request(`undo:${changeId}`, `${pathOf(key)}/undo`, { changeId });
    if (notebook) {
      receive(notebook as Notebook);
      view.notice = "Change undone";
    }
    view.busy = null;
    paint();
  };
  const click = (event: Event) => {
    const button = (event.target as Element).closest<HTMLElement>("button");
    if (!button || !root?.contains(button)) return;
    const data = button.dataset;
    if (data.notebookTab) {
      view.tab = data.notebookTab as Kind;
      paint();
      root.querySelector<HTMLElement>(`[data-notebook-tab="${view.tab}"]`)?.focus();
    } else if (data.notebookRetry === "list") void loadAll();
    else if (data.notebookRetry) void load(data.notebookRetry);
    else if (data.notebookChanges) {
      view.allChanges = [...view.allChanges, data.notebookChanges];
      paint();
    } else if (data.notebookUndo && data.notebookKey && !view.busy)
      void undo(data.notebookKey, data.notebookUndo);
  };
  const toggle = (event: Event) => {
    const details = event.target as HTMLDetailsElement;
    if (!details.id.startsWith("notebook-")) return;
    const key = details.id.slice("notebook-".length);
    if (details.open === view.open.includes(key)) return;
    view.open = details.open ? [...view.open, key] : view.open.filter((open) => open !== key);
    if (details.open && !view.notebooks[key]) void load(key);
  };
  const input = (event: Event) => {
    const field = event.target as HTMLTextAreaElement;
    const key = field.dataset.notebookNotes;
    const notebook = key ? view.notebooks[key] : undefined;
    if (!key || !notebook || view.busy) return;
    const was = Object.keys(view.drafts).length;
    const base = view.drafts[key]?.base ?? notebook.entries;
    const draft = { base, text: field.value };
    const dirty = field.value !== joined(base.map((entry) => entry.body));
    view.drafts = dirty ? { ...view.drafts, [key]: draft } : without(view.drafts, key);
    view.notice = null;
    if (was !== Object.keys(view.drafts).length || view.errors.save) {
      view.errors = without(view.errors, "save");
      paint();
    } else {
      const size = field.ownerDocument.getElementById(`${field.id}-size`);
      if (size) size.textContent = characters(draftSize(draft), notebook.limit);
    }
  };
  const submit = (event: Event) => {
    event.preventDefault();
    void save();
  };
  const reset = (event: Event) => {
    event.preventDefault();
    if (view.busy) return;
    view.drafts = {};
    view.errors = without(view.errors, "save");
    view.notice = null;
    paint(false);
  };
  const shortcut = (event: KeyboardEvent) => {
    if (
      !root?.isConnected ||
      event.defaultPrevented ||
      event.isComposing ||
      event.altKey ||
      event.shiftKey ||
      document.querySelector('dialog[open], [role="dialog"]')
    )
      return;
    const command = event.metaKey || event.ctrlKey;
    if (command && event.key.toLowerCase() === "s") {
      event.preventDefault();
      if (!event.repeat) void save();
    } else if (!command && event.key === "Escape" && Object.keys(view.drafts).length > 0)
      reset(event);
  };
  const listeners = { click, input, submit, reset } as const;
  return {
    mount(next, nextEngine) {
      if (root === next && engine === nextEngine) return;
      if (root) {
        for (const [name, listener] of Object.entries(listeners))
          root.removeEventListener(name, listener);
        root.removeEventListener("toggle", toggle, true);
        document.removeEventListener("keydown", shortcut);
      }
      if (engine !== nextEngine) view = blank();
      root = next;
      engine = nextEngine;
      if (!root) {
        const chrome = bar();
        if (chrome?.querySelector('[form="notebooks-form"]')) renderMarkup(chrome, "");
        return;
      }
      for (const [name, listener] of Object.entries(listeners))
        root.addEventListener(name, listener);
      root.addEventListener("toggle", toggle, true);
      document.addEventListener("keydown", shortcut);
      if (!engine) view.errors = { list: "Connect to your Paws dashboard to read notebooks." };
      paint();
      if (engine && !view.busy) void loadAll();
    },
  };
}
