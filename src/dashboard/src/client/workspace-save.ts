import { esc } from "./format";
import { renderMarkup } from "./theme";
import { saveBar } from "./ui/design-markup";
import type { SaveBarState } from "./settings-save-bar";

function createBar(region: HTMLElement, prefix: string) {
  const form = prefix + "-settings-form";
  const parent = region.closest(".settings-body")!;
  const changes = new Map<string, string>();
  let state: SaveBarState = { busy: null };
  const fields = () => {
    const values = new Map<string, string>();
    for (const field of parent.querySelectorAll<
      HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement
    >("input, select, textarea")) {
      if (field.form?.id !== form || field.type === "hidden" || field.hasAttribute("readonly"))
        continue;
      const key = field.id || field.name;
      if (!key) continue;
      const value =
        field.type === "checkbox" || field.type === "radio"
          ? String((field as HTMLInputElement).checked)
          : field.type === "password"
            ? field.value
              ? "set"
              : ""
            : field.value;
      values.set(key, value);
    }
    return values;
  };
  let original = fields();
  let sent = original;
  let editedWhileSaving = false;
  let rendering = "";
  const paint = () => {
    const dirty = changes.size > 0;
    const disabled = state.busy || !dirty ? " disabled" : "";
    const label = dirty
      ? `<i class="ws-dirty"></i>${changes.size} unsaved ${changes.size === 1 ? "change" : "changes"}`
      : `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m3 12 6 6L21 6"/></svg>${esc(state.saved || "All changes saved")}`;
    const feedback = state.busy
      ? esc(state.busy)
      : state.error
        ? `<span role="alert" class="settings-save-error">${esc(state.error)}</span>`
        : label;
    const html = saveBar(
      `<div id="${prefix}-feedback" data-save-bar="${form}" class="settings-save-feedback" role="status">${feedback}</div>${dirty ? `<button class="btn" data-variant="ghost" id="${prefix}-discard" type="reset" form="${form}"${state.busy ? " disabled" : ""}>Discard</button>` : ""}<button class="btn primary" id="${prefix}-save" type="submit" form="${form}"${disabled}>Save changes</button>`,
    );
    if (html === rendering && region.firstElementChild) return;
    rendering = html;
    renderMarkup(region, html);
    region.closest(".ws-layout")?.toggleAttribute("data-unsaved", dirty);
  };
  const count = () => {
    const current = fields();
    for (const field of parent.querySelectorAll<HTMLElement>("[data-saved-value]"))
      if (current.has(field.id)) original.set(field.id, field.dataset.savedValue!);
    changes.clear();
    for (const [key, value] of current) if (original.get(key) !== value) changes.set(key, value);
    for (const key of original.keys()) if (!current.has(key)) changes.set(key, "");
    paint();
  };
  const edited = (event: Event) => {
    const target = event.target as HTMLInputElement;
    if (
      target.form?.id !== form &&
      !target.closest('[data-settings="add-preset"], [data-settings="remove-preset"]')
    )
      return;
    if (!state.busy) state = { busy: null };
    else editedWhileSaving = true;
    changes.set(target.id, "");
    queueMicrotask(count);
  };
  parent.addEventListener("input", edited, true);
  parent.addEventListener("change", edited, true);
  parent.addEventListener(
    "click",
    (event) => {
      if (
        (event.target as Element).closest(
          '[data-settings="add-preset"], [data-settings="remove-preset"]',
        )
      )
        edited(event);
    },
    true,
  );
  parent.addEventListener(
    "submit",
    (event) => {
      if ((event.target as Element).id === form) sent = fields();
    },
    true,
  );
  parent.addEventListener(
    "reset",
    (event) => {
      if ((event.target as Element).id === form)
        queueMicrotask(() => {
          original = fields();
          changes.clear();
          paint();
        });
    },
    true,
  );
  return (next: SaveBarState) => {
    if (next.busy && !state.busy) editedWhileSaving = false;
    if (next.saved && !next.error && !next.busy && state.busy) {
      original = editedWhileSaving ? sent : fields();
      state = { ...next };
      count();
      return;
    }
    state = { ...next };
    if (next.error && parent.querySelector("[data-saved-value]")) return count();
    if (!changes.size && !next.busy) original = fields();
    paint();
  };
}

const bars = new WeakMap<HTMLElement, ReturnType<typeof createBar>>();
export function workspaceSave(region: HTMLElement, prefix: string, state: SaveBarState) {
  if (!document.getElementById(prefix + "-settings-form")) return;
  let bar = bars.get(region);
  if (!bar) {
    bar = createBar(region, prefix);
    bars.set(region, bar);
  }
  bar(state);
}
