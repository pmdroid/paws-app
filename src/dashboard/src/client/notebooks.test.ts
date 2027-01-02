import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { NAVIGATION } from "./navigation";
import { render } from "./render";
import { matchRoute } from "./route";
import { WORKSPACE_PAGES, setSettingsAdmin } from "./settings-pages";
import {
  NOTEBOOK_CHANGED,
  NOTEBOOK_EMPTY,
  NOTEBOOK_FULL,
  NOTEBOOK_OWN_EMPTY,
  createNotebooks,
  notebookError,
  notebookOperations,
  rebaseNotebookDraft,
} from "./notebooks";
import { unmountReactRoots } from "./react-roots";

const ENGINE = "http://127.0.0.1:8787";
const LIST = [
  { kind: "user", id: "u1", name: "Your notebook", size: 120, limit: 4000 },
  { kind: "repository", id: "acme/web", name: "acme/web", size: 5, limit: 12000 },
  { kind: "project", id: "p1", name: "Launch", size: 40, limit: 4000 },
  { kind: "repository", id: "acme/app", name: "acme/app", size: 812, limit: 12000 },
];
const change = (id: string, action: string, extra: Record<string, unknown>) => ({
  ...{ id, entryId: "e1", action, before: null, after: null, item: null, actor: null },
  ...{ at: Date.UTC(2026, 10, 20, 12), undoable: false },
  ...extra,
});
const NOTEBOOK = {
  kind: "repository",
  id: "acme/app",
  revision: 3,
  size: 812,
  limit: 12000,
  entries: [
    { id: "e1", body: "Run bun run check before pushing.", updatedAt: 1 },
    { id: "e2", body: "The dashboard is static files.", updatedAt: 2 },
  ],
  changes: [
    change("c1", "add", { after: "Run bun run check.", item: "PAS-12" }),
    change("c2", "patch", {
      ...{ before: "Run bun run check.", after: "Run bun run check before pushing." },
      ...{ actor: "Ann", at: Date.UTC(2026, 10, 20, 13), undoable: true },
    }),
  ],
};

const OWN = {
  ...{ kind: "user", id: "u1", revision: 1, size: 13, limit: 4000 },
  entries: [{ id: "o1", body: "Ship on Friday", updatedAt: 1 }],
  changes: [],
};
const CHECK = "Run bun run check before pushing.";
const STATIC = "The dashboard is static files.";

let window: Window;
const realFetch = globalThis.fetch;
const saved = new Map<string, unknown>();
const GLOBALS = ["window", "document", "Element", "HTMLElement", "Event"] as const;
let requests: { url: string; method: string; body: unknown }[];
let reply: (url: string, body: unknown) => Response;
const answer = (url: string) => {
  const path = new URL(url).pathname;
  return Response.json(
    path === "/api/notebooks" ? { notebooks: LIST } : path.includes("/user/") ? OWN : NOTEBOOK,
  );
};
const settle = async () => {
  for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

beforeEach(() => {
  setSettingsAdmin(false);
  window = new Window({ url: `${ENGINE}/notebooks` });
  for (const name of GLOBALS) {
    saved.set(name, (globalThis as Record<string, unknown>)[name]);
    (globalThis as Record<string, unknown>)[name] =
      name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  }
  window.document.head.innerHTML = '<meta name="paws-csrf" content="token-1">';
  window.document.body.innerHTML = '<div id="page"></div><div id="page-chrome"></div>';
  requests = [];
  reply = answer;
  globalThis.fetch = (async (url: URL | string, init: RequestInit) => {
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ url: String(url), method: init.method ?? "GET", body });
    expect(init.body ? (init.headers as Record<string, string>)["x-paws-csrf"] : "token-1").toBe(
      "token-1",
    );
    return reply(String(url), body);
  }) as typeof fetch;
});

afterEach(async () => {
  await unmountReactRoots();
  globalThis.fetch = realFetch;
  for (const [name, value] of saved) (globalThis as Record<string, unknown>)[name] = value;
  saved.clear();
  await window.happyDOM.close();
});

const page = () => window.document.querySelector("#page") as unknown as HTMLElement;

