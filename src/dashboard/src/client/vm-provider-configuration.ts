import { esc } from "./format";
import { settingsChoice } from "./ui/design-markup";
import type { VmConfiguration, VmConfigurationField } from "./vm-provider-catalogue";

function fieldMarkup(provider: string, field: VmConfigurationField, config: VmConfiguration) {
  const id = `vm-config-${provider}-${field.id}`;
  const value = config.values[field.id];
  if (field.type === "boolean")
    return settingsChoice({
      kind: "checkbox",
      id,
      name: field.id,
      label: field.label,
      hint: field.help,
      defaultChecked: value === true,
    });
  const attributes = `id="${esc(id)}" name="${esc(field.id)}"${field.help ? ` aria-describedby="${esc(id)}-help"` : ""}${field.required ? " required" : ""}`;
  const text = typeof value === "string" ? value : "";
  const control =
    field.type === "text" && field.choices
      ? `<select ${attributes}><option value="">${field.required ? "Choose an option" : "None"}</option>${field.choices
          .map(
            (choice) =>
              `<option value="${esc(choice.value)}"${choice.value === value ? " selected" : ""}>${esc(choice.label)}</option>`,
          )
          .join("")}</select>`
      : field.type === "password"
        ? `<input type="password" ${attributes} autocomplete="new-password" spellcheck="false">`
        : `<input type="text" ${attributes} autocomplete="off" value="${esc(text)}">`;
  const help = field.help ? `<p class="ds-hint" id="${esc(id)}-help">${esc(field.help)}</p>` : "";
  return `<div class="settings-panel-field"><label for="${esc(id)}">${esc(field.label)}</label>${control}${help}</div>`;
}

export function vmConfigurationMarkup(
  provider: string,
  config: VmConfiguration,
  busy: boolean,
): string {
  const scope =
    config.scope === "installation"
      ? "These settings apply to all workspaces in this Paws installation."
      : "These settings apply to this workspace.";
  const restart = config.restartRequired ? " Restart Paws after saving to apply changes." : "";
  const keep = config.fields.some(({ type, required }) => type === "password" && !required)
    ? " Leave a password or token blank to keep the current credential."
    : "";
  return `<form class="settings-panel" data-vm-config="${esc(provider)}">${config.fields.map((field) => fieldMarkup(provider, field, config)).join("")}<p class="ds-hint">${scope}${restart}${keep}</p><div class="settings-panel-actions"><button class="btn" type="submit"${busy ? " disabled" : ""}>Save settings</button><button class="btn" type="button" data-variant="ghost" data-cancel>Cancel</button></div></form>`;
}

export function readVmConfiguration(form: HTMLFormElement, config: VmConfiguration) {
  const submitted = new Map<string, string | boolean>();
  for (const field of config.fields) {
    if (field.type === "text" && field.choices) {
      const select = [...form.querySelectorAll<HTMLSelectElement>("select")].find(
        ({ name }) => name === field.id,
      );
      if (select && (!select.value || field.choices.some(({ value }) => value === select.value)))
        submitted.set(field.id, select.value);
      continue;
    }
    const input = [...form.querySelectorAll<HTMLInputElement>("input")].find(
      ({ name }) => name === field.id,
    );
    if (!input) continue;
    if (field.type === "boolean") {
      submitted.set(field.id, input.checked);
      continue;
    }
    if (field.type === "password") {
      const secret = input.value.trim();
      input.value = "";
      if (secret) submitted.set(field.id, secret);
      continue;
    }
    submitted.set(field.id, input.value.trim());
  }
  return Object.fromEntries(submitted);
}
