import type { OptionText } from "../agents";
import { esc } from "./format";
import { pluginLinks } from "./plugin-requests";
import { settingsState, settingsStatus } from "./settings-markup";
import { optionRow, settingsRow } from "./ui/design-markup";

export type ProviderKey = {
  name: string;
  label: string;
  /* Why: The provider's plugin writes it. Null when that plugin is gone. */
  key: OptionText | null;
  saved: boolean;
  state: keyof typeof STATES;
  agents: string[];
};

const STATES = {
  ready: ["ok", "Ready"],
  missing: ["off", "No key"],
  refused: ["bad", "Refused"],
  "used-up": ["bad", "No credit left"],
  off: ["off", "Off"],
  "not-installed": ["attention", "Not installed"],
} as const;

const both = new Intl.ListFormat("en", { type: "conjunction" });

function hint({ state, saved, agents }: ProviderKey): string {
  const kept = saved ? " The saved key is kept, but isn't used." : "";
  if (state === "not-installed")
    return "The saved key is kept, but isn't used. Install the provider's plugin to use it again.";
  if (state === "off") return `Off in this workspace. An admin turns it on under Plugins.${kept}`;
  if (!agents.length) return `No installed agent works with this provider.${kept}`;
  if (state === "missing") return "Paws checks the key before saving it.";
  if (state === "refused")
    return `The provider refused this key. Replace it to resume the waiting work.`;
  if (state === "used-up")
    return `Add credit with the provider, or replace the key. The waiting work then goes on by itself.`;
  return "Paws never shows a saved key.";
}

export function providerKeyState({ state }: ProviderKey) {
  const [tone, text] = STATES[state];
  return [settingsState(tone), text] as const;
}

export const accountPlugins = (
  agents: readonly { id: string; label: string }[] | null | undefined,
  providers: readonly ProviderKey[],
) =>
  pluginLinks([
    ...(agents ?? []).map(({ id, label }) => ({ id: `agent-provider:${id}`, label })),
    ...providers.flatMap(({ name, label, state }) =>
      state === "not-installed" ? [] : [{ id: `inference-provider:${name}`, label }],
    ),
  ]);

export const providerKeyInput = (name: string) => `provider-key-${name}`;

export function providerKeyRow(key: ProviderKey, editing: boolean, busy = false): string {
  const { name, label, saved, state } = key;
  const id = providerKeyInput(name);
  const off = busy ? " disabled" : "";
  const button = (action: string, text: string) =>
    `<button type="button" class="btn compact" data-key-action="${action}" data-provider="${esc(name)}" aria-label="${text} the ${esc(label)} key"${off}>${action === "check" ? "Check key" : text}</button>`;
  const usable = state !== "off" && state !== "not-installed" && key.agents.length > 0;
  const form = usable && editing;
  const controls = form
    ? `<form class="acct-form" data-provider-key="${esc(name)}"><input id="${esc(id)}" type="password" autocomplete="new-password" spellcheck="false" maxlength="512" placeholder="API key" required><button type="submit" class="btn compact"${off}>Save key</button>${button("cancel", "Cancel")}</form>`
    : saved
      ? `<div class="settings-buttons">${usable ? button("replace", "Replace") + button("check", "Check") : ""}${button("remove", "Remove")}</div>`
      : usable
        ? button("add", "Add")
        : "";
  const [tone, text] = STATES[state];
  const row = form
    ? controls
    : `<div class="provider-actions">${settingsStatus(tone, text)}${controls}</div>`;
  const controlId = form ? id : undefined;
  const advisory = usable && (state === "ready" || state === "missing");
  const works = usable ? `Works with ${both.format(key.agents)}.` : "";
  const message = hint(key);
  const detail = [works, message].filter(Boolean).join(" ");
  return key.key
    ? optionRow(key.key, row, {
        controlId,
        ...(advisory ? { note: detail } : { note: works, warning: message }),
      })
    : settingsRow({ label, hint: detail, controlId }, row);
}
