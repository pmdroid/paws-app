import { readCsrfToken } from "./csrf";
import { esc } from "./format";
import { routeHref } from "./route";
import { renderMarkup } from "./theme";
import { paintSaveBar } from "./settings-save-bar";
import { workspaceContext, contextFacts, contextSection, contextLink } from "./workspace-context";
import { settingsStatus } from "./settings-markup";
import { settingsChoice, settingsRow, settingsSection } from "./ui/design-markup";
import { localWorkspace, workspaceReader } from "./workspace-identity";

type Provider = {
  embeddingModels: string[];
  name: string;
  label: string;
  models: string[];
  state: ProviderState;
};
type ProviderState =
  | "ready"
  | "refused"
  | "used-up"
  | "no-key"
  | "provider-off"
  | "not-installed"
  | "no-helpers"
  | "takes-no-key";
type Helpers = {
  status: keyof typeof states;
  provider: string | null;
  /* Why: The chosen provider's own name, or its ID when its plugin is gone. */
  label: string | null;
  model: string;
  embeddingModel: string | null;
  revision: number;
  enabled: boolean;
  used: number;
  limit: number;
  providers: Provider[];
  defaultProvider: { name: string; label: string } | null;
};
const link = (page: "plugins" | "required-accounts", text: string) =>
  `<a href="${routeHref({ view: "workspace", page })}">${text}</a>`;
const accounts = () => link("required-accounts", "Agent accounts");
const every = new Intl.ListFormat("en", { type: "conjunction" });

/* Why: Every running provider is listed, so an admin sees what the missing ones need. */
const missing: Partial<Record<ProviderState, string>> = {
  "no-key": "needs a workspace key",
  "provider-off": "off in this workspace",
  "takes-no-key": "takes no API key",
  "no-helpers": "needs helper support",
};
const usable = ({ state }: Provider) => !missing[state];
function needs({ providers }: Helpers): string {
  const named = (state: ProviderState) =>
    providers.filter((entry) => entry.state === state).map(({ label }) => label);
  const line = (labels: string[], one: string, more: string, rest: string) =>
    labels.length ? `${esc(every.format(labels))} ${labels.length === 1 ? one : more} ${rest}` : "";
  return [
    line(
      named("no-key"),
      "needs",
      "need",
      `an API key of the workspace first. Save one under ${accounts()}. A plan login isn't enough.`,
    ),
    line(
      named("provider-off"),
      "is",
      "are",
      `off in this workspace. Turn providers on under ${link("plugins", "Plugins")}.`,
    ),
    line(
      named("no-helpers"),
      "needs",
      "need",
      `a plugin with helper support. Check ${link("plugins", "Plugins")}.`,
    ),
    line(named("takes-no-key"), "takes", "take", "only a plan login, so helpers can't use it."),
  ]
    .filter(Boolean)
    .join(" ");
}

function setup(data: Helpers) {
  const preferred = data.defaultProvider;
  const provider = data.providers.find(({ name }) => name === preferred?.name);
  const advice = !preferred
    ? ""
    : provider
      ? `${esc(preferred.label)} is the default. `
      : `Install the default provider, ${esc(preferred.label)}, under ${link("plugins", "Plugins")}, or use another compatible provider. `;
  const next = data.providers.some(usable)
    ? "Choose a provider and a model, then save to start using helpers."
    : data.providers.length
      ? `No provider can run helpers yet. ${needs(data)}`
      : `Save a workspace API key under ${accounts()} before enabling helpers.`;
  return advice + next;
}

const states = {
  "no-provider": setup,
  "no-key": ({ label }: Helpers) =>
    `The workspace has no ${esc(label!)} key. Save one under ${accounts()}, or choose another provider.`,
  "provider-off": ({ label }: Helpers) =>
    `${esc(label!)} is off in this workspace. Turn it on under ${link("plugins", "Plugins")}, or choose another provider.`,
  "not-installed": ({ label }: Helpers) =>
    `The plugin of ${esc(label!)} isn't installed. Add it under ${link("plugins", "Plugins")}, or choose another provider.`,
  "no-helpers": ({ label }: Helpers) =>
    `Update ${esc(label!)} under ${link("plugins", "Plugins")} to restore helpers, or choose another provider.`,
  "model-unavailable": ({ label }: Helpers) =>
    `The saved model is unavailable. Choose a current ${esc(label!)} model or restore its plugin under ${link("plugins", "Plugins")}.`,
  ready: () => settingsStatus("ok", "Ready"),
  off: () => "Off. Turn helpers on to resume calls.",
  refused: ({ label }: Helpers) =>
    `${esc(label!)} refused the workspace's key. Replace it under ${accounts()} to resume calls.`,
  "used-up": ({ label }: Helpers) =>
    `The workspace's ${esc(label!)} key has no credit left. Add credit with the provider, or replace the key under ${accounts()}. Paws checks the key again every 10 minutes.`,
  limit: () => "Monthly limit reached. Raise the limit or wait until next month.",
};
const row = (id: string, label: string, help: string, control: string, hint?: string) =>
  settingsRow({ label, controlId: "helper-" + id, help, hint }, control);

