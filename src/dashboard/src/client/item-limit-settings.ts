import { journalCaught } from "../journal";
import { readCsrfToken } from "./csrf";
import { esc } from "./format";
import { settingsAreEditable } from "./settings-pages";
import { renderMarkup } from "./theme";

type Limits = { turns: number; spendUsd: number };
type Field = keyof Limits;
export type ItemLimitSettings = { saved: Partial<Limits>; default: Limits };
type ItemLimitView = {
  data: ItemLimitSettings | null;
  draft: Partial<Record<Field, string>>;
  busy: string | null;
  error: string | null;
  saved: boolean;
};

const PATH = "/api/settings/item-limits";
const FIELDS: [Field, string, string, string][] = [
  ["turns", "Agent turns per issue", "item-limit-turns", "an issue has used this many turns"],
  ["spendUsd", "Agent spend per issue, USD", "item-limit-spend", "its spend reaches this"],
];

const shown = (field: Field, value: number) =>
  value === 0 ? "Off" : field === "spendUsd" ? `$${value}` : `${value} turns`;

const fieldText = (view: ItemLimitView, field: Field) =>
  view.draft[field] ??
  (view.data?.saved[field] === undefined ? "" : String(view.data.saved[field]));

function itemLimitBody(view: ItemLimitView): Partial<Limits> {
  return Object.fromEntries(
    FIELDS.flatMap(([field]) => {
      const text = fieldText(view, field).trim();
      return text === "" ? [] : [[field, Number(text)]];
    }),
  );
}

function renderItemLimitSettings(view: ItemLimitView, admin: boolean): string {
  const data = view.data;
  if (!data)
    return `<section><div class="col"><div class="settings-message" role="${view.error ? "alert" : "status"}">${esc(view.error ?? "Loading item limits…")}</div>${view.error ? '<div class="row"><button class="btn" type="button" data-item-limits="reload">Try again</button></div>' : ""}</div></section>`;
  const off = admin ? "" : " disabled";
  const fields = FIELDS.map(([field, label, id, help]) => {
    const value = fieldText(view, field);
    const fallback = data.default[field];
    return `<div class="settings-field"><label class="basis-full" for="${id}">${label}</label><input id="${id}" name="${field}" type="number" inputmode="numeric" min="0" step="1" value="${esc(value)}" placeholder="${fallback}" aria-describedby="${id}-default ${id}-help"${off}><span class="sub" id="${id}-default">Default: ${shown(field, fallback)}</span><small class="sub basis-full" id="${id}-help">When ${help}, Paws asks before starting another agent turn. 0 turns it off; leave it empty to use the default. A limit in <code>.agents/paws.yaml</code> wins for that repository.</small></div>`;
  }).join("");
  const feedback = view.error
    ? `<p class="settings-message err" role="alert">${esc(view.error)}</p>`
    : view.busy
      ? `<p class="settings-message" role="status">${esc(view.busy)}</p>`
      : view.saved
        ? '<p class="settings-message" role="status">Saved</p>'
        : "";
  const save = admin
    ? `<div class="row"><button class="btn" type="submit"${view.busy ? " disabled" : ""}>Save item limits</button></div>`
    : '<p class="sub">Only workspace admins can change item limits.</p>';
  return `<section><form id="item-limit-form" class="col" novalidate>
    <div class="grid min-w-0 max-w-3xl grid-cols-1 items-start gap-4 sm:grid-cols-2">${fields}</div>${feedback}${save}</form></section>`;
}

async function itemLimitRequest(engine: string, body?: unknown): Promise<ItemLimitSettings> {
  const response = await fetch(new URL(PATH, engine), {
    method: body ? "PUT" : "GET",
    cache: "no-store",
    headers: {
      Accept: "application/json",
      ...(body
        ? { "Content-Type": "application/json", "x-paws-csrf": readCsrfToken(document) }
        : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await response.json().catch((error) => {
    journalCaught(error, "item-limit-settings.itemLimitRequest.json", null);
    return {};
  });
  if (!response.ok)
    throw new Error(
      typeof data.error === "string" ? data.error : `Request failed (${response.status}).`,
    );
  return data as ItemLimitSettings;
}

export function createItemLimitSettings(): {
  mount(root: HTMLElement, engine: string | null): void;
} {
  let root: HTMLElement | null = null;
  let engine: string | null = null;
  let generation = 0;
  const fresh = (): ItemLimitView => ({
    data: null,
    draft: {},
    busy: null,
    error: null,
    saved: false,
  });
  let view = fresh();
  const paint = () => {
    if (root) renderMarkup(root, renderItemLimitSettings(view, settingsAreEditable()));
  };
  const run = async (busy: string, body?: Partial<Limits>) => {
    if (!engine) return;
    const started = generation;
    Object.assign(view, { busy, error: null, saved: false });
    paint();
    try {
      const data = await itemLimitRequest(engine, body);
      if (started !== generation) return;
      Object.assign(view, { data, draft: {}, saved: body !== undefined });
    } catch (error) {
      journalCaught(error, "item-limit-settings.createItemLimitSettings.request", null);
      if (started !== generation) return;
      view.error = error instanceof Error ? error.message : "Could not save item limits.";
    }
    view.busy = null;
    paint();
  };
  const change = (event: Event) => {
    const input = event.target as HTMLInputElement;
    if (!input.closest("#item-limit-form")) return;
    if (input.name === "turns" || input.name === "spendUsd") view.draft[input.name] = input.value;
    view.saved = false;
  };
  const click = (event: Event) => {
    const button = (event.target as Element).closest<HTMLButtonElement>("[data-item-limits]");
    if (button && !view.busy) void run("Loading item limits…");
  };
  const submit = (event: Event) => {
    if ((event.target as Element).id !== "item-limit-form") return;
    event.preventDefault();
    if (!view.data || view.busy || !settingsAreEditable()) return;
    void run("Saving item limits…", itemLimitBody(view));
  };
  return {
    mount(next, nextEngine) {
      if (root === next && engine === nextEngine) return;
      root?.removeEventListener("click", click);
      root?.removeEventListener("change", change);
      root?.removeEventListener("submit", submit);
      if (engine !== nextEngine) {
        generation += 1;
        view = fresh();
      }
      root = next;
      engine = nextEngine;
      root.addEventListener("click", click);
      root.addEventListener("change", change);
      root.addEventListener("submit", submit);
      if (!engine) {
        view.error = "Connect to your Paws dashboard to manage item limits.";
        paint();
      } else if (!view.data && !view.busy) void run("Loading item limits…");
      else paint();
    },
  };
}
