import { journalCaught } from "../journal";
import { readCsrfToken } from "./csrf";
import { esc } from "./format";
import { renderMarkup } from "./theme";
import { BookOpen, Check, ChevronDown, History, LockKeyhole, Undo2 } from "lucide-react";
import { actionStyle, heading, icon, workToolbar } from "./work-pages";

type Kind = "user" | "project" | "repository";
type Summary = { kind: Kind; id: string; name: string; size: number; limit: number };
type Meta = { tier?: "core" | "episodic"; triggers?: string[]; scopeGlobs?: string[] };
type Entry = { id: string; body: string } & Meta;
type Change = {
  id: string;
  action: "add" | "patch" | "remove";
  before: string | null;
  after: string | null;
  beforeMeta?: Meta | null;
  afterMeta?: Meta | null;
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
  episodic: Entry[];
  episodicSize?: number;
  episodicLimit?: number;
  changes: Change[];
};
type Operation =
  | { action: "add"; content: string }
  | { action: "patch"; old_text: string; content: string }
  | { action: "remove"; old_text: string }
  | { action: "remove"; id: string }
  | { action: "set"; id: string; tier?: string; triggers: string[]; scope_globs: string[] };
type Draft = { base: Entry[]; text: string };

type NotebookView = {
  tab: Kind;
  list: Summary[] | null;
  notebooks: Record<string, Notebook>;
  selected: Partial<Record<Kind, string>>;
  allChanges: string[];
  drafts: Record<string, Draft>;
  editing: { key: string; id: string; fields: Record<string, string> } | null;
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

const countLabel = (value: number) => value.toLocaleString("en-US");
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
    return `One note is ${countLabel(Number(long[1]))} characters. Keep each note to ${countLabel(Number(long[2]))}, or split it with a blank line.`;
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

const listed = (value: string) =>
  value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);

function audience({ tier, triggers = [], scopeGlobs = [] }: Meta): string {
  if (tier === "episodic") return "Only in search";
  const parts = [
    triggers.length ? `Issues that mention ${triggers.join(", ")}` : "",
    scopeGlobs.length ? `${triggers.length ? "paths" : "Paths"} ${scopeGlobs.join(", ")}` : "",
  ].filter(Boolean);
  return parts.join(" or ") || "Every issue";
}

function renderAudience(view: NotebookView, notebook: Notebook, key: string): string {
  if (notebook.kind === "user" || notebook.entries.length + notebook.episodic.length === 0)
    return "";
  const rows = [...notebook.entries, ...notebook.episodic].map((entry) => {
    const editing = view.editing?.key === key && view.editing.id === entry.id ? view.editing : null;
    const field = (name: string, label: string, hint: string) =>
      `<label>${label}<input type="text" id="note-${name}-${esc(entry.id)}" data-notebook-field="${name}" value="${esc(editing?.fields[name] ?? "")}" placeholder="${esc(hint)}" ${view.busy ? "readonly" : ""}></label>`;
    const tiers = [
      ["core", "In briefs"],
      ["episodic", "Only in search"],
    ] as const;
    const tier = `<label>Agents find it<select id="note-tier-${esc(entry.id)}" data-notebook-field="tier">${tiers.map(([value, label]) => `<option value="${value}">${label}</option>`).join("")}</select></label>`;
    const controls = editing
      ? `<div class="wp-note-fields">${tier}${field("triggers", "Words in the issue", "merge queue, rebase")}${field("scopeGlobs", "Paths", "src/merge/**")}</div>${alert(view.errors.set)}<div class="line"><button ${actionStyle()} type="button" data-notebook-set ${view.busy ? "disabled" : ""}>Save note</button><button ${actionStyle("ghost")} type="button" data-notebook-unset ${view.busy ? "disabled" : ""}>Cancel</button><button ${actionStyle("ghost")} type="button" data-notebook-drop ${view.busy ? "disabled" : ""}>Remove note</button></div>`
      : "";
    const edit = editing
      ? ""
      : `<button class="line" type="button" data-notebook-edit="${esc(entry.id)}" data-notebook-key="${esc(key)}" aria-label="Change who sees: ${esc(entry.body.slice(0, 60))}" ${view.busy ? "disabled" : ""}>Change</button>`;
    return `<li class="wp-revision"><div class="line"><b>${esc(audience(entry))}</b>${edit}</div><p class="wp-excerpt">${esc(entry.body)}</p>${controls}</li>`;
  });
  const searchOnly = notebook.episodic.length
    ? `<p>Only in search: ${characters(notebook.episodicSize ?? 0, notebook.episodicLimit ?? 0)}</p>`
    : "";
  return `<details class="wp-audience" id="${esc(`audience-${key}`)}"><summary>Where each note goes</summary><p>When a notebook is too long for a brief, a note with words or paths goes only to the issues that match. Separate values with commas. Notes that are only in search never go in a brief and don't count toward its limit.</p>${searchOnly}<ol role="list" aria-label="Where each note goes">${rows.join("")}</ol></details>`;
}