const modelOptions = (data: Helpers, provider: string | null) =>
  (data.providers.find(({ name }) => name === provider)?.models ?? [])
    .map((model) => `<option value="${esc(model)}"></option>`)
    .join("");

function choices({ provider, label, providers }: Helpers) {
  const offered = providers.some(({ name }) => name === provider);
  const option = (value: string, text: string, rest = "") =>
    `<option value="${esc(value)}"${rest}>${esc(text)}</option>`;
  const told = ({ label: name, state }: Provider) =>
    missing[state] ? `${name} (${missing[state]})` : name;
  return [
    offered ? "" : option(provider ?? "", label ?? "Choose a provider", " selected"),
    ...providers.map((entry) =>
      option(
        entry.name,
        told(entry),
        entry.name === provider ? " selected" : usable(entry) ? "" : " disabled",
      ),
    ),
  ].join("");
}

function sessionOptions(data: Helpers, provider: string | null, selected: string | null) {
  const source = data.providers.find((p) => p.name === provider);
  const models = source && usable(source) ? (source.embeddingModels ?? []) : [];
  const unavailable = selected && !models.includes(selected);
  const notice = unavailable
    ? "The saved model is unavailable. Keyword search still works. Restore the provider and model or choose another option."
    : provider && !models.length && source && usable(source)
      ? "This provider has no compatible embedding model. Keyword search still works."
      : "";
  const options = [
    '<option value="">Keyword search only</option>',
    unavailable
      ? `<option value="${esc(selected)}" selected>${esc(selected)} (unavailable)</option>`
      : "",
    ...models.map(
      (id) => `<option value="${esc(id)}"${selected === id ? " selected" : ""}>${esc(id)}</option>`,
    ),
  ];
  return { options: options.join(""), notice, disabled: !selected && !models.length };
}

function fields(data: Helpers, sharedBar: boolean) {
  const preferred = data.providers.find(({ name }) => name === data.defaultProvider?.name);
  const provider = data.provider ?? (preferred?.state === "ready" ? preferred.name : null);
  const search = sessionOptions(data, provider, data.embeddingModel);
  const empty = data.provider === null && !data.providers.some(usable);
  const wanting = empty ? "" : needs(data);
  return `<form id="helper-settings-form"><fieldset class="settings-agents" id="helper-form">
  ${settingsSection("Background helpers")}
  ${
    empty
      ? ""
      : row(
          "enabled",
          "Enable helpers",
          "Turn off helper calls. Coding and review keep using the key.",
          settingsChoice({
            kind: "toggle",
            id: "helper-enabled",
            label: "Allow helper calls",
            defaultChecked: data.enabled,
            "aria-describedby": "helper-enabled-hint",
          }),
        )
  }
  ${settingsRow(
    {
      label: "Workspace key",
      help: "Helpers choose the kind of work and repository, and suggest rules. The workspace's provider key pays for them even when members pay for coding. A workflow file can name another provider that has a workspace key. Without helpers, new work starts as a code task and Paws asks which repository to use.",
    },
    `<p role="status">${states[data.status](data)}</p>`,
  )}
  ${
    empty
      ? ""
      : `${row("provider", "Provider", "Every provider needs its own workspace API key for helpers. Plan and browser sign-ins cannot be used.", `<select id="helper-provider" required>${choices({ ...data, provider })}</select>${wanting && `<p class="ds-hint">${wanting}</p>`}`)}
  ${row("model", "Helper model", "Pick one of the provider's models. If Paws has no list, type the model ID.", `<input id="helper-model" type="text" required maxlength="200" list="helper-models" autocomplete="off" spellcheck="false" value="${esc(data.model)}"><datalist id="helper-models">${modelOptions(data, provider)}</datalist>`)}
  ${row(
    "embedding",
    "Session search",
    "The provider receives cleaned passages from past and future sessions and search queries. Calls count toward the monthly limit.",
    `<select id="helper-embedding" ${search.disabled ? "disabled" : ""}>${search.options}</select><p class="ds-hint" role="status" id="helper-search-note">${search.notice}</p>`,
    "Embeddings send session text to the provider. Switching to keyword search erases stored embeddings.",
  )}
  ${row("limit", "Monthly token limit", "Coding and review don't count. Resets on the first day of the month (UTC).", `<input id="helper-limit" type="number" required min="0" step="1" value="${data.limit}">`, `${data.used.toLocaleString("en-US")} tokens used this month`)}
  ${sharedBar ? "" : '<button type="submit" class="btn primary">Save helpers</button>'}`
  }
  </fieldset></form>`;
}