const button = (name: string, within: Element = page()) =>
  [...within.querySelectorAll<HTMLButtonElement>("button")].find((candidate) =>
    candidate.textContent?.trim().startsWith(name),
  )!;
const click = async (target: HTMLElement) => {
  target.click();
  await settle();
};
const notes = (key: string) =>
  page().querySelector<HTMLTextAreaElement>(`[data-notebook-notes="${key}"]`)!;
const write = (key: string, value: string) => {
  notes(key).value = value;
  notes(key).dispatchEvent(new window.Event("input", { bubbles: true }) as never);
};
const save = async () => {
  page()
    .querySelector("form")!
    .dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }) as never);
  await settle();
};
const press = async (key: string, init: Record<string, unknown> = {}) => {
  window.document.dispatchEvent(
    new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }),
  );
  await settle();
};
const posts = () => requests.filter((request) => request.method === "POST");

async function mounted() {
  const notebooks = createNotebooks();
  notebooks.mount(page(), ENGINE);
  await settle();
  return notebooks;
}

async function open(tab: string, id: string) {
  await click(button(tab));
  await settle();
  expect(notes(id)).not.toBeNull();
}

async function opened() {
  const notebooks = await mounted();
  await open("Repositories", "repository:acme/app");
  return notebooks;
}

test("Notebooks is in the main navigation after Issues for every member", () => {
  const work = NAVIGATION.find((group) => group.label === "Work")!.views as readonly string[];
  expect(work.indexOf("notebooks")).toBe(work.indexOf("issues") + 1);
  expect(WORKSPACE_PAGES.map((entry) => entry.id)).not.toContain("notebook" as never);
  expect(matchRoute("/notebooks")).toEqual({ view: "notebooks" });
  const rendered = render({
    route: { view: "notebooks" },
    ...{ phase: "ready", overview: null, issues: null, error: null, engineUrl: null },
  } as never);
  expect(rendered.title).toBe("Paws status · Notebooks");
  expect(rendered.content).toContain('id="notebooks-page"');
  expect(rendered.content).not.toContain("notebooks-lede");
});

test("the page opens on your notebook, with counts on the tabs that hold notebooks", async () => {
  await mounted();
  const tabs = [...page().querySelectorAll("[data-notebook-tab]")];
  expect(tabs.map((tab) => tab.textContent)).toEqual(["Yours", "Projects 1", "Repositories 2"]);
  expect(tabs.map((tab) => tab.getAttribute("aria-pressed"))).toEqual(["true", "false", "false"]);
  expect(page().querySelector("h2")!.textContent).toContain("Your notebook");
  expect(page().querySelector("h2 small")!.textContent).toBe("1 note");
  expect(notes("user:u1").value).toBe("Ship on Friday");
  expect(page().textContent).toContain("13 of 4,000 characters");
  expect(page().textContent).toContain("No changes yet.");
  expect(requests.map((request) => new URL(request.url).pathname)).toEqual([
    "/api/notebooks",
    "/api/notebooks/user/u1",
  ]);
});

test("a tab lists its notebooks by name and loads the selected one", async () => {
  await mounted();
  await click(button("Repositories"));
  const rows = [...page().querySelectorAll("[data-notebook-select] option")].map(
    (row) => row.textContent,
  );
  expect(rows).toEqual(["acme/app", "acme/web"]);
  const select = page().querySelector<HTMLSelectElement>("[data-notebook-select]")!;
  select.value = "repository:acme/web";
  select.dispatchEvent(new window.Event("change", { bubbles: true }) as never);
  await settle();
  expect(requests.at(-1)!.url).toBe(ENGINE + "/api/notebooks/repository/acme%2Fweb");
});

test("an empty notebook and a tab without notebooks say so", async () => {
  reply = (url) =>
    Response.json(
      new URL(url).pathname === "/api/notebooks"
        ? { notebooks: LIST.slice(0, 1) }
        : { ...OWN, size: 0, entries: [] },
    );
  await mounted();
  expect(notes("user:u1").value).toBe("");
  expect(notes("user:u1").placeholder).toBe(NOTEBOOK_OWN_EMPTY);
  expect(button("Projects").textContent).toBe("Projects");
  await click(button("Projects"));
  expect(page().textContent).toContain("No project notebooks yet.");
});

