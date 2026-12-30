import { journalCaught } from "../journal";
import { readCsrfToken } from "./csrf";
import { esc } from "./format";
import { renderMarkup } from "./theme";
import { BookOpen, Check, ChevronDown, History, LockKeyhole, Undo2 } from "lucide-react";
import { actionStyle, heading, icon, workToolbar } from "./work-pages";

type Kind = "user" | "project" | "repository";
type Summary = { kind: Kind; id: string; name: string; size: number; limit: number };
type Meta = {
  tier?: "core" | "episodic";
  triggers?: string[];
  scopeGlobs?: string[];
  expiresAt?: number | null;
  expiresNote?: string | null;
};
type Entry = { id: string; body: string; expired?: boolean } & Meta;
type Origin = { by: { itemId: string } | { actorId: string }; label: string };
type ForgetEntry = {
  id: string;
  lineage: "single" | "mixed" | "removed";
  body: string;
  others: { item: string | null; actor: string | null }[];
  earlier: string | null;
};
type Forget = {
  key: string;
  origin: number;
  preview: { revision: number; entries: ForgetEntry[] } | null;
  choices: Record<string, string>;
};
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
  expired: Entry[];
  origins?: Origin[];
  episodicSize?: number;
  episodicLimit?: number;
  changes: Change[];
};
type Operation =
  | { action: "add"; content: string }
  | { action: "patch"; old_text: string; content: string }
  | { action: "remove"; old_text: string }
  | { action: "remove"; id: string }
  | {
      action: "set";
      id: string;
      tier?: string;
      triggers?: string[];
      scope_globs?: string[];
      expires_at?: string;
      expires_note?: string;
    };
type Draft = { base: Entry[]; text: string };

type NotebookView = {
  tab: Kind;
  list: Summary[] | null;
  notebooks: Record<string, Notebook>;
  selected: Partial<Record<Kind, string>>;
  allChanges: string[];
  drafts: Record<string, Draft>;
  editing: { key: string; id: string; fields: Record<string, string> } | null;
  forget: Forget | null;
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

const dayOf = (at: number | null | undefined) =>
  at ? new Date(at).toISOString().slice(0, 10) : "";

const dayLabel = (at: number) =>
  new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "UTC" }).format(at);

function validity({ expired, expiresAt, expiresNote }: Partial<Entry>): string {
  return [
    expiresAt ? `${expired ? "Expired" : "Expires"} ${dayLabel(expiresAt)}` : "",
    expiresNote ? `Valid until: ${expiresNote}` : "",
  ]
    .filter(Boolean)
    .join(". ");
}

const settled = (meta: Meta) => [audience(meta), validity(meta)].filter(Boolean).join(". ");

function audience({ tier, triggers = [], scopeGlobs = [] }: Meta): string {
  if (tier === "episodic") return "Only in search";
  const parts = [
    triggers.length ? `Issues that mention ${triggers.join(", ")}` : "",
    scopeGlobs.length ? `${triggers.length ? "paths" : "Paths"} ${scopeGlobs.join(", ")}` : "",
  ].filter(Boolean);
  return parts.join(" or ") || "Every issue";
}