const draftSize = (draft: Draft) =>
  notesIn(draft.text, draft.base).reduce((total, note) => total + note.length, 0);

function characters(size: number, limit: number): string {
  const over = size - limit;
  return `${countLabel(size)} of ${countLabel(limit)} characters${over > 0 ? `. Remove ${countLabel(over)} to save.` : ""}`;
}

function alert(message: string | undefined): string {
  return message ? `<p class="notebook-error" role="alert">${esc(message)}</p>` : "";
}

function renderChange(view: NotebookView, key: string, change: Change): string {
  const who = change.actor ?? (change.item ? "An agent" : "Someone");
  const item = change.item ? ` for <code>${esc(change.item)}</code>` : "";
  const body = (label: string, value: string) => `<p>${label}${text(value)}</p>`;
  const resettled = change.action === "patch" && change.before === change.after;
  const detail = resettled
    ? body("", change.after ?? "") +
      body("Now for: ", audience(change.afterMeta ?? {})) +
      body("Before: ", audience(change.beforeMeta ?? {}))
    : change.action === "patch"
      ? body("Now: ", change.after ?? "") + body("Before: ", change.before ?? "")
      : body("", change.after ?? change.before ?? "");
  const undo = change.undoable
    ? `<button class="line" type="button" data-notebook-undo="${esc(change.id)}" data-notebook-key="${esc(key)}" ${view.busy || view.drafts[key] ? "disabled" : ""}>${icon(Undo2)}Undo</button>`
    : "";
  return `<li class="wp-revision"><div class="line"><b>${esc(who)} ${VERBS[change.action]} a note${item}</b><time datetime="${new Date(change.at).toISOString()}">${esc(when(change.at))}</time>${undo}</div>${detail}${alert(view.errors[`undo:${change.id}`])}</li>`;
}

function renderNotebook(view: NotebookView, summary: Summary): string {
  const key = keyOf(summary);
  const notebook = view.notebooks[key];
  if (!notebook)
    return view.errors[key]
      ? `${alert(view.errors[key])}<button ${actionStyle("outline")} type="button" data-notebook-retry="${esc(key)}">Try again</button>`
      : '<p role="status">Loading notes…</p>';
  const { hint } = TABS.find((tab) => tab.kind === summary.kind)!;
  const draft = view.drafts[key];
  const id = esc(`notes-${key}`);
  const value = draft?.text ?? joined(notebook.entries.map((entry) => entry.body));
  const count = notesIn(value, notebook.entries).length;
  const notes = `<section class="wp-editor"><h2 class="line">${icon(BookOpen)}${esc(summary.name)}<small id="${id}-count">${count} ${count === 1 ? "note" : "notes"}</small></h2>
   <p id="${id}-hint">${hint}</p><textarea aria-label="Notes" id="${id}" data-notebook-notes="${esc(key)}" placeholder="${summary.kind === "user" ? NOTEBOOK_OWN_EMPTY : NOTEBOOK_EMPTY}" aria-describedby="${id}-hint ${id}-size" ${view.busy ? "readonly" : ""}>${esc(value)}</textarea>
   <div class="line wp-foot"><small id="${id}-size">${characters(draft ? draftSize(draft) : notebook.size, notebook.limit)}</small><small>${draft ? "Unsaved changes" : "All changes saved"}</small></div>${renderAudience(view, notebook, key)}</section>`;
  const changes = notebook.changes.toSorted((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1));
  const shown = view.allChanges.includes(key) ? changes : changes.slice(0, CHANGES_SHOWN);
  const more =
    shown.length < changes.length
      ? `<button ${actionStyle("ghost")} type="button" data-notebook-changes="${esc(key)}">Show all ${changes.length} changes</button>`
      : "";
  const history =
    changes.length === 0
      ? '<p role="status">No changes yet.</p>'
      : `<ol role="list" aria-label="Recent changes">${shown.map((change) => renderChange(view, key, change)).join("")}</ol>${more}`;
  return `<div class="wp-split">${notes}<div class="wp-rail"><h2 class="line">${icon(History)}Recent changes</h2>${history}</div></div>`;
}