test("opening a notebook shows its notes and its changes newest first", async () => {
  await opened();
  expect(requests.at(-1)!.url).toBe(`${ENGINE}/api/notebooks/repository/acme%2Fapp`);
  expect(notes("repository:acme/app").value).toBe(`${CHECK}\n\n${STATIC}`);
  expect(notes("repository:acme/app").placeholder).toBe(NOTEBOOK_EMPTY);
  const changes = [...page().querySelectorAll('[aria-label="Recent changes"] > li')].map(
    (item) => item.textContent,
  );
  expect(changes[0]).toStartWith("Ann changed a note");
  expect(changes[0]).toContain(`Now: ${CHECK}Before: Run bun run check.`);
  expect(changes[0]).toContain("Undo");
  expect(changes[1]).toStartWith("An agent added a note for PAS-12");
  expect(changes[1]).not.toContain("Undo");
});

test("a long history shows five changes until the rest is asked for", async () => {
  const changes = Array.from({ length: 7 }, (_, index) =>
    change(`c${index}`, "add", { after: `Note ${index}` }),
  );
  reply = (url) =>
    new URL(url).pathname.includes("/user/") ? Response.json({ ...OWN, changes }) : answer(url);
  await mounted();
  const shown = () => page().querySelectorAll('[aria-label="Recent changes"] > li').length;
  expect(shown()).toBe(5);
  await click(button("Show all 7 changes"));
  expect(shown()).toBe(7);
});

test("Save sends only what changed in the text", async () => {
  await opened();
  write("repository:acme/app", `${CHECK}\n\nThe dashboard ships as static files.\n\nNew fact.`);
  expect(page().textContent).toContain("Unsaved changes in acme/app");
  await save();
  expect(posts()).toEqual([
    {
      method: "POST",
      url: `${ENGINE}/api/notebooks/repository/acme%2Fapp/edits`,
      body: {
        operations: [
          {
            action: "patch",
            old_text: STATIC,
            content: "The dashboard ships as static files.",
          },
          { action: "add", content: "New fact." },
        ],
      },
    },
  ]);
  expect(page().textContent).toContain("Saved");
  expect(notes("repository:acme/app").value).toBe(`${CHECK}\n\n${STATIC}`);
});

test("the count follows the text, says how much is too much, and Undo waits for the edit", async () => {
  await opened();
  expect(button("Undo").disabled).toBe(false);
  write("repository:acme/app", "x".repeat(12_005));
  expect(page().textContent).toContain("12,005 of 12,000 characters. Remove 5 to save.");
  expect(button("Undo").disabled).toBe(true);
  write("repository:acme/app", "four");
  expect(page().textContent).toContain("4 of 12,000 characters");
});

test("Command S saves edits in several notebooks, and nothing without an edit", async () => {
  await mounted();
  await press("s", { metaKey: true });
  expect(posts()).toEqual([]);
  expect(page().textContent).toContain("No unsaved changes");
  write("user:u1", "Ship on Friday\n\nCall Jonas.");
  await open("Repositories", "repository:acme/app");
  write("repository:acme/app", CHECK);
  expect(page().textContent).toContain("Unsaved changes in your notebook and acme/app");
  await press("s", { ctrlKey: true });
  expect(posts().map((request) => request.body)).toEqual([
    { operations: [{ action: "add", content: "Call Jonas." }] },
    { operations: [{ action: "remove", old_text: STATIC }] },
  ]);
});

test("Escape and Discard changes bring the saved text back", async () => {
  await mounted();
  write("user:u1", "Something else");
  await press("Escape");
  expect(notes("user:u1").value).toBe("Ship on Friday");
  write("user:u1", "Something else");
  page()
    .querySelector("form")!
    .dispatchEvent(new window.Event("reset", { bubbles: true, cancelable: true }) as never);
  await settle();
  expect(notes("user:u1").value).toBe("Ship on Friday");
  expect(page().textContent).not.toContain("Unsaved");
  expect(posts()).toEqual([]);
});