const refusals: Record<string, string> = {
  "no-key": "This provider is off or has no workspace key. Choose another one.",
  "no-helpers": "Update the provider plugin or choose another provider.",
  model: "Choose one of the provider's models.",
  embedding: "Choose an available embedding model or keyword search.",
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
  const sharedBar = !!root.closest(".settings-body")?.querySelector("#workspace-save");
  const paint = (message = "") => {
    if (!current()) return;
    renderMarkup(
      root,
      (saved
        ? fields(saved, sharedBar)
        : '<button type="button" class="btn" data-action="retry">Retry loading helpers</button>') +
        `<p role="status" data-result>${esc(message)}</p>`,
      { preserveEdits: false },
    );
    if (sharedBar) {
      const editable = saved && input("provider");
      paintSaveBar("helper", editable ? { busy: null, saved: message } : null);
      if (editable && message) root.querySelector("[data-result]")!.textContent = "";
      if (saved) {
        const form = root.querySelector("form")!;
        if (saved.status === "ready") {
          form.dataset.workspaceStatus = "Helpers enabled";
          form.dataset.workspaceDetail = saved.model;
        }
        workspaceContext(
          root,
          contextSection(
            "Background helpers",
            contextFacts([
              ["Provider", saved.label ?? "None"],
              ["Token usage", saved.used.toLocaleString("en-US")],
              ["Monthly limit", saved.limit.toLocaleString("en-US")],
            ]) +
              (localWorkspace()
                ? ""
                : contextLink("Accounts & payment", {
                    view: "workspace",
                    page: "required-accounts",
                  })),
          ),
        );
      }
    }
  };
  const send = async (method = "GET", patch = {}, notice = "") => {
    const lock = root.querySelector("fieldset");
    if (lock?.disabled || !current()) return;
    if (lock) {
      lock.disabled = true;
      if (sharedBar) paintSaveBar("helper", { busy: "Saving helpers…" });
    }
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
        if (sharedBar) {
          paintSaveBar("helper", null);
          workspaceContext(root, "");
        }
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
          const error = refusals[data.error] ?? unavailable;
          if (sharedBar) paintSaveBar("helper", { busy: null, error });
          else result.textContent = error;
        } else paint(unavailable);
        return;
      }
      saved = data;
      paint(notice);
    } catch {
      if (!current()) return;
      if (lock && sharedBar) {
        lock.disabled = false;
        paintSaveBar("helper", { busy: null, error: unavailable });
      } else paint(unavailable);
    }
  };
  root.onclick = (event) => {
    if ((event.target as Element).closest('[data-action="retry"]')) void send();
  };
  root.onchange = (event) => {
    if ((event.target as Element).id !== "helper-provider" || !saved) return;
    input("model").value = "";
    const search = sessionOptions(saved, input("provider").value, null);
    renderMarkup(input("embedding"), search.options, { preserveEdits: false });
    input("embedding").value = "";
    input("embedding").disabled = search.disabled;
    root.querySelector<HTMLElement>("#helper-search-note")!.textContent = search.notice;
    renderMarkup(
      root.querySelector<HTMLElement>("#helper-models")!,
      modelOptions(saved, input("provider").value),
    );
  };
  root.onreset = (event) => {
    event.preventDefault();
    if (saved && !root.querySelector("fieldset:disabled")) paint();
  };
  root.onsubmit = (event) => {
    event.preventDefault();
    void send(
      "PUT",
      {
        provider: input("provider").value,
        model: input("model").value.trim(),
        embeddingModel: input("embedding").value || null,
        limit: input("limit").valueAsNumber,
        enabled: input("enabled").checked,
      },
      "Helper settings saved.",
    );
  };
  void send();
}
