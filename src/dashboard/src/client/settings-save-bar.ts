import { esc } from "./format";
import { renderMarkup } from "./theme";
import { saveBar } from "./ui/design-markup";

export type SaveBarState = {
  busy: string | null;
  error?: string | null;
  saved?: string | null;
};

const formId = (prefix: string) => `${prefix}-settings-form`;

export function saveBarMarkup(prefix: string, { busy, error, saved }: SaveBarState): string {
  const button = `form="${formId(prefix)}"${busy ? " disabled" : ""}`;
  const feedback = busy
    ? `<p role="status">${esc(busy)}</p>`
    : error
      ? `<p class="settings-save-error" role="alert">${esc(error)}</p>`
      : saved
        ? `<p role="status">${esc(saved)}</p>`
        : "";
  return saveBar(
    `<button class="btn primary" id="${prefix}-save" type="submit" ${button}>Save</button><button class="btn" data-variant="ghost" id="${prefix}-discard" type="reset" ${button}>Discard changes</button><div id="${prefix}-feedback" class="settings-save-feedback" data-save-bar="${formId(prefix)}">${feedback}</div>`,
  );
}

const chrome = () => document.querySelector<HTMLElement>("#page-chrome");
const barForm = (region: HTMLElement | null) =>
  region?.querySelector<HTMLElement>("[data-save-bar]")?.dataset.saveBar ?? null;

/**
 * Shows the save bar for the form with id `<prefix>-settings-form`. The buttons submit and reset that
 * form, and so do ⌘S and Escape. Pass `null` when the page has nothing to save.
 */
export function paintSaveBar(prefix: string, state: SaveBarState | null): void {
  const region = chrome();
  if (!region) return;
  if (state === null) {
    if (barForm(region) === formId(prefix)) renderMarkup(region, "");
    return;
  }
  document.removeEventListener("keydown", saveBarShortcut);
  document.addEventListener("keydown", saveBarShortcut);
  renderMarkup(region, saveBarMarkup(prefix, state));
}

/** Removes a save bar whose form left the page. */
export function dropStaleSaveBar(): void {
  const region = chrome();
  const id = barForm(region);
  if (region && id !== null && document.getElementById(id) === null) renderMarkup(region, "");
}

function saveBarShortcut(event: KeyboardEvent): void {
  const region = chrome();
  const id = barForm(region);
  const form = id === null ? null : (document.getElementById(id) as HTMLFormElement | null);
  if (
    !form ||
    event.defaultPrevented ||
    event.isComposing ||
    event.altKey ||
    event.shiftKey ||
    document.querySelector('dialog[open], [role="dialog"]')
  )
    return;
  const command = event.metaKey || event.ctrlKey;
  const busy = region?.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled === true;
  if (command && event.key.toLowerCase() === "s") {
    event.preventDefault();
    if (!busy && !event.repeat) form.requestSubmit();
  } else if (
    !command &&
    event.key === "Escape" &&
    !event.repeat &&
    !document.activeElement?.matches("[data-settings-search]")
  ) {
    event.preventDefault();
    if (!busy) form.reset();
  }
}