test("the save bar goes away with the page and an unsaved edit survives it", async () => {
  const notebooks = await mounted();
  write("user:u1", "Half a thought");
  notebooks.mount(null, ENGINE);
  expect(window.document.querySelector("#page-chrome")!.textContent).toBe("");
  notebooks.mount(page(), ENGINE);
  await settle();
  expect(notes("user:u1").value).toBe("Half a thought");
  expect(page().textContent).toContain("Unsaved changes in your notebook");
});

test("Undo sends the change id", async () => {
  await opened();
  await click(button("Undo"));
  expect(requests.at(-1)).toMatchObject({
    method: "POST",
    url: `${ENGINE}/api/notebooks/repository/acme%2Fapp/undo`,
    body: { changeId: "c2" },
  });
});

test("a full notebook shows the refusal in the save bar and keeps the text", async () => {
  await opened();
  reply = () =>
    Response.json(
      {
        error:
          "the notebook would hold 12040 characters, over its 12000 limit; remove or shorten entries in the same call",
        fault: { code: "full", line: "the notebook would hold 12040 characters" },
        operation: null,
        notebook: NOTEBOOK,
      },
      { status: 409 },
    );
  const typed = `${CHECK}\n\n${STATIC}\n\nOne more thing.`;
  write("repository:acme/app", typed);
  await save();
  expect(page().querySelector('[role="alert"]')!.textContent).toBe(NOTEBOOK_FULL);
  expect(notes("repository:acme/app").value).toBe(typed);
  expect(window.document.querySelectorAll('[role="alert"]')).toHaveLength(1);
});

test("a notebook list that fails to load can be tried again", async () => {
  reply = () => Response.json({}, { status: 503 });
  await mounted();
  expect(page().querySelector('[role="alert"]')!.textContent).toBe("Request failed (503).");
  reply = answer;
  await click(button("Try again"));
  expect(notes("user:u1").value).toBe("Ship on Friday");
});

const entries = (...bodies: string[]) => bodies.map((body, index) => ({ id: `n${index}`, body }));

test("text becomes operations: moves are nothing, a note with a blank line stays one note", () => {
  const base = entries("First note here.", "Second\n\nwith two parts", "Third note there.");
  const edit = (text: string) => notebookOperations({ base, text });
  expect(edit("Third note there.\n\n\nSecond\n \nwith two parts\n\nFirst note here.\n")).toEqual(
    [],
  );
  expect(edit("Brand new.\n\nFirst note, here.\n\nThird note there.")).toEqual([
    { action: "remove", old_text: "Second\n\nwith two parts" },
    { action: "patch", old_text: "First note here.", content: "First note, here." },
    { action: "add", content: "Brand new." },
  ]);
  expect(notebookOperations({ base: entries("teh"), text: "the" })).toEqual([
    { action: "patch", old_text: "teh", content: "the" },
  ]);
});

test("an edit keeps the notes others added, changed or removed meanwhile", () => {
  const base = entries("Mine.", "Theirs.", "Gone.");
  const next = [
    { id: "n0", body: "Mine." },
    { id: "n1", body: "Theirs, updated." },
    { id: "n9", body: "Added by an agent." },
  ];
  const draft = rebaseNotebookDraft({ base, text: "Mine, edited.\n\nTheirs.\n\nGone." }, next);
  expect(draft.text).toBe("Mine, edited.\n\nTheirs, updated.\n\nAdded by an agent.");
  expect(notebookOperations(draft)).toEqual([
    { action: "patch", old_text: "Mine.", content: "Mine, edited." },
  ]);
});

test("refusals read as something to do", () => {
  expect(notebookError({ code: "too_long", line: "", size: 1200, limit: 1000 })).toBe(
    "One note is 1,200 characters. Keep each note to 1,000, or split it with a blank line.",
  );
  expect(notebookError({ code: "no_match", line: "" })).toBe(NOTEBOOK_CHANGED);
  expect(notebookError({ code: null, line: "the entry has changed since" })).toBe(
    "The entry has changed since.",
  );
});

