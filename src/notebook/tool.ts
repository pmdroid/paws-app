import type { Db, NotebookEntryRow, NotebookMeta, NotebookScope, NotebookScopeKind } from "../db";
import {
  NOTEBOOK_MARKS,
  NOTEBOOK_SCOPE_LIMITS,
  editNotebook,
  markNotebook,
  notebookExpiryText,
  notebookMarkCounts,
  notebookSearchWords,
  readNotebook,
  renderNotebook,
  searchNotebook,
  type Notebook,
  type NotebookMarkCounts,
  type NotebookOperation,
  type NotebookSettings,
} from "./notebook";

export const NOTEBOOK_TOOL_DESCRIPTION =
  "Leave a note for later agents in a shared notebook that is included in their briefs. Save verified, hard-to-rediscover facts with their significance and source. Use repository for codebase behavior and constraints, and project for shared Linear decisions and requirements. Skip work summaries, unmerged changes, cleanup lists, plans and secrets. Mark narrow or dated findings `episodic`. Check claims and follow AGENTS.md. Questions go to ask_team, follow-up to Linear, progress to post_update. Keep the notebook current: when your work shows an entry is out of date or incomplete, fix the passage with `edit` (`patch` rewrites the whole entry), and merge entries that say the same thing. You may change or remove entries other agents wrote. If the notebook is full and your note is worth keeping, make room in the same call by removing or merging entries that are out of date, duplicated, or obvious from the code or AGENTS.md; don't just trim words from entries that are still right. If nothing should go, skip the add.";

type NotebookToolKind = Exclude<NotebookScopeKind, "channel">;

const KIND_DESCRIPTIONS: Record<NotebookToolKind, string> = {
  repository:
    "`repository`: surprising behaviour and constraints of this codebase, useful across projects; 48,000 characters of core notes and 480,000 of episodic ones.",
  project:
    "`project`: decisions and requirements shared by this project's issues; 12,000 characters of core notes and 120,000 of episodic ones.",
  user: "`user`: your notebook for this person, which only they can read; 4,000-character total limit.",
};

export const NOTEBOOK_PARAMETER_DESCRIPTIONS = {
  notebook: `${KIND_DESCRIPTIONS.repository} ${KIND_DESCRIPTIONS.project}`,
  operations:
    "Omit to read the core notes, including entries the brief leaves out, or to search both tiers with query. Otherwise, 1–8 edits applied atomically: all succeed or none do. Include any compaction and addition together. If the size limit is exceeded, nothing is written and the current notebook is returned.",
  action:
    "`add`: create an entry; exact duplicates are ignored. `edit`: replace only the old_text passage inside one entry with content, leaving the rest of the entry as it is. `patch`: replace one entire entry, not just the matched text. `remove`: delete one entire entry.",
  content:
    "Required for add, edit and patch; at most 1,000 characters, ideally 200–400. One observation per entry: what holds, why it matters and where you saw it. Make it understandable without this session. For patch, include every useful fact that should remain. For edit, the text that replaces old_text, or omit it to change only the settings below; an empty string deletes the passage, and the whole entry stays within 1,000 characters.",
  expires_at:
    "Optional for add, edit and patch. A date such as 2027-01-31 (through the end of that day, UTC) or a timestamp with a time zone, for a note that is only true until then. After it the note is no longer in briefs, reads or search and frees its space; people can still see and extend it. Omit to keep what the entry has; an empty string clears it.",
  expires_note:
    "Optional for add, edit and patch. At most 120 characters: the condition that ends the note, such as 'the v2 API is removed'. It is shown with the note and never hides it, so remove the note when you see the condition is met. Omit to keep it; an empty string clears it.",
  tier: "Optional for add, edit and patch. `core`, the default: durable facts that briefs include. `episodic`: findings of one investigation or period, kept out of briefs, found with query, ranked lower as they age. Move an entry between the two with edit, old_text and tier. Omit to keep the entry's tier.",
  triggers:
    "Optional for add, edit and patch. For a note that matters only for some issues: up to 6 words or phrases, at most 60 characters each. When the notebook is larger than the brief, a note with triggers or scope_globs is in the brief only of issues whose title or description has one of the phrases as whole words, or that name a matching path. Omit to keep what the entry has; an empty list clears it.",
  scope_globs:
    "Optional for add, edit and patch. Up to 6 path globs relative to the repository, such as src/merge/**, that say which issues the note is for. Works like triggers, and either one is enough.",
  old_text:
    "Required for edit, patch and remove. A literal substring of the current entry that identifies exactly one entry in the selected notebook. For patch and remove it selects the whole entry to replace or delete. For edit it is the exact passage to replace and must occur only once in that entry.",
  query:
    "Without operations, search the selected notebook, including episodic notes and entries the brief leaves out, for words, a file path, an identifier or an error message. Returns the matching entries with their ids and marks, best match first. Words match from their start; when no entry has every word, entries with some of them are returned. Prefer this to reading page by page.",
  page: "Without operations, the page to read, from 1. A notebook or search result too large for one answer is split into pages, and its first line says how many.",
  marks:
    "1–8 verdicts on entries of the selected notebook, by the id shown in brackets when you read it. `useful`: it saved you time or prevented a mistake. `wrong`: it was out of date or misleading. An optional note of at most 200 characters says why. Marks don't change the notebook; a later mark from this issue on the same entry replaces the earlier one. Send them with or without operations.",
} as const;

