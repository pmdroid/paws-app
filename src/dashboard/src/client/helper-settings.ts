import { readCsrfToken } from "./csrf";
import { esc } from "./format";
import { routeHref } from "./route";
import { renderMarkup } from "./theme";
import { settingsRow, settingsSection } from "./ui/design-markup";
import { workspaceReader } from "./workspace-identity";

type Provider = { name: string; label: string; models: string[] };
type Helpers = {
  status: keyof typeof states;
  provider: string | null;
  /* Why: The chosen provider's own name, or its ID when its plugin is gone. */
  label: string | null;
  model: string;
  revision: number;
  enabled: boolean;
  used: number;
  limit: number;
  providers: Provider[];
  withoutKey: string[];
};
const link = (page: "plugins" | "required-accounts", text: string) =>
  `<a href="${routeHref({ view: "workspace", page })}">${text}</a>`;
const accounts = () => link("required-accounts", "Agent accounts");
const either = new Intl.ListFormat("en", { type: "disjunction" });

const states = {
  "no-provider": ({ providers, withoutKey }: Helpers) =>
    providers.length
      ? "Not set up. Choose a provider and a model to start using helpers."
      : withoutKey.length
        ? `The workspace has no key for ${esc(either.format(withoutKey))}. Save one under ${accounts()}.`
        : `No provider is installed and on. Add one under ${link("plugins", "Plugins")}.`,
  "no-key": ({ label }: Helpers) =>
    `The workspace has no ${esc(label!)} key. Save one under ${accounts()}, or choose another provider.`,
  "provider-off": ({ label }: Helpers) =>
    `${esc(label!)} is off in this workspace. Turn it on under ${link("plugins", "Plugins")}, or choose another provider.`,
  "not-installed": ({ label }: Helpers) =>
    `The plugin of ${esc(label!)} isn't installed. Add it under ${link("plugins", "Plugins")}, or choose another provider.`,
  ready: () => "Ready. You can change the model or monthly limit below.",
  off: () => "Off. Turn helpers on to resume calls.",
  refused: ({ label }: Helpers) =>
    `${esc(label!)} refused the workspace's key. Replace it under ${accounts()} to resume calls.`,
  "used-up": ({ label }: Helpers) =>
    `The workspace's ${esc(label!)} key has no credit left. Add credit and save the key again under ${accounts()}.`,
  limit: () => "Monthly limit reached. Raise the limit or wait until next month.",
};
const row = (id: string, label: string, hint: string, control: string) =>
  settingsRow({ label, controlId: "helper-" + id, hint }, control);

const modelOptions = (data: Helpers, provider: string | null) =>
  (data.providers.find(({ name }) => name === provider)?.models ?? [])
    .map((model) => `<option value="${esc(model)}"></option>`)
    .join("");

function choices({ provider, label, providers }: Helpers) {
  const offered = providers.some(({ name }) => name === provider);
  const option = (value: string, text: string, rest = "") =>
    `<option value="${esc(value)}"${rest}>${esc(text)}</option>`;
  return [
    offered ? "" : option(provider ?? "", label ?? "Choose a provider", " selected"),
    ...providers.map((entry) =>
      option(entry.name, entry.label, entry.name === provider ? " selected" : ""),
    ),
  ].join("");
}

function fields(data: Helpers) {
  const empty = data.provider === null && !data.providers.length;
  return `<form id="helper-form"><fieldset class="settings-agents">
  ${settingsSection("Background helpers")}
  ${settingsRow(
    {
      label: "Workspace key",
      hint: "Helpers choose the kind of work and repository, describe repositories, group findings and suggest rules. The workspace's provider key pays for them, also when each member pays for their own work.",
    },
    `<p role="status">${states[data.status](data)}</p><p class="ds-hint">Without helpers, new work starts as a code task and Paws asks which repository to use.</p>`,
  )}
  ${
    empty
      ? ""
      : `${row("provider", "Provider", "Every provider that is on and has a workspace key.", `<select id="helper-provider" required>${choices(data)}</select>`)}
  ${row("model", "Model", "Pick one of the provider's models. If Paws has no list, type the model ID.", `<input id="helper-model" type="text" required maxlength="200" list="helper-models" autocomplete="off" spellcheck="false" value="${esc(data.model)}"><datalist id="helper-models">${modelOptions(data, data.provider)}</datalist>`)}
  ${row("limit", "Monthly token limit", `${data.used.toLocaleString("en-US")} tokens used by helpers this month. Coding and review don't count. Resets on the first day of the month (UTC).`, `<input id="helper-limit" type="number" required min="0" step="1" value="${data.limit}">`)}
  ${row("enabled", "Enable helpers", "Turn off helper calls. Coding and review keep using the key.", `<input type="checkbox" id="helper-enabled" ${data.enabled ? "checked" : ""}> <button type="submit" class="btn primary">Save helpers</button>`)}`
  }
  </fieldset></form>`;
}

const refusals: Record<string, string> = {
  "no-key": "This provider is off or has no workspace key. Choose another one.",
  model: "Choose one of the provider's models.",
  invalid: "Check the model and monthly limit.",
};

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
  const input = (id: string) => root.querySelector<HTMLInputElement>("#helper-" + id)!;
  const paint = (message = "") => {
    if (!current()) return;
    renderMarkup(
      root,
      (saved
        ? fields(saved)
        : '<button type="button" class="btn" data-action="retry">Retry loading helpers</button>') +
        `<p role="status" data-result>${esc(message)}</p>`,
      { preserveEdits: false },
    );
  };
  const send = async (method = "GET", patch = {}, notice = "") => {
    const lock = root.querySelector("fieldset");
    if (lock?.disabled || !current()) return;
    if (lock) lock.disabled = true;
    const unavailable = "Could not reach Paws. Try again.";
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
        // Why: What the admin typed stays, so one wrong value doesn't cost the others.
        const result = root.querySelector("[data-result]");
        if (lock && result) {
          lock.disabled = false;
          result.textContent = refusals[data.error] ?? unavailable;
        } else paint(unavailable);
        return;
      }
      saved = data;
      paint(notice);
    } catch {
      paint(unavailable);
    }
  };
  root.onclick = (event) => {
    if ((event.target as Element).closest('[data-action="retry"]')) void send();
  };
  root.onchange = (event) => {
    if ((event.target as Element).id !== "helper-provider" || !saved) return;
    input("model").value = "";
    renderMarkup(
      root.querySelector<HTMLElement>("#helper-models")!,
      modelOptions(saved, input("provider").value),
    );
  };
  root.onsubmit = (event) => {
    event.preventDefault();
    void send(
      "PUT",
      {
        provider: input("provider").value,
        model: input("model").value.trim(),
        limit: input("limit").valueAsNumber,
        enabled: input("enabled").checked,
      },
      "Helper settings saved.",
    );
  };
  void send();
}