test("a note's words and paths are shown, changed by note id and kept apart from the text", async () => {
  const scoped = {
    ...NOTEBOOK,
    entries: [
      { ...NOTEBOOK.entries[0], triggers: ["merge queue"], scopeGlobs: ["src/merge/**"] },
      NOTEBOOK.entries[1],
    ],
    changes: [
      change("c3", "patch", {
        ...{ before: CHECK, after: CHECK, beforeMeta: { triggers: [], scopeGlobs: [] } },
        afterMeta: { triggers: ["merge queue"], scopeGlobs: [] },
      }),
    ],
  };
  reply = (url) => (url.includes("acme%2Fapp") ? Response.json(scoped) : answer(url));
  await mounted();
  expect(page().querySelector(".wp-audience")).toBeNull();
  await click(button("Repositories"));
  const rows = () => [...page().querySelectorAll(".wp-audience li")].map((row) => row.textContent);
  expect(rows()[0]).toContain("Issues that mention merge queue or paths src/merge/**");
  expect(rows()[1]).toContain("Every issue");
  expect(page().querySelector(".wp-rail")!.textContent).toContain("Before: Every issue");
  await click(page().querySelector<HTMLElement>('[data-notebook-edit="e2"]')!);
  const field = page().querySelector<HTMLInputElement>('[data-notebook-field="triggers"]')!;
  field.value = "dashboard,  static files ,";
  field.dispatchEvent(new window.Event("input", { bubbles: true }) as never);
  await click(button("Save note"));
  expect(posts()).toEqual([
    {
      url: `${ENGINE}/api/notebooks/repository/acme%2Fapp/edits`,
      method: "POST",
      body: {
        operations: [
          {
            ...{ action: "set", id: "e2", tier: "core" },
            ...{ triggers: ["dashboard", "static files"], scope_globs: [] },
          },
        ],
      },
    },
  ]);
  expect(page().querySelector("[data-notebook-field]")).toBeNull();
});

test("a refused note setting keeps the fields and shows why", async () => {
  reply = (url, body) =>
    body
      ? Response.json(
          {
            error: 'operation 1: path "**" would match every file',
            fault: { code: null, line: 'path "**" would match every file' },
            notebook: NOTEBOOK,
          },
          { status: 409 },
        )
      : answer(url);
  await mounted();
  await click(button("Repositories"));
  await click(page().querySelector<HTMLElement>('[data-notebook-edit="e1"]')!);
  const field = page().querySelector<HTMLInputElement>('[data-notebook-field="scopeGlobs"]')!;
  field.value = "**";
  field.dispatchEvent(new window.Event("input", { bubbles: true }) as never);
  await click(button("Save note"));
  expect(page().querySelector(".wp-audience [role=alert]")!.textContent).toBe(
    'Path "**" would match every file.',
  );
  expect(page().querySelector<HTMLInputElement>('[data-notebook-field="scopeGlobs"]')!.value).toBe(
    "**",
  );
});

test("a search-only note stays out of the text, and can go back to briefs or be removed", async () => {
  const tiered = {
    ...{ ...NOTEBOOK, episodicSize: 21, episodicLimit: 480_000 },
    entries: [...NOTEBOOK.entries, { id: "e3", body: "CI was slow in October", tier: "episodic" }],
  };
  reply = (url) => (url.includes("acme%2Fapp") ? Response.json(tiered) : answer(url));
  await mounted();
  await click(button("Repositories"));
  expect(notes("repository:acme/app").value).toBe(`${CHECK}\n\n${STATIC}`);
  const section = () => page().querySelector(".wp-audience")!.textContent;
  expect(section()).toContain("Only in search: 21 of 480,000 characters");
  const openNote = () => click(page().querySelector<HTMLElement>('[data-notebook-edit="e3"]')!);
  await openNote();
  const tier = page().querySelector<HTMLSelectElement>('[data-notebook-field="tier"]')!;
  expect(tier.value).toBe("episodic");
  tier.value = "core";
  tier.dispatchEvent(new window.Event("change", { bubbles: true }) as never);
  await click(button("Save note"));
  await openNote();
  await click(button("Remove note"));
  expect(posts().map((request) => request.body)).toEqual([
    { operations: [{ action: "set", id: "e3", tier: "core", triggers: [], scope_globs: [] }] },
    { operations: [{ action: "remove", id: "e3" }] },
  ]);
  write("repository:acme/app", CHECK);
  await save();
  expect(posts().at(-1)?.body).toEqual({ operations: [{ action: "remove", old_text: STATIC }] });
});