export const NOTEBOOK_TITLES: Record<NotebookScopeKind, string> = {
  repository: "Repository notebook",
  project: "Project notebook",
  channel: "Channel notebook",
  user: "Your notebook",
};

const ACTIONS = ["add", "edit", "patch", "remove"] as const;

export type NotebookToolScope = { kind: NotebookToolKind; id: string | null; absent?: string };

export type NotebookToolActor = { workspaceId: string; actorId: string; itemId: string | null };

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

export type NotebookHostTool = {
  definitions: { name: string; description: string; inputSchema: Record<string, Json> }[];
  call(name: string, args: Record<string, unknown>): Promise<{ text: string; isError?: boolean }>;
};

const listed = (kinds: readonly string[]) =>
  kinds.length > 1 ? `${kinds.slice(0, -1).join(", ")} or ${kinds.at(-1)}` : (kinds[0] ?? "");

function definition(kinds: readonly NotebookToolKind[], description: string, marks: boolean) {
  const described = (key: keyof typeof NOTEBOOK_PARAMETER_DESCRIPTIONS, rest: object) => ({
    ...rest,
    description: NOTEBOOK_PARAMETER_DESCRIPTIONS[key],
  });
  return {
    name: "notebook",
    description,
    inputSchema: {
      type: "object",
      properties: {
        notebook: {
          type: "string",
          enum: [...kinds],
          description: kinds.map((kind) => KIND_DESCRIPTIONS[kind]).join(" "),
        },
        operations: described("operations", {
          type: "array",
          minItems: 1,
          maxItems: 8,
          items: {
            type: "object",
            properties: {
              action: described("action", { type: "string", enum: [...ACTIONS] }),
              content: described("content", { type: "string" }),
              old_text: described("old_text", { type: "string" }),
              tier: described("tier", { type: "string", enum: ["core", "episodic"] }),
              triggers: described("triggers", {
                type: "array",
                maxItems: NOTEBOOK_SCOPE_LIMITS.triggers,
                items: { type: "string", maxLength: NOTEBOOK_SCOPE_LIMITS.triggerChars },
              }),
              scope_globs: described("scope_globs", {
                type: "array",
                maxItems: NOTEBOOK_SCOPE_LIMITS.scopeGlobs,
                items: { type: "string", maxLength: NOTEBOOK_SCOPE_LIMITS.scopeGlobChars },
              }),
              expires_at: described("expires_at", { type: "string" }),
              expires_note: described("expires_note", { type: "string", maxLength: 120 }),
            },
            required: ["action"],
            additionalProperties: false,
          },
        }),
        query: described("query", { type: "string", maxLength: 500 }),
        page: described("page", { type: "integer", minimum: 1 }),
        ...(marks && {
          marks: described("marks", {
            type: "array",
            minItems: 1,
            maxItems: NOTEBOOK_MARKS,
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                verdict: { type: "string", enum: ["useful", "wrong"] },
                note: { type: "string", maxLength: 200 },
              },
              required: ["id", "verdict"],
              additionalProperties: false,
            },
          }),
        }),
      },
      required: ["notebook"],
      additionalProperties: false,
    },
  };
}

const episodicSize = (notebook: Notebook) =>
  notebook.episodicSize > 0
    ? ` Episodic notes: ${notebook.episodicSize.toLocaleString("en-US")} of ${notebook.episodicLimit.toLocaleString("en-US")} characters, found with query.`
    : "";

const coreOf = <T extends { tier: string }>(entries: readonly T[]) =>
  entries.filter((entry) => entry.tier === "core");

const size = (kind: NotebookToolKind, notebook: Notebook) =>
  `${NOTEBOOK_TITLES[kind]}: ${notebook.size.toLocaleString("en-US")} of ${notebook.limit.toLocaleString("en-US")} characters.${episodicSize(notebook)}`;

const ANSWER_BYTES = 15_000;

