import { esc } from "./format";
import { settingsStatus } from "./settings-markup";

/** What a list on the Agent instructions page says after a change that applied at once. */
export function instructionsFeedback(view: {
  busy: string | null;
  error: string | null;
  notice: string | null;
}): string {
  if (view.error) return `<div role="alert">${settingsStatus("bad", view.error)}</div>`;
  const text = view.busy ?? view.notice;
  return text ? `<div class="ds-hint" role="status">${esc(text)}</div>` : "";
}

export function instructionsLoading(
  error: string | null,
  loading: string,
  action: "data-brief" | "data-skill" | "data-hook",
): string {
  return `<div class="settings-list">${
    error
      ? `<div role="alert">${settingsStatus("bad", error)}</div><button class="btn" type="button" ${action}="reload">Try again</button>`
      : `<div class="settings-empty" role="status">${esc(loading)}</div>`
  }</div>`;
}

/** A checkbox with a command or path under its label, which `settingsChoice` can't set in mono. */
export function instructionsPick(pick: {
  name: string;
  value: string;
  checked: boolean;
  disabled: boolean;
  label: string;
  hints: readonly string[];
  code: string;
}): string {
  const hints = pick.hints
    .filter(Boolean)
    .map((hint) => `<small class="ds-hint">${esc(hint)}</small>`)
    .join("");
  return `<div data-design-primitive><label class="ds-choice"><input type="checkbox" name="${pick.name}" value="${esc(pick.value)}"${pick.checked ? " checked" : ""}${pick.disabled ? " disabled" : ""}><span class="ds-choice-mark ds-choice-checkbox" aria-hidden="true"></span><span>${esc(pick.label)}${hints}<small class="ds-hint font-mono">${esc(pick.code)}</small></span></label></div>`;
}