function currentNotebook(view: NotebookView) {
  const books = view.list?.filter((book) => book.kind === view.tab) ?? [];
  return books.find((book) => keyOf(book) === view.selected[view.tab]) ?? books[0];
}

function renderNotebooks(view: NotebookView): string {
  const list = view.list;
  const pending = Object.keys(view.drafts).map((key) => {
    const item = list?.find((b) => keyOf(b) === key);
    return item?.kind === "user" ? "your notebook" : (item?.name ?? "another notebook");
  });
  const disabled = view.busy || !pending.length ? "disabled" : "";
  const discard = pending.length
    ? `<button ${actionStyle("ghost")} type="reset" ${disabled}>Discard changes</button>`
    : "";
  const save = `<button ${actionStyle()} type="submit" aria-keyshortcuts="Meta+S Control+S" ${disabled}>${icon(Check)}Save changes</button>`;
  const header = heading(
    "Notebooks",
    "Keep personal notes and share context with agents across runs.",
    discard + save,
  );
  const tabs = TABS.map((tab) => {
    const total = tab.kind === "user" ? 0 : list?.filter((book) => book.kind === tab.kind).length;
    return `<button type="button" data-notebook-tab="${tab.kind}" aria-pressed="${tab.kind === view.tab}">${tab.label}${total ? ` <span>${total}</span>` : ""}</button>`;
  }).join("");
  const own = view.tab === "user";
  const book = currentNotebook(view);
  const options = (list ?? []).filter((b) => b.kind === view.tab);
  const picker =
    options.length > 1
      ? `<label class="line wp-picker"><select aria-label="Notebook" data-notebook-select>${options.map((b) => `<option value="${esc(keyOf(b))}">${esc(b.name)}</option>`).join("")}</select>${icon(ChevronDown)}</label>`
      : "";
  const tools = workToolbar(
    tabs,
    picker +
      `<small class="line">${own ? icon(LockKeyhole) + "Only you" : icon(BookOpen) + "Shared with agents"}</small>`,
  );
  const status =
    view.busy ??
    (pending.length
      ? "Unsaved changes in " + new Intl.ListFormat("en-US").format(pending)
      : view.notice);
  const notice = view.errors.save
    ? alert(view.errors.save)
    : status
      ? `<small role="status">${esc(status)}</small>`
      : "";
  const content = !list
    ? view.errors.list
      ? alert(view.errors.list) +
        `<button type="button" data-notebook-retry="list">Try again</button>`
      : "Loading notebooks…"
    : book
      ? renderNotebook(view, book)
      : `<p class="wp-empty">${TABS.find((t) => t.kind === view.tab)!.none}</p>`;
  return `<div data-design-primitive=""><form class="wp-view" id="notebooks-form">${header}${tools}${notice}${content}</form></div>`;
}