function paged<T extends { body: string }>(entries: readonly T[], page: unknown) {
  const pages: T[][] = [[]];
  let used = 0;
  for (const entry of entries) {
    const bytes = Buffer.byteLength(entry.body) + 3;
    if (used + bytes > ANSWER_BYTES && pages.at(-1)!.length) {
      pages.push([]);
      used = 0;
    }
    pages.at(-1)!.push(entry);
    used += bytes;
  }
  const index = Math.min(Math.max(Math.trunc(Number(page) || 1), 1), pages.length) - 1;
  return { entries: pages[index]!, index, count: pages.length };
}

const pageNote = (part: { index: number; count: number }) =>
  part.count > 1 ? ` Page ${part.index + 1} of ${part.count}; read the others with page.` : "";

const shown = (
  kind: NotebookToolKind,
  notebook: Notebook,
  entries: readonly { body: string }[] = coreOf(notebook.entries),
  page: unknown = 1,
) => {
  const part = paged(entries, page);
  return [
    size(kind, notebook) + pageNote(part),
    renderNotebook(part.entries) || "No entries yet.",
  ].join("\n");
};

function settingsNote(entry: NotebookMeta): string {
  const parts = [
    entry.tier === "episodic" ? "episodic" : "",
    entry.triggers.length ? `triggers: ${entry.triggers.join(", ")}` : "",
    entry.scopeGlobs.length ? `paths: ${entry.scopeGlobs.join(", ")}` : "",
    notebookExpiryText(entry),
  ].filter(Boolean);
  return parts.length ? ` (${parts.join("; ")})` : "";
}

const counted = (entries: readonly NotebookEntryRow[], counts: NotebookMarkCounts) =>
  entries.map((entry) => {
    const { id, body } = entry;
    const { useful = 0, wrong = 0 } = counts.get(id) ?? {};
    const marked = useful || wrong ? ` (useful ${useful}, wrong ${wrong})` : "";
    return { id, body: `[${id}]${marked}${settingsNote(entry)} ${body}` };
  });

const text = (value: unknown) => (typeof value === "string" ? value : "");

function settings(args: Record<string, unknown>, index: number): NotebookSettings {
  const list = (key: "triggers" | "scope_globs") => {
    const value = args[key];
    if (value === undefined || value === null) return {};
    if (!Array.isArray(value) || !value.every((part) => typeof part === "string"))
      throw new Error(`operation ${index + 1}: ${key} must be a list of strings`);
    return { [key]: value as string[] };
  };
  const line = (key: "expires_at" | "expires_note") => {
    const value = args[key];
    if (value === undefined || value === null) return {};
    if (typeof value !== "string")
      throw new Error(`operation ${index + 1}: ${key} must be a string`);
    return { [key]: value };
  };
  const tier = args["tier"];
  if (tier !== undefined && tier !== null && tier !== "core" && tier !== "episodic")
    throw new Error(`operation ${index + 1}: tier must be core or episodic`);
  return {
    ...(tier && { tier }),
    ...list("triggers"),
    ...list("scope_globs"),
    ...line("expires_at"),
    ...line("expires_note"),
  };
}

function operation(raw: unknown, index: number): NotebookOperation {
  const args = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const action = args["action"];
  if (action === "add") return { action, content: text(args["content"]), ...settings(args, index) };
  if (action === "patch")
    return {
      action,
      old_text: text(args["old_text"]),
      content: text(args["content"]),
      ...settings(args, index),
    };
  if (action === "edit") {
    const content = args["content"];
    return {
      action,
      old_text: text(args["old_text"]),
      ...(typeof content === "string" && { content }),
      ...settings(args, index),
    };
  }
  if (action === "remove") return { action, old_text: text(args["old_text"]) };
  throw new Error(`operation ${index + 1}: action must be add, edit, patch or remove`);
}

