import { journalCaught } from "../journal";
import { readCsrfToken } from "./csrf";
import { esc } from "./format";
import { settingsAreEditable } from "./settings-pages";
import { renderMarkup } from "./theme";

type PlanningView = {
  enabled: boolean | null;
  busy: boolean;
  note: { text: string; failed: boolean } | null;
};

const HINT =
  "Delegate an idea or a rough request to Paws, for example from Workbench, and it starts a planning session. Paws drafts a project, issues and mocks with other agents, and creates them after you approve.";

export function renderPlanningSettings(view: PlanningView, admin: boolean): string {
  const note = view.note
    ? `<p class="settings-message${view.note.failed ? " err" : ""}" role="${view.note.failed ? "alert" : "status"}">${esc(view.note.text)}</p>`
    : "";
  if (view.enabled === null) return `<section><div class="col">${note}</div></section>`;
  const off = !admin || view.busy ? " disabled" : "";
  const member = admin
    ? ""
    : '<p class="sub" id="planning-sessions-admin">Only a workspace admin can change this.</p>';
  return `<section><div class="opts"><div data-design-primitive><label class="ds-choice"><input id="planning-sessions" type="checkbox" role="switch" aria-describedby="planning-sessions-hint"${view.enabled ? " checked" : ""}${off}><span class="ds-choice-mark ds-choice-toggle" aria-hidden="true"></span><span class="min-w-0">Planning sessions (experimental)</span></label></div><p class="sub" id="planning-sessions-hint">${HINT}</p>${member}</div>${note}</section>`;
}

async function planningRequest(engine: string, body?: { enabled: boolean }) {
  const response = await fetch(new URL("/api/settings/planning", engine), {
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
  const data = await response.json().catch((error: unknown) => {
    journalCaught(error, "planning-settings.request.json", null);
    return {};
  });
  if (!response.ok)
    throw new Error(
      typeof data.error === "string" ? data.error : `Request failed (${response.status}).`,
    );
  return data as { enabled: boolean };
}

export function createPlanningSettings(): {
  mount(root: HTMLElement, engine: string | null): void;
} {
  let root: HTMLElement | null = null;
  let engine: string | null = null;
  let generation = 0;
  let view: PlanningView = { enabled: null, busy: false, note: null };
  const paint = () => {
    if (root) renderMarkup(root, renderPlanningSettings(view, settingsAreEditable()));
  };
  const run = async (body?: { enabled: boolean }) => {
    if (!engine) return;
    const started = generation;
    view = { ...view, busy: true, note: body ? { text: "Saving…", failed: false } : null };
    paint();
    try {
      const data = await planningRequest(engine, body);
      if (started !== generation) return;
      view.enabled = data.enabled;
      view.note = body ? { text: "Planning sessions setting saved.", failed: false } : null;
    } catch (error) {
      journalCaught(error, "planning-settings.createPlanningSettings.request", null);
      if (started !== generation) return;
      view.note = {
        text: error instanceof Error ? error.message : "Could not load planning sessions.",
        failed: true,
      };
    }
    view.busy = false;
    paint();
  };
  const change = (event: Event) => {
    const input = event.target as HTMLInputElement;
    if (input.id !== "planning-sessions" || view.busy || !settingsAreEditable()) return;
    void run({ enabled: input.checked });
  };
  return {
    mount(next, nextEngine) {
      if (root === next && engine === nextEngine) return;
      root?.removeEventListener("change", change);
      if (engine !== nextEngine) {
        generation += 1;
        view = { enabled: null, busy: false, note: null };
      }
      root = next;
      engine = nextEngine;
      root.addEventListener("change", change);
      if (!engine) {
        view.note = {
          text: "Connect to your Paws dashboard to manage planning sessions.",
          failed: true,
        };
        paint();
      } else if (view.enabled === null && !view.busy) void run();
      else paint();
    },
  };
}