const blank = (): NotebookView => ({
  tab: "user",
  list: null,
  notebooks: {},
  selected: {},
  allChanges: [],
  drafts: {},
  editing: null,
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
  const paint = (preserveEdits = true) => {
    if (!root) return;
    renderMarkup(root, renderNotebooks(view), { preserveEdits });
    const picker = root.querySelector<HTMLSelectElement>("[data-notebook-select]");
    const selected = currentNotebook(view);
    if (picker && selected) picker.value = keyOf(selected);
    const tier = root.querySelector<HTMLSelectElement>('[data-notebook-field="tier"]');
    if (tier && view.editing) tier.value = view.editing.fields.tier ?? "core";
  };
  const receive = (answer: Omit<Notebook, "episodic">) => {
    const of = (tier: string) => answer.entries.filter((entry) => (entry.tier ?? "core") === tier);
    const notebook = { ...answer, entries: of("core"), episodic: of("episodic") };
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
    const book = currentNotebook(view);
    if (book) await load(keyOf(book));
  };
  const save = async () => {
    if (view.busy) return;
    view.errors = without(view.errors, "save");
    const drafts = Object.entries(view.drafts);
    view.notice = drafts.length ? "Saved" : "No unsaved changes";
    if (drafts.length === 0) return paint();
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
  const saveSettings = async (removes = false) => {
    const { editing } = view;
    if (view.busy || !editing) return;
    view.busy = "Saving…";
    view.notice = null;
    paint();
    const { id, key, fields } = editing;
    const operation: Operation = removes
      ? { action: "remove", id }
      : {
          action: "set",
          id,
          tier: fields.tier ?? "core",
          triggers: listed(fields.triggers ?? ""),
          scope_globs: listed(fields.scopeGlobs ?? ""),
        };
    const notebook = await request("set", `${pathOf(key)}/edits`, { operations: [operation] });
    if (notebook) {
      receive(notebook as Notebook);
      view.editing = null;
      view.notice = removes ? "Note removed" : "Saved";
    }
    view.busy = null;
    paint();
  };
  const editSettings = (key: string, id: string) => {
    const book = view.notebooks[key];
    const entry = [...(book?.entries ?? []), ...(book?.episodic ?? [])].find(
      (candidate) => candidate.id === id,
    );
    if (!entry) return;
    view.errors = without(view.errors, "set");
    view.editing = {
      key,
      id,
      fields: {
        tier: entry.tier ?? "core",
        triggers: (entry.triggers ?? []).join(", "),
        scopeGlobs: (entry.scopeGlobs ?? []).join(", "),
      },
    };
    paint();
    root?.querySelector<HTMLElement>("[data-notebook-field]")?.focus();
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
      const book = currentNotebook(view);
      paint(false);
      if (book && !view.notebooks[keyOf(book)]) void load(keyOf(book));
      root.querySelector<HTMLElement>(`[data-notebook-tab="${view.tab}"]`)?.focus();
    } else if (data.notebookRetry === "list") void loadAll();
    else if (data.notebookRetry) void load(data.notebookRetry);
    else if (data.notebookChanges) {
      view.allChanges = [...view.allChanges, data.notebookChanges];
      paint();
    } else if (data.notebookEdit && data.notebookKey)
      editSettings(data.notebookKey, data.notebookEdit);
    else if (data.notebookSet !== undefined) void saveSettings();
    else if (data.notebookDrop !== undefined) void saveSettings(true);
    else if (data.notebookUnset !== undefined) {
      view.editing = null;
      paint();
    } else if (data.notebookUndo && data.notebookKey && !view.busy)
      void undo(data.notebookKey, data.notebookUndo);
  };
  const change = (event: Event) => {
    const field = event.target as HTMLSelectElement;
    const setting = field.dataset.notebookField;
    if (setting && view.editing) view.editing.fields[setting] = field.value;
    if (!field.matches("[data-notebook-select]")) return;
    const key = field.value;
    view.selected[view.tab] = key;
    paint(false);
    if (!view.notebooks[key]) void load(key);
  };
  const input = (event: Event) => {
    const field = event.target as HTMLTextAreaElement;
    const setting = field.dataset.notebookField;
    if (setting && view.editing) {
      view.editing.fields[setting] = field.value;
      return;
    }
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
      const count = field.ownerDocument.getElementById(`${field.id}-count`);
      const length = notesIn(field.value, notebook.entries).length;
      if (count) count.textContent = length + (length === 1 ? " note" : " notes");
      const size = field.ownerDocument.getElementById(`${field.id}-size`);
      if (size) size.textContent = characters(draftSize(draft), notebook.limit);
    }
  };
  const submit = (event: Event) => {
    event.preventDefault();
    const field = (document.activeElement as HTMLElement | null)?.dataset?.notebookField;
    void (field && root?.contains(document.activeElement) ? saveSettings() : save());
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
  const listeners = { click, input, submit, reset, change } as const;
  return {
    mount(next, nextEngine) {
      if (root === next && engine === nextEngine) return;
      if (root) {
        for (const [name, listener] of Object.entries(listeners))
          root.removeEventListener(name, listener);

        document.removeEventListener("keydown", shortcut);
      }
      if (engine !== nextEngine) view = blank();
      root = next;
      engine = nextEngine;
      if (!root) return;
      for (const [name, listener] of Object.entries(listeners))
        root.addEventListener(name, listener);

      document.addEventListener("keydown", shortcut);
      if (!engine) view.errors = { list: "Connect to your Paws dashboard to read notebooks." };
      paint();
      if (engine && !view.busy) void loadAll();
    },
  };
}
