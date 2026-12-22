import { journalCaught } from "../journal";
import { loadDetail, loadFailed } from "./agent-settings";
import {
  focusFirstProblem,
  limitRequest,
  limitRow,
  limitText,
  showLimitProblems,
} from "./limit-fields";
import { paintSettingsActions, settingsTag } from "./settings-markup";
import { settingsAreEditable } from "./settings-pages";
import { paintSaveBar, type SaveBarState } from "./settings-save-bar";
import { renderMarkup } from "./theme";
import { settingsSection } from "./ui/design-markup";

type Limits = { turns: number; spendUsd: number };
type Field = keyof Limits;
export type ItemLimitSettings = { saved: Partial<Limits> };
type ItemLimitView = {
  data: ItemLimitSettings | null;
  draft: Record<Field, string>;
  loadError: string | null;
} & SaveBarState;

const PATH = "/api/settings/item-limits";
const FIELDS: { field: Field; label: string; hint: string; id: string; unit: string }[] = [
  {
    field: "turns",
    label: "Agent turns per issue",
    hint: "When an issue has used this many turns, Paws asks before starting another agent turn.",
    id: "item-limit-turns",
    unit: "turns",
  },
  {
    field: "spendUsd",
    label: "Agent spend per issue",
    hint: "When an issue's spend reaches this, Paws asks before starting another agent turn.",
    id: "item-limit-spend",
    unit: "USD",
  },
];

const draftOf = ({ saved }: ItemLimitSettings): Record<Field, string> => ({
  turns: String(saved.turns ?? ""),
  spendUsd: String(saved.spendUsd ?? ""),
});

function itemLimitBody(draft: Record<Field, string>): Partial<Limits> {
  return Object.fromEntries(
    FIELDS.flatMap(({ field }) => (draft[field] === "" ? [] : [[field, Number(draft[field])]])),
  );
}

/** The largest allowed values are the server's to check; its message shows in the save bar. */
function itemLimitProblems(draft: Record<Field, string>): Record<string, string | undefined> {
  return Object.fromEntries(
    FIELDS.map(({ field, id }) => [
      id,
      /^\d*$/.test(draft[field])
        ? undefined
        : "Enter a whole number, or leave it empty for no limit.",
    ]),
  );
}

function renderItemLimitSettings(view: ItemLimitView, admin: boolean): string {
  if (!view.data)
    return view.loadError === null
      ? '<p class="settings-empty" role="status">Loading item limits…</p>'
      : loadFailed("item limits", "data-item-limits-reload", view.loadError);
  const rows = FIELDS.map(({ field, label, hint, id, unit }) =>
    limitRow(label, hint, {
      id,
      name: field,
      value: view.draft[field],
      unit,
      min: 0,
      step: 1,
      disabled: !admin,
      hint: "Default no limit (empty or 0)",
    }),
  ).join("");
  return `<form id="item-limits-settings-form" class="settings-limits" novalidate>${settingsSection("Limits per issue")}${rows}<p class="ds-hint">While a limit is on, a value in a repository's <span class="mono">.agents/paws.yaml</span> wins for that repository.${admin ? "" : " Only workspace admins can change item limits."}</p></form>`;
}

export function createItemLimitSettings(): {
  mount(root: HTMLElement | null, engine: string | null): void;
} {
  let root: HTMLElement | null = null;
  let engine: string | null = null;
  let generation = 0;
  const fresh = (): ItemLimitView => ({
    data: null,
    draft: { turns: "", spendUsd: "" },
    loadError: null,
    busy: null,
    error: null,
    saved: null,
  });
  let view = fresh();
  const paintBar = () =>
    paintSaveBar("item-limits", view.data && settingsAreEditable() ? view : null);
  const paint = () => {
    if (!root) return;
    const admin = settingsAreEditable();
    paintSettingsActions(admin ? "" : settingsTag("View only"));
    // The draft holds every edit, so the markup never has to be patched from the old inputs.
    renderMarkup(root, renderItemLimitSettings(view, admin), { preserveEdits: false });
    showLimitProblems(root, itemLimitProblems(view.draft));
    paintBar();
  };
  const run = async (body?: Partial<Limits>) => {
    if (!engine) return;
    const started = generation;
    const sent = { ...view.draft };
    Object.assign(view, {
      busy: body ? "Saving item limits…" : "Loading item limits…",
      loadError: null,
      error: null,
      saved: null,
    });
    if (body) paintBar();
    else paint();
    try {
      const data = await limitRequest<ItemLimitSettings>(engine, PATH, body);
      if (started !== generation) return;
      const typedSince = FIELDS.filter(({ field }) => view.draft[field] !== sent[field]).map(
        ({ field }) => [field, view.draft[field]],
      );
      Object.assign(view, {
        data,
        draft: { ...draftOf(data), ...Object.fromEntries(typedSince) },
        saved: body ? "Item limits saved." : null,
      });
    } catch (error) {
      journalCaught(error, "item-limit-settings.createItemLimitSettings.request", null);
      if (started !== generation) return;
      if (!body) view.loadError = loadDetail(error);
      else view.error = error instanceof Error ? error.message : "Could not save item limits.";
    }
    view.busy = null;
    paint();
  };
  const input = () => {
    if (!root || !view.data) return;
    for (const { field, id } of FIELDS) view.draft[field] = limitText(root, id);
    if (!view.busy) Object.assign(view, { error: null, saved: null });
    showLimitProblems(root, itemLimitProblems(view.draft));
    paintBar();
  };
  const click = (event: Event) => {
    if ((event.target as Element).closest("[data-item-limits-reload]") && !view.busy) void run();
  };
  const submit = (event: Event) => {
    event.preventDefault();
    if (!root || !view.data || view.busy || !settingsAreEditable()) return;
    const problems = itemLimitProblems(view.draft);
    if (Object.values(problems).some(Boolean)) {
      Object.assign(view, { error: "Not saved. Fix the marked field.", saved: null });
      paintBar();
      return focusFirstProblem(root, problems);
    }
    void run(itemLimitBody(view.draft));
  };
  const reset = (event: Event) => {
    event.preventDefault();
    if (!view.data || view.busy) return;
    Object.assign(view, { draft: draftOf(view.data), error: null, saved: null });
    paint();
  };
  const listeners = { click, input, submit, reset };
  return {
    mount(next, nextEngine) {
      if (root === next && engine === nextEngine) return;
      for (const [type, listener] of Object.entries(listeners))
        root?.removeEventListener(type, listener);
      if (engine !== nextEngine) {
        generation += 1;
        view = fresh();
      }
      root = next;
      engine = nextEngine;
      if (!root) return paintSaveBar("item-limits", null);
      for (const [type, listener] of Object.entries(listeners))
        root.addEventListener(type, listener);
      if (!engine) {
        renderMarkup(
          root,
          '<p class="settings-empty" role="alert">Connect to your Paws dashboard to manage item limits.</p>',
        );
        return;
      }
      if (!view.busy) view.saved = null;
      if (!view.data && !view.busy && view.loadError === null) void run();
      else paint();
    },
  };
}
