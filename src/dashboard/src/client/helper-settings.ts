import { readCsrfToken } from "./csrf";
import { esc } from "./format";
import { renderMarkup } from "./theme";
import { settingsRow, settingsSection } from "./ui/design-markup";
import { workspaceReader } from "./workspace-identity";

const states = {
  "no-key": "No key saved. Add a provider key to start using helpers.",
  ready: "Ready. You can change the model or monthly limit below.",
  off: "Off. Turn helpers on to resume calls.",
  refused: "The provider refused this key. Replace it to resume calls.",
  limit: "Monthly limit reached. Raise the limit or wait until next month.",
};
type Helpers = {
  status: keyof typeof states;
  configured: boolean;
  provider: string;
  model: string;
  revision: number;
  enabled: boolean;
  used: number;
  limit: number;
};
const models = { anthropic: "Anthropic", openai: "OpenAI", openrouter: "OpenRouter" };
const row = (id: string, label: string, hint: string, control: string) =>
  settingsRow({ label, controlId: "helper-" + id, hint }, control);

function fields(data: Helpers, replacing: boolean) {
  const offerKey = !data.configured || replacing;
  return `<form id="helper-form"><fieldset class="settings-agents">
  ${settingsSection("Background helpers")}
  ${settingsRow(
    {
      label: "Optional workspace key",
      hint: "Helpers choose the kind of work and repository, describe repositories, group findings and suggest rules. This key never pays for coding or review.",
    },
    `<p role="status">${states[data.status]}</p><p class="ds-hint">Without a key, new work starts as a code task and Paws asks which repository to use.</p>`,
  )}
  ${row(
    "provider",
    "Provider",
    "Changing providers requires a new key.",
    `<select id="helper-provider" ${offerKey ? "" : "disabled"}>${Object.entries(models)
      .map(
        ([id, label]) =>
          `<option value="${id}" ${data.provider === id ? "selected" : ""}>${label}</option>`,
      )
      .join("")}</select>`,
  )}
  ${row("model", "Model", "Use the model ID from your provider.", `<input id="helper-model" type="text" required maxlength="200" value="${esc(data.model)}">`)}
  ${row("key", "API key", "Paws never displays a saved key.", offerKey ? `<input id="helper-key" type="password" autocomplete="new-password" maxlength="4096" required>${replacing ? '<button type="button" class="btn compact" data-action="cancel">Cancel</button>' : ""}` : `<button type="button" id="helper-key" class="btn compact" data-action="replace">Replace</button> <button type="button" class="btn compact" data-action="remove">Remove</button> <button type="button" class="btn compact" data-action="check">Check key</button>`)}
  ${row("limit", "Monthly token limit", `${data.used.toLocaleString("en-US")} tokens used this month. Resets on the first day of the month (UTC).`, `<input id="helper-limit" type="number" required min="0" step="1" value="${data.limit}">`)}
  ${row("enabled", "Enable helpers", "Turn off calls without deleting the key.", `<input type="checkbox" id="helper-enabled" ${data.enabled ? "checked" : ""}> <button type="submit" class="btn primary">Save helpers</button>`)}
  </fieldset></form>`;
}

export function mountHelpers(root: HTMLElement, engine: string) {
  const reader = workspaceReader();
  if (root.dataset.reader === reader && root.dataset.engine === engine) return;
  root.dataset.reader = reader;
  root.dataset.engine = engine;
  renderMarkup(root, "", { preserveEdits: false });
  const current = () =>
    root.isConnected &&
    root.dataset.reader === reader &&
    root.dataset.engine === engine &&
    workspaceReader() === reader;
  let saved: Helpers | undefined;
  const paint = (message = "", replace = false) => {
    if (!current()) return;
    renderMarkup(
      root,
      (saved
        ? fields(saved, replace)
        : '<button type="button" class="btn" data-action="retry">Retry loading helpers</button>') +
        `<p role="status">${esc(message)}</p>`,
      { preserveEdits: false },
    );
  };
  const send = async (method = "GET", patch = {}, notice = "") => {
    const lock = root.querySelector("fieldset");
    if (lock?.disabled || !current()) return;
    if (lock) lock.disabled = true;
    const unavailable = "Could not reach the helper service or provider. Try again.";
    try {
      const response = await fetch(new URL("/api/settings/helpers", engine), {
        method,
        cache: "no-store",
        redirect: "error",
        ...(method === "GET"
          ? {}
          : {
              headers: {
                "Content-Type": "application/json",
                "x-paws-csrf": readCsrfToken(document),
              },
              body: JSON.stringify({ revision: saved?.revision, ...patch }),
            }),
      });
      if (!current()) return;
      if (response.status === 403) {
        renderMarkup(root, "", { preserveEdits: false });
        return;
      }
      if (response.status === 409) {
        saved = undefined;
        renderMarkup(root, "", { preserveEdits: false });
        await send(
          "GET",
          {},
          "Another admin changed these settings. Review the latest values before saving.",
        );
        return;
      }
      const data = await response.json();
      if (!response.ok) {
        paint(
          data.error === "refused"
            ? "The provider refused the new key. Enter another key."
            : response.status === 400
              ? "Check the model, key and monthly limit."
              : unavailable,
          !!saved?.configured && "key" in patch,
        );
        return;
      }
      saved = data;
      paint(notice);
    } catch {
      paint(unavailable);
    }
  };
  root.onclick = (event) => {
    const action = (event.target as Element).closest<HTMLElement>("[data-action]")?.dataset.action;
    if (action === "replace" || action === "cancel") paint("", action === "replace");
    if (action === "retry") void send();
    if (action === "check") void send("POST");
    if (action === "remove" && confirm("Remove the workspace helper key?")) void send("DELETE");
  };
  root.onchange = (event) => {
    if ((event.target as Element).id === "helper-provider")
      root.querySelector<HTMLInputElement>("#helper-model")!.value = "";
  };
  root.onsubmit = (event) => {
    event.preventDefault();
    const input = (id: string) => root.querySelector<HTMLInputElement>("#helper-" + id)!;
    const key = root.querySelector<HTMLInputElement>("input#helper-key");
    const token = key?.value.trim();
    if (key) key.value = "";
    void send(
      "PUT",
      {
        provider: input("provider").value,
        model: input("model").value.trim(),
        limit: input("limit").valueAsNumber,
        enabled: input("enabled").checked,
        ...(key ? { key: token } : {}),
      },
      "Helper settings saved.",
    );
  };
  void send();
}
