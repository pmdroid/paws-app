import { esc } from "./format";
import { settingsRow } from "./ui/design-markup";

/** Keeps raw tags as they are written. A `ds-markup-slot` inside switches the styled tags back on. */
export function plainMarkup(html: string): string {
  return `<div data-design-primitive>${html}</div>`;
}

/** Buttons and links side by side. */
export function settingsButtons(html: string): string {
  return `<div class="settings-buttons">${html}</div>`;
}

/** The last row of a form: the buttons that send it, under its controls. */
export function settingsSubmitRow(html: string): string {
  return plainMarkup(
    `<div class="ds-setting"><div></div><div class="ds-controls"><div class="ds-markup-slot">${html}</div></div></div>`,
  );
}

/** A checkbox with its label beside it. `attributes` goes on the input. */
export function settingsCheckbox(attributes: string, label: string, checked: boolean): string {
  return plainMarkup(
    `<label class="ds-choice"><input type="checkbox" ${attributes}${checked ? " checked" : ""}><span class="ds-choice-mark ds-choice-checkbox" aria-hidden="true"></span><span>${esc(label)}</span></label>`,
  );
}

/** A label above its control, for a small form inside one settings row. `control` is HTML. */
export function settingsField(id: string, label: string, control: string): string {
  return `<div class="settings-stack">${plainMarkup(`<label for="${esc(id)}">${esc(label)}</label>`)}${control}</div>`;
}

/** A settings row whose control is one text input. */
export function settingsInput(field: {
  id: string;
  label: string;
  hint?: string;
  attributes: string;
  note?: string;
}): string {
  return settingsRow(
    { label: field.label, controlId: field.id, ...(field.hint ? { hint: field.hint } : {}) },
    `<input id="${esc(field.id)}"${field.hint ? ` aria-describedby="${esc(field.id)}-hint"` : ""} ${field.attributes}>${field.note ?? ""}`,
  );
}
