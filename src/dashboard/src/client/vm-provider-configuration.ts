import { esc } from "./format";
import type { VmConfiguration, VmConfigurationField } from "./vm-provider-catalogue";

function fieldMarkup(
  provider: string,
  field: VmConfigurationField,
  config: VmConfiguration,
  disabled: string,
) {
  const id = `vm-config-${esc(provider)}-${esc(field.id)}`;
  const name = esc(field.id);
  const value = config.values[field.id];
  const label = esc(field.label);
  const help = field.help ? `<p class="sub" id="${id}-help">${esc(field.help)}</p>` : "";
  const described = help ? ` aria-describedby="${id}-help"` : "";
  if (field.type === "boolean")
    return `<div class="settings-field"><label class="settings-inherit" for="${id}"><input type="checkbox" id="${id}" name="${name}"${value === true ? " checked" : ""}${described}${disabled}><span>${label}</span></label>${help}</div>`;
  const secret = field.type === "password";
  const required = field.required ? " required" : "";
  if (field.type === "text" && field.choices) {
    const choices = field.choices
      .map(
        (choice) =>
          `<option value="${esc(choice.value)}"${choice.value === value ? " selected" : ""}>${esc(choice.label)}</option>`,
      )
      .join("");
    return `<div class="settings-field"><label for="${id}">${label}</label><select id="${id}" name="${name}"${described}${required}${disabled}><option value="">${field.required ? "Choose an option" : "None"}</option>${choices}</select>${help}</div>`;
  }
  return `<div class="settings-field"><label for="${id}">${label}</label><input type="${secret ? "password" : "text"}" id="${id}" name="${name}"${secret ? ' autocomplete="new-password" spellcheck="false"' : ` autocomplete="off" value="${esc(typeof value === "string" ? value : "")}"`}${described}${required}${disabled}>${help}</div>`;
}

export function vmConfigurationMarkup(
  provider: string,
  config: VmConfiguration,
  editing: boolean,
  busy: boolean,
): string {
  if (!config.canEdit)
    return config.scope === "installation"
      ? '<p class="sub">Installation settings are read-only here.</p>'
      : "";
  const disabled = busy ? " disabled" : "";
  if (!editing)
    return `<div class="row"><button class="btn" type="button" data-vm-config-edit="${esc(provider)}"${disabled}>Configure</button></div>`;
  const scope =
    config.scope === "installation"
      ? "These settings apply to all workspaces in this Paws installation."
      : "These settings apply to this workspace.";
  const restart = config.restartRequired ? " Restart Paws after saving to apply changes." : "";
  const hint = config.fields.some(({ type, required }) => type === "password" && !required)
    ? '<p class="sub">Leave a password or token blank to keep the current credential.</p>'
    : "";
  return `<form class="col" data-vm-config="${esc(provider)}"><p class="sub">${scope}${restart}</p>${config.fields.map((field) => fieldMarkup(provider, field, config, disabled)).join("")}${hint}<div class="row"><button class="btn primary" type="submit"${disabled}>Save settings</button><button class="btn" type="button" data-vm-config-cancel${disabled}>Cancel</button></div></form>`;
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