function renderAudience(view: NotebookView, notebook: Notebook, key: string): string {
  const own = notebook.kind === "user";
  const entries = [...notebook.expired, ...notebook.entries, ...notebook.episodic].filter(
    (entry) => !own || validity(entry),
  );
  if (entries.length === 0) return "";
  const rows = entries.map((entry) => {
    const editing = view.editing?.key === key && view.editing.id === entry.id ? view.editing : null;
    const field = (name: string, label: string, hint: string, type = "text") =>
      `<label>${label}<input type="${type}" id="note-${name}-${esc(entry.id)}" data-notebook-field="${name}" value="${esc(editing?.fields[name] ?? "")}" placeholder="${esc(hint)}" ${view.busy ? "readonly" : ""}></label>`;
    const tiers = [
      ["core", "In briefs"],
      ["episodic", "Only in search"],
    ] as const;
    const tier = `<label>Agents find it<select id="note-tier-${esc(entry.id)}" data-notebook-field="tier">${tiers.map(([value, label]) => `<option value="${value}">${label}</option>`).join("")}</select></label>`;
    const controls = editing
      ? `<div class="wp-note-fields">${own ? "" : tier + field("triggers", "Words in the issue", "merge queue, rebase") + field("scopeGlobs", "Paths", "src/merge/**")}${field("expiresAt", "Last day it is valid", "", "date")}${field("expiresNote", "What ends it", "the v2 API is removed")}</div>${alert(view.errors.set)}<div class="line"><button ${actionStyle()} type="button" data-notebook-set ${view.busy ? "disabled" : ""}>Save note</button><button ${actionStyle("ghost")} type="button" data-notebook-unset ${view.busy ? "disabled" : ""}>Cancel</button><button ${actionStyle("ghost")} type="button" data-notebook-drop ${view.busy ? "disabled" : ""}>Remove note</button></div>`
      : "";
    const edit = editing
      ? ""
      : `<button class="line" type="button" data-notebook-edit="${esc(entry.id)}" data-notebook-key="${esc(key)}" aria-label="Change settings of: ${esc(entry.body.slice(0, 60))}" ${view.busy ? "disabled" : ""}>Change</button>`;
    const valid = validity(entry);
    const place = own ? valid : entry.expired ? valid : audience(entry);
    const until = !own && !entry.expired && valid ? `<p>${esc(valid)}</p>` : "";
    return `<li class="wp-revision"><div class="line"><b>${esc(place)}</b>${edit}</div>${until}<p class="wp-excerpt">${esc(entry.body)}</p>${controls}</li>`;
  });
  const searchOnly = notebook.episodic.length
    ? `<p>Only in search: ${characters(notebook.episodicSize ?? 0, notebook.episodicLimit ?? 0)}</p>`
    : "";
  const past = notebook.expired.length;
  const expired = past
    ? `<p>${past} ${past === 1 ? "note has" : "notes have"} expired. Agents no longer see ${past === 1 ? "it" : "them"}. Choose a later day, clear the day to keep ${past === 1 ? "it" : "them"}, or remove ${past === 1 ? "it" : "them"}.</p>`
    : "";
  const title = own ? "How long each note is valid" : "Where each note goes";
  const help = own
    ? ""
    : "<p>When a notebook is too long for a brief, a note with words or paths goes only to the issues that match. Separate values with commas. Notes that are only in search never go in a brief and don't count toward its limit.</p>";
  return `<details class="wp-audience" id="${esc(`audience-${key}`)}"><summary>${title}${past ? ` (${past} expired)` : ""}</summary>${help}${expired}${searchOnly}<ol role="list" aria-label="${title}">${rows.join("")}</ol></details>`;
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
      body("Now for: ", settled(change.afterMeta ?? {})) +
      body("Before: ", settled(change.beforeMeta ?? {}))
    : change.action === "patch"
      ? body("Now: ", change.after ?? "") + body("Before: ", change.before ?? "")
      : body("", change.after ?? change.before ?? "");
  const undo = change.undoable
    ? `<button class="line" type="button" data-notebook-undo="${esc(change.id)}" data-notebook-key="${esc(key)}" ${view.busy || view.drafts[key] ? "disabled" : ""}>${icon(Undo2)}Undo</button>`
    : "";
  return `<li class="wp-revision"><div class="line"><b>${esc(who)} ${VERBS[change.action]} a note${item}</b><time datetime="${new Date(change.at).toISOString()}">${esc(when(change.at))}</time>${undo}</div>${detail}${alert(view.errors[`undo:${change.id}`])}</li>`;
}

