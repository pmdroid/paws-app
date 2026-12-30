import { esc } from "./format";
import { settingsRow } from "./ui/design-markup";

export function plainMarkup(html: string): string {
  return `<div data-design-primitive>${html}</div>`;
}

export function settingsButtons(html: string): string {
  return `<div class="settings-buttons">${html}</div>`;
}

export function settingsSubmitRow(html: string): string {
  return plainMarkup(
    `<div class="ds-setting"><div></div><div class="ds-controls"><div class="ds-markup-slot">${html}</div></div></div>`,
  );
}

export function settingsCheckbox(attributes: string, label: string, checked: boolean): string {
  return plainMarkup(
    `<label class="ds-choice"><input type="checkbox" ${attributes}${checked ? " checked" : ""}><span class="ds-choice-mark ds-choice-checkbox" aria-hidden="true"></span><span>${esc(label)}</span></label>`,
  );
}

export function settingsField(id: string, label: string, control: string): string {
  return `<div class="settings-stack">${plainMarkup(`<label for="${esc(id)}">${esc(label)}</label>`)}${control}</div>`;
}

export function settingsInput(field: {
  id: string;
  label: string;
  hint?: string;
  help?: string;
  attributes: string;
  note?: string;
}): string {
  return settingsRow(
    {
      label: field.label,
      controlId: field.id,
      ...(field.hint ? { hint: field.hint } : {}),
      ...(field.help ? { help: field.help } : {}),
    },
    `<input id="${esc(field.id)}"${field.hint || field.help ? ` aria-describedby="${esc(field.id)}-hint"` : ""} ${field.attributes}>${field.note ?? ""}`,
  );
}