test("an expired note is out of the text, and can get a later day", async () => {
  const expiring = {
    ...NOTEBOOK,
    entries: [
      ...NOTEBOOK.entries,
      {
        ...{ id: "e4", body: "The beta flag is on", tier: "core", expired: true },
        ...{ expiresAt: Date.parse("2026-01-31T23:59:59.999Z"), expiresNote: "beta ends" },
      },
    ],
  };
  reply = (url) => (url.includes("acme%2Fapp") ? Response.json(expiring) : answer(url));
  await mounted();
  await click(button("Repositories"));
  expect(notes("repository:acme/app").value).toBe(`${CHECK}\n\n${STATIC}`);
  const section = page().querySelector(".wp-audience")!;
  expect(section.textContent).toContain("1 note has expired. Agents no longer see it.");
  expect(section.textContent).toContain("Expired Jan 31, 2026. Valid until: beta ends");
  const openNote = () => click(page().querySelector<HTMLElement>('[data-notebook-edit="e4"]')!);
  await openNote();
  await click(button("Save note"));
  await openNote();
  const day = page().querySelector<HTMLInputElement>('[data-notebook-field="expiresAt"]')!;
  expect(day.value).toBe("2026-01-31");
  day.value = "2027-01-31";
  day.dispatchEvent(new window.Event("input", { bubbles: true }) as never);
  await click(button("Save note"));
  const same = { action: "set", id: "e4", tier: "core", triggers: [], scope_globs: [] };
  expect(posts().map((request) => request.body)).toEqual([
    { operations: [same] },
    { operations: [{ ...same, expires_at: "2027-01-31" }] },
  ]);
});

test("forgetting an issue's notes selects its own ones and leaves shared ones to the person", async () => {
  const origins = [
    { by: { actorId: "ann" }, label: "Ann" },
    { by: { itemId: "item-7" }, label: "ENG-7" },
  ];
  const mine = { id: "e1", lineage: "single", body: CHECK, others: [], earlier: null };
  const shared = {
    ...{ id: "e2", lineage: "mixed", body: STATIC, earlier: "Old text" },
    others: [{ item: "ENG-1", actor: "Bob" }],
  };
  const gone = { ...mine, id: "e9", lineage: "removed", body: "Gone" };
  reply = (url) =>
    url.includes("/forget?")
      ? Response.json({ revision: 4, entries: [mine, shared, gone] })
      : url.includes("acme%2Fapp")
        ? Response.json({ ...NOTEBOOK, origins })
        : answer(url);
  await mounted();
  await click(button("Repositories"));
  const pick = (selector: string, value: string) => {
    const field = page().querySelector<HTMLSelectElement>(selector)!;
    field.value = value;
    field.dispatchEvent(new window.Event("change", { bubbles: true }) as never);
  };
  pick("[data-notebook-origin]", "1");
  await click(button("Show notes"));
  const list = page().querySelector('[aria-label="Notes to forget"]')!;
  expect(list.textContent).toContain("Also written by Bob for ENG-1");
  expect(list.textContent).toContain("Already removed");
  const choices = [...page().querySelectorAll<HTMLSelectElement>("[data-notebook-choice]")];
  expect(choices.map((field) => field.value)).toEqual(["remove", "keep"]);
  pick('[data-notebook-choice="e2"]', "revert");
  await click(button("Change 2 notes"));
  expect(posts().at(-1)).toMatchObject({
    body: {
      by: { itemId: "item-7" },
      revision: 4,
      entries: [
        { id: "e1", action: "remove" },
        { id: "e2", action: "revert" },
      ],
    },
  });
  expect(page().querySelector('[aria-label="Notes to forget"]')).toBeNull();
});