const contributors = (entry: ForgetEntry) =>
  [
    ...new Set(
      entry.others.map(({ item, actor }) =>
        [actor ?? "Someone", item].filter(Boolean).join(" for "),
      ),
    ),
  ].join(", ");

function renderForget(view: NotebookView, notebook: Notebook, key: string): string {
  const origins = notebook.origins ?? [];
  if (notebook.kind === "user" || origins.length === 0) return "";
  const forget = view.forget?.key === key ? view.forget : null;
  const disabled = view.busy || view.drafts[key] ? "disabled" : "";
  const options = origins.map(
    ({ by, label }, index) =>
      `<option value="${index}">${"itemId" in by ? "Issue" : "Person"}: ${esc(label)}</option>`,
  );
  const pick = `<div class="wp-note-fields"><label>Notes from<select id="${esc(`forget-${key}`)}" data-notebook-origin="${esc(key)}" ${disabled}>${options.join("")}</select></label></div><button ${actionStyle("outline")} type="button" data-notebook-preview="${esc(key)}" ${disabled}>Show notes</button>`;
  const entries = forget?.preview?.entries ?? [];
  const rows = entries.map((entry) => {
    const about =
      entry.lineage === "removed"
        ? "Already removed"
        : entry.lineage === "single"
          ? "Only from here"
          : `Also written by ${contributors(entry) || "someone earlier"}`;
    const choices = [
      ["keep", "Keep"],
      ...(entry.earlier === null ? [] : [["revert", "Put back the earlier text"]]),
      ["remove", "Remove"],
    ];
    const choice =
      entry.lineage === "removed"
        ? ""
        : `<label>What to do<select data-notebook-choice="${esc(entry.id)}" ${disabled}>${choices.map(([value, label]) => `<option value="${value}">${label}</option>`).join("")}</select></label>`;
    const earlier = entry.earlier === null ? "" : `<p>Earlier text: ${text(entry.earlier)}</p>`;
    return `<li class="wp-revision"><div class="line"><b>${esc(about)}</b></div><p class="wp-excerpt">${esc(entry.body)}</p>${earlier}<div class="wp-note-fields">${choice}</div></li>`;
  });
  const count = Object.values(forget?.choices ?? {}).filter((value) => value !== "keep").length;
  const result = !forget?.preview
    ? ""
    : rows.length === 0
      ? '<p role="status">No notes from here.</p>'
      : `<ol role="list" aria-label="Notes to forget">${rows.join("")}</ol><button ${actionStyle()} type="button" data-notebook-forget ${disabled || count === 0 ? "disabled" : ""}>Change ${count} ${count === 1 ? "note" : "notes"}</button>`;
  return `<details class="wp-audience" id="${esc(`forget-notes-${key}`)}"><summary>Forget notes from an issue or person</summary><p>Find every note that one issue or person wrote or changed, for example after work that went wrong. Each change you make here can be undone.</p>${pick}${alert(view.errors.forget)}${result}</details>`;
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
  return `<div class="wp-split">${notes}<div class="wp-rail"><h2 class="line">${icon(History)}Recent changes</h2>${history}${renderForget(view, notebook, key)}</div></div>`;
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
  forget: null,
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
    const { forget } = view;
    if (!forget) return;
    const origin = root.querySelector<HTMLSelectElement>("[data-notebook-origin]");
    if (origin?.dataset.notebookOrigin === forget.key) origin.value = String(forget.origin);
    for (const choice of root.querySelectorAll<HTMLSelectElement>("[data-notebook-choice]"))
      choice.value = forget.choices[choice.dataset.notebookChoice!] ?? "keep";
  };
  const receive = (answer: Omit<Notebook, "episodic" | "expired">) => {
    const of = (tier: string) =>
      answer.entries.filter((entry) => !entry.expired && (entry.tier ?? "core") === tier);
    const expired = answer.entries.filter((entry) => entry.expired);
    const notebook = { ...answer, entries: of("core"), episodic: of("episodic"), expired };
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
  const noteOf = (key: string, id: string) => {
    const book = view.notebooks[key];
    return [...(book?.entries ?? []), ...(book?.episodic ?? []), ...(book?.expired ?? [])].find(
      (candidate) => candidate.id === id,
    );
  };
  const saveSettings = async (removes = false) => {
    const { editing } = view;
    if (view.busy || !editing) return;
    view.busy = "Saving…";
    view.notice = null;
    paint();
    const { id, key, fields } = editing;
    const known = noteOf(key, id);
    const day = fields.expiresAt ?? "";
    const note = fields.expiresNote ?? "";
    const operation: Operation = removes
      ? { action: "remove", id }
      : {
          action: "set",
          id,
          ...(key.startsWith("user:")
            ? {}
            : {
                tier: fields.tier ?? "core",
                triggers: listed(fields.triggers ?? ""),
                scope_globs: listed(fields.scopeGlobs ?? ""),
              }),
          // Why: A day that already passed is refused, and an unchanged one must not block the other settings.
          ...(day === dayOf(known?.expiresAt) ? {} : { expires_at: day }),
          ...(note === (known?.expiresNote ?? "") ? {} : { expires_note: note }),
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
    const entry = noteOf(key, id);
    if (!entry) return;
    view.errors = without(view.errors, "set");
    view.editing = {
      key,
      id,
      fields: {
        tier: entry.tier ?? "core",
        triggers: (entry.triggers ?? []).join(", "),
        scopeGlobs: (entry.scopeGlobs ?? []).join(", "),
        expiresAt: dayOf(entry.expiresAt),
        expiresNote: entry.expiresNote ?? "",
      },
    };
    paint();
    root?.querySelector<HTMLElement>("[data-notebook-field]")?.focus();
  };
  const previewForget = async (key: string) => {
    const origin = view.forget?.key === key ? view.forget.origin : 0;
    const by = view.notebooks[key]?.origins?.[origin]?.by;
    if (view.busy || !by) return;
    view.forget = { key, origin, preview: null, choices: {} };
    view.busy = "Finding notes…";
    view.notice = null;
    paint();
    const query = new URLSearchParams(by);
    const preview = (await request("forget", `${pathOf(key)}/forget?${query}`)) as
      | Forget["preview"]
      | null;
    if (preview)
      view.forget = {
        ...{ key, origin, preview },
        choices: Object.fromEntries(
          preview.entries
            .filter((entry) => entry.lineage !== "removed")
            .map((entry) => [entry.id, entry.lineage === "single" ? "remove" : "keep"]),
        ),
      };
    view.busy = null;
    paint();
  };
  const applyForget = async () => {
    const { forget } = view;
    const by = forget && view.notebooks[forget.key]?.origins?.[forget.origin]?.by;
    if (view.busy || !forget?.preview || !by) return;
    const entries = Object.entries(forget.choices)
      .filter(([, action]) => action !== "keep")
      .map(([id, action]) => ({ id, action }));
    view.busy = "Saving…";
    view.notice = null;
    paint();
    const { revision } = forget.preview;
    const body = { by, revision, entries };
    const notebook = await request("forget", `${pathOf(forget.key)}/forget`, body);
    if (notebook) {
      receive(notebook as Notebook);
      view.forget = null;
      view.notice = `${entries.length} ${entries.length === 1 ? "note" : "notes"} changed`;
    }
    view.busy = null;
    paint();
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
    else if (data.notebookPreview) void previewForget(data.notebookPreview);
    else if (data.notebookForget !== undefined) void applyForget();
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
    if (field.dataset.notebookOrigin) {
      const key = field.dataset.notebookOrigin;
      view.forget = { key, origin: Number(field.value), preview: null, choices: {} };
      return paint();
    }
    if (field.dataset.notebookChoice && view.forget) {
      view.forget.choices[field.dataset.notebookChoice] = field.value;
      return paint();
    }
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
