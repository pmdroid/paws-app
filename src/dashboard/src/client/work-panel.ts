import { esc } from "./format";
import { statusGlyph } from "./ui/design-markup";

export const NEW_WORK_PANEL = "new-work-panel";
export const SESSION_START_PANEL = "linear-session-panel";

type WorkPanel = {
  id: string;
  title: string;
  submit: string;
  rows: string;
  /** Extra buttons shown beside the submit button, such as a save-only action. */
  actions?: string;
};

export function renderWorkPanel({ id, title, submit, rows, actions = "" }: WorkPanel): string {
  return `<div class="work-panel" id="${id}" popover role="group" aria-labelledby="${id}-heading"><form>
    <header><h2 id="${id}-heading">${esc(title)}</h2><button type="button" class="work-panel-close" data-variant="ghost" popovertarget="${id}" popovertargetaction="hide" aria-label="Close"><kbd class="ds-key">esc</kbd></button></header>
    <div class="work-panel-rows">${rows}</div>
    <div class="work-panel-error" data-panel-error hidden><span aria-hidden="true">${statusGlyph({ state: "needs_human", glyphOnly: true })}</span><p role="alert"></p></div>
    <footer><p data-panel-status role="status" aria-live="polite"></p><div class="row wrap">${actions}<button type="submit" class="btn primary">${esc(submit)}</button></div></footer>
  </form></div>`;
}

export function workPanelButton(id: string, label: string, key?: string): string {
  return `<button type="button" class="btn work-panel-open" popovertarget="${id}" data-panel-open="${id}"${key ? ` aria-keyshortcuts="${key}"` : ""} hidden>${esc(label)}${key ? `<kbd class="ds-key" aria-hidden="true">${esc(key)}</kbd>` : ""}</button>`;
}