export function notebookHostTool(input: {
  db: Db;
  scopes: readonly NotebookToolScope[];
  actor: () => Promise<NotebookToolActor>;
  now: () => number;
  description?: string;
  used?: (scope: NotebookScope, read: { entryIds: string[]; chars: number }) => Promise<void>;
  marks?: boolean;
}): NotebookHostTool {
  const { db, scopes, now } = input;
  const kinds = scopes.map((scope) => scope.kind);
  const run = async (args: Record<string, unknown>) => {
    const selected = scopes.find((scope) => scope.kind === args["notebook"]);
    if (!selected) throw new Error(`notebook must be ${listed(kinds)}.`);
    const { kind } = selected;
    if (selected.id === null) return selected.absent ?? `There is no ${kind} notebook.`;
    const actor = await input.actor();
    const scope: NotebookScope = { workspaceId: actor.workspaceId, kind, id: selected.id };
    const marked =
      args["marks"] === undefined || !input.marks ? [] : await storeMarks(scope, actor, args);
    if (args["operations"] === undefined && args["query"] === undefined && marked.length > 0)
      return marked.join("\n");
    const reply = await edit(kind, scope, actor, args);
    return [...marked, reply].join("\n");
  };
  const storeMarks = async (
    scope: NotebookScope,
    actor: NotebookToolActor,
    args: Record<string, unknown>,
  ) => {
    const raw = args["marks"];
    if (!Array.isArray(raw) || raw.length < 1 || raw.length > NOTEBOOK_MARKS)
      return [`Not marked: a call carries 1 to ${NOTEBOOK_MARKS} marks.`];
    if (actor.itemId === null) return ["Not marked: marks need an issue."];
    const marks = raw.map((value) => {
      const mark = (typeof value === "object" && value !== null ? value : {}) as Record<
        string,
        unknown
      >;
      const note = mark["note"];
      return {
        id: text(mark["id"]),
        verdict: text(mark["verdict"]),
        ...(typeof note === "string" && { note }),
      };
    });
    const result = await markNotebook(db, scope, marks, { itemId: actor.itemId, now: now() });
    return [
      ...(result.marked
        ? [`Marked ${result.marked} ${result.marked === 1 ? "entry" : "entries"}.`]
        : []),
      ...result.refused.map((reason) => `Not marked: ${reason}.`),
    ];
  };
  const search = async (
    kind: NotebookToolKind,
    scope: NotebookScope,
    args: Record<string, unknown>,
  ) => {
    const query = text(args["query"]);
    if (notebookSearchWords(query).length === 0)
      return "Not searched: query needs at least one word. Omit it to read the whole notebook.";
    const found = await searchNotebook(db, scope, query, now());
    const total = found.entries.length;
    const part = paged(counted(found.entries, input.marks ? found.marks : new Map()), args["page"]);
    const reply = [
      [
        `${NOTEBOOK_TITLES[kind]}: ${total} matching ${total === 1 ? "entry" : "entries"}, best first.`,
        total > 0 && !found.everyWord ? " No entry has every word; these have some of them." : "",
        pageNote(part),
      ].join(""),
      renderNotebook(part.entries),
    ]
      .filter(Boolean)
      .join("\n");
    await input.used?.(scope, {
      entryIds: part.entries.map((entry) => entry.id),
      chars: reply.length,
    });
    return reply;
  };
  const edit = async (
    kind: NotebookToolKind,
    scope: NotebookScope,
    actor: NotebookToolActor,
    args: Record<string, unknown>,
  ) => {
    if (args["operations"] === undefined && args["query"] !== undefined)
      return search(kind, scope, args);
    if (args["operations"] === undefined) {
      const notebook = await readNotebook(db, scope, now());
      const entries = input.marks
        ? counted(coreOf(notebook.entries), await notebookMarkCounts(db, scope))
        : coreOf(notebook.entries);
      const reply = shown(kind, notebook, entries, args["page"]);
      await input.used?.(scope, {
        entryIds: paged(entries, args["page"]).entries.map((entry) => entry.id),
        chars: reply.length,
      });
      return reply;
    }
    const raw = Array.isArray(args["operations"]) ? args["operations"] : [];
    let operations: NotebookOperation[];
    try {
      operations = raw.map(operation);
    } catch (error) {
      return `${(error as Error).message}\n\n${shown(kind, await readNotebook(db, scope, now()))}`;
    }
    const at = now();
    const result = await editNotebook(
      db,
      scope,
      operations,
      { itemId: actor.itemId, actorId: actor.actorId, now: at },
      { capacityDetails: kind === "repository" || kind === "project" },
    );
    if (!result.ok) {
      const { changeCounts } = result;
      const entries = changeCounts
        ? result.entries
            .filter((entry) => entry.tier === result.full)
            .toSorted((a, b) => a.updatedAt - b.updatedAt)
            .map(({ body, id, updatedAt }) => {
              const days = Math.max(0, Math.floor((at - updatedAt) / 86_400_000));
              return { body: `[age: ${days}d, changes: ${changeCounts.get(id) ?? 0}] ${body}` };
            })
        : coreOf(result.entries);
      return `Not saved: ${result.reason}.\n\n${shown(kind, result, entries)}`;
    }
    const duplicates = result.applied.flatMap((applied, index) =>
      applied.duplicate ? [`Already in the notebook: ${text(raw[index]?.content)}`] : [],
    );
    return [`Saved. ${size(kind, result)}`, ...duplicates].join("\n");
  };
  return {
    definitions: [
      definition(kinds, input.description ?? NOTEBOOK_TOOL_DESCRIPTION, input.marks === true),
    ],
    async call(name, args) {
      if (name !== "notebook") return { text: `Unknown tool ${name}.`, isError: true };
      try {
        return { text: await run(args) };
      } catch (error) {
        return { text: error instanceof Error ? error.message : String(error), isError: true };
      }
    },
  };
}
