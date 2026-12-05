import { repositoryAgents } from "./repository-agent-settings";
import { esc } from "./format";
import { readCsrfToken } from "./csrf";
import { renderMarkup } from "./theme";
import { onSettingsRoleChange, settingsAreEditable } from "./settings-pages";
import {
  repositoryVmMarkup,
  vmUpdate,
  VM_SETTINGS_PATH,
  type VmDraft,
  type VmSettings,
} from "./repository-vm-settings";

type Access = {
  agentRead: boolean;
  mirrors: boolean;
  restartRequired?: boolean;
};
type Description = {
  repository: string;
  text: string | null;
  source: keyof typeof SOURCES | "paws.yaml" | null;
};
const SOURCES = { paws: "Written by Paws", admin: "Written by an admin", github: "From GitHub" };
type RuleMode = "shadow" | "enforce";
type RuleSettings = { repository: string; mode: RuleMode; hasRules: boolean };
const RULES_PATH = "/api/settings/repository-rules";
const RULE_MODES = [
  ["shadow", "Monitor", "Findings are shown but don't stop the work."],
  ["enforce", "Fail", "A finding sends the work back to the agent."],
] as const;
const DESCRIPTIONS_PATH = "/api/settings/repository-descriptions";
const counter = (text: string) => (text.length >= 250 ? `${text.length}/300` : "");

let repositoryMount: AbortController | undefined;

export function clearRepositorySettings(): void {
  repositoryMount?.abort();
  repositoryMount = undefined;
  const root = document.querySelector<HTMLElement>("#repositories-settings");
  if (!root) return;
  delete root.dataset.mounted;
  renderMarkup(root, "");
}

export function mountRepositorySettings(engine: string | null): void {
  const root = document.querySelector<HTMLElement>("#repositories-settings");
  if (!root || root.dataset.mounted) return;
  repositoryMount?.abort();
  const controller = new AbortController();
  repositoryMount = controller;
  const { signal } = controller;
  root.dataset.mounted = "true";
  onSettingsRoleChange(() => {
    controller.abort();
    if (!root.isConnected) return;
    delete root.dataset.mounted;
    mountRepositorySettings(engine);
  }, signal);
  let access: Access = { agentRead: true, mirrors: false };
  let busy = true;
  let loaded = false;
  let error = "";
  let message = "";
  let descriptions: Description[] | null = null;
  let descriptionsError = "";
  let describing = false;
  let vmSettings: VmSettings | null = null;
  let vmError = "";
  const vmDrafts = new Map<string, VmDraft>();
  const savingVm = new Set<string>();
  const vmFeedback = new Map<string, { error: boolean; text: string }>();
  let openRules: string | undefined;
  let ruleSettings: RuleSettings[] | undefined;
  let rulesLoading = false;
  let savingRules = false;
  let rulesError = "";
  let rulesMessage = "";
  const ruleDrafts = new Map<string, RuleMode>();
  const drafts = new Map<string, string>();
  const rowErrors = new Map<string, string>();
  const editing = new Set<string>();
  const request = async <T>(path: string, body?: unknown, method?: string): Promise<T> => {
    if (!engine) throw new Error("Connect to your Paws dashboard to load settings.");
    const response = await fetch(new URL(path, engine), {
      method: method ?? (body === undefined ? "GET" : "PUT"),
      cache: "no-store",
      headers: {
        Accept: "application/json",
        ...(body === undefined
          ? {}
          : { "Content-Type": "application/json", "x-paws-csrf": readCsrfToken(document) }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || `Request failed (${response.status}).`);
    return data;
  };
  const agents = repositoryAgents(request, () => paint());
  const rulesMarkup = (repository: string, index: number) => {
    if (!settingsAreEditable()) return "";
    const open = openRules === repository;
    const id = `repository-rules-${index}`;
    const tab = `<button id="${id}-tab" class="ds-tab justify-self-start" type="button" aria-pressed="${open}" data-rules-tab="${index}" aria-expanded="${open}" aria-controls="${id}">Rules</button>`;
    const entry = ruleSettings?.find((row) => row.repository === repository);
    const mode = ruleDrafts.get(repository) ?? entry?.mode;
    const disabled = entry?.hasRules && !savingRules ? "" : "disabled";
    const controls = rulesLoading
      ? '<p role="status">Loading rule settings…</p>'
      : entry
        ? `<form class="col" data-repository-rules="${index}">
            <fieldset class="col" ${disabled}>
              <legend>Rulecheck mode</legend>
              ${RULE_MODES.map(
                ([value, name, hint]) => `<label class="ds-choice">
                <input id="${id}-${value}" type="radio" name="mode" value="${value}" aria-label="${name}" aria-describedby="${id}-${value}-hint" ${mode === value ? "checked" : ""} ${disabled}>
                <span class="ds-choice-mark ds-choice-radio" aria-hidden="true"></span>
                <span>${name}<span class="sub block text-xs font-normal text-muted-foreground" id="${id}-${value}-hint">${hint}</span></span>
              </label>`,
              ).join("")}
            </fieldset>
            ${entry.hasRules ? `<button class="btn primary" type="submit" ${savingRules ? "disabled" : ""}>${savingRules ? "Saving…" : "Save rule settings"}</button>` : '<p class="sub">No rules on main yet.</p>'}
          </form>`
        : ruleSettings
          ? '<p class="sub">Rule settings are unavailable for this repository.</p>'
          : "";
    return `${tab}<div id="${id}" class="col" ${open ? "" : "hidden"}>${open ? `${controls}${rulesError ? `<p class="err" role="alert">${esc(rulesError)}</p>` : rulesMessage ? `<p class="settings-message" role="status">${rulesMessage}</p>` : ""}` : ""}</div>`;
  };
  const describe = (entry: Description, i: number) => {
    const editable = settingsAreEditable();
    const source =
      entry.source === "paws.yaml"
        ? "From .agents/paws.yaml"
        : entry.source && SOURCES[entry.source];
    const label = source ? `<p class="sub">${source}</p>` : "";
    const current = entry.text ? `<p>${esc(entry.text)}</p>` : "";
    const name = `<h3>${esc(entry.repository)}</h3>`;
    const vmIndex = vmSettings?.repositories.findIndex(
      (row) => row.repository === entry.repository,
    );
    const vm =
      vmIndex === undefined || vmIndex === -1
        ? ""
        : repositoryVmMarkup(
            vmSettings!.repositories[vmIndex]!,
            vmIndex,
            vmSettings!.sizes,
            editable,
            vmDrafts.get(entry.repository),
            savingVm.has(entry.repository),
            vmFeedback.get(entry.repository),
          );
    const agentSettings = agents.markup(entry.repository, i, editable);
    const rules = rulesMarkup(entry.repository, i);
    const disabled = describing ? "disabled" : "";
    if (!editable || !descriptions || entry.source === "paws.yaml")
      return `<li class="repository-description">${name}${current}${label}${vm}${agentSettings}${rules}</li>`;
    if (!editing.has(entry.repository))
      return `<li class="repository-description">${name}<button class="btn" type="button" data-description-edit="${i}" ${disabled}>${entry.text ? "Edit" : "Add description"}</button>${current}${label}${vm}${agentSettings}${rules}</li>`;
    const text = drafts.get(entry.repository) ?? entry.text ?? "";
    const failure = rowErrors.get(entry.repository);
    return `<li class="repository-description">${name}<form class="settings-project" data-description="${i}">${label}<div class="settings-field"><label for="description-${i}">Description</label><input id="description-${i}" name="description" data-description-input="${i}" value="${esc(text)}" maxlength="300" ${failure ? `aria-invalid="true" aria-describedby="description-${i}-error"` : ""} ${disabled}><small class="sub" data-description-counter="${i}">${counter(text)}</small>${failure ? `<p class="err" role="alert" id="description-${i}-error">${esc(failure)}</p>` : ""}</div><div class="row"><button class="btn primary" type="submit" ${disabled}>Save description</button><button class="btn" type="button" data-description-cancel="${i}" ${disabled}>Cancel</button>${entry.source && entry.source !== "paws" ? `<button class="btn" type="button" data-description-clear="${i}" ${disabled}>Let Paws write it</button>` : ""}</div></form>${vm}${agentSettings}${rules}</li>`;
  };
  const paint = () => {
    const editable = settingsAreEditable();
    if (signal.aborted || !root.isConnected) return;
    const controls = `<section class="settings-section"><div class="settings-label"><h2>GitHub access</h2></div><div class="col">${[
      ["agentRead", "Agents may read the repository"],
      ["mirrors", "Use local mirrors"],
    ]
      .map(
        ([key, label]) =>
          `<label class="settings-inherit"><input type="checkbox" name="${key}" ${access[key as "agentRead" | "mirrors"] ? "checked" : ""}>${label}</label>`,
      )
      .join(
        "",
      )}${access.restartRequired ? '<p role="status">Restart Paws for Closeout policy reads to use the new mirrors setting.</p>' : ""}<button class="btn primary" type="submit" name="section" value="access">Save GitHub access</button></div></section>`;
    const rows =
      descriptions ??
      vmSettings?.repositories.map(({ repository }) => ({
        repository,
        text: null,
        source: null,
      }));
    const github = editable
      ? `<form><fieldset class="settings-fields" ${busy ? "disabled" : ""}>${loaded ? controls : ""}</fieldset>${busy ? '<p role="status">Loading settings…</p>' : ""}${error ? `<p class="err" role="alert">${esc(error)}</p>` : message ? `<p role="status">${esc(message)}</p>` : ""}</form>`
      : "";
    const listLabel = editable ? "Repository descriptions" : "Repository VM settings";
    const list = rows
      ? rows.length
        ? `<ul role="list" class="repository-descriptions" aria-label="${listLabel}">${rows.map(describe).join("")}</ul>`
        : '<p class="sub">No repositories yet.</p>'
      : editable && !descriptionsError
        ? '<p role="status">Loading descriptions…</p>'
        : "";
    renderMarkup(
      root,
      `${github}<section class="settings-section"><div class="settings-label"><h2>${editable ? "Repository descriptions" : "VM settings"}</h2>${editable ? '<p class="sub">Agents see this when they choose which repository to read.</p>' : ""}</div><div class="col">${vmError ? `<p class="err" role="alert">${esc(vmError)}</p>` : !vmSettings ? '<p role="status">Loading VM settings…</p>' : ""}${descriptionsError ? `<p class="err" role="alert">${esc(descriptionsError)}</p>` : ""}${list}</div></section>`,
    );
  };
  const repositoryAt = (index: number) =>
    descriptions?.[index]?.repository ?? vmSettings?.repositories[index]?.repository;
  const toggleRules = async (index: number) => {
    const repository = repositoryAt(index);
    if (!repository || !settingsAreEditable() || savingRules) return;
    openRules = openRules === repository ? undefined : repository;
    rulesError = rulesMessage = "";
    if (!openRules || ruleSettings || rulesLoading) {
      paint();
      return;
    }
    rulesLoading = true;
    paint();
    try {
      ruleSettings = (await request<{ repositories: RuleSettings[] }>(RULES_PATH)).repositories;
    } catch (e) {
      rulesError = e instanceof Error ? e.message : "Could not load rule settings.";
    }
    rulesLoading = false;
    paint();
  };
  const saveRules = async (form: HTMLFormElement) => {
    const repository = repositoryAt(Number(form.dataset.repositoryRules));
    const entry = ruleSettings?.find((row) => row.repository === repository);
    const mode = new FormData(form).get("mode");
    if (
      !repository ||
      repository !== openRules ||
      !entry?.hasRules ||
      savingRules ||
      (mode !== "shadow" && mode !== "enforce")
    )
      return;
    savingRules = true;
    rulesError = rulesMessage = "";
    ruleDrafts.set(repository, mode);
    paint();
    try {
      ruleSettings = (
        await request<{ repositories: RuleSettings[] }>(RULES_PATH, { repository, mode })
      ).repositories;
      ruleDrafts.delete(repository);
      rulesMessage = "Rule settings saved.";
    } catch (e) {
      rulesError = e instanceof Error ? e.message : "Could not save rule settings.";
    }
    savingRules = false;
    paint();
  };
  const draft = () => {
    const form = root.querySelector("form")!;
    const data = new FormData(form);
    access = { ...access, agentRead: data.has("agentRead"), mirrors: data.has("mirrors") };
  };
  const vmForm = (form: HTMLFormElement) => {
    const data = new FormData(form);
    return { cap: String(data.get("cap")), pin: String(data.get("pin")) };
  };
  const listen = (type: string, handler: EventListener) =>
    root.addEventListener(type, handler, { signal });
  listen("change", (event) => {
    const form = (event.target as HTMLInputElement).form;
    if (!form) return;
    if (form.dataset.repositoryAgents !== undefined) {
      agents.change(form, event.target as HTMLInputElement);
      return;
    }
    if (form.dataset.repositoryRules !== undefined) {
      const repository = repositoryAt(Number(form.dataset.repositoryRules));
      const mode = (event.target as HTMLInputElement).value;
      if (repository && (mode === "shadow" || mode === "enforce")) ruleDrafts.set(repository, mode);
      return;
    }
    if (form === root.querySelector("form") && loaded && !busy) draft();
    const entry = vmSettings?.repositories[Number(form.dataset.repositoryVm)];
    if (entry) vmDrafts.set(entry.repository, vmForm(form));
  });
  const saveVm = async (form: HTMLFormElement) => {
    const entry = vmSettings?.repositories[Number(form.dataset.repositoryVm)];
    if (!entry || !settingsAreEditable() || savingVm.has(entry.repository)) return;
    const { repository } = entry;
    const values = vmForm(form);
    vmDrafts.set(repository, values);
    savingVm.add(repository);
    vmFeedback.delete(repository);
    paint();
    try {
      const result = await request<VmSettings>(VM_SETTINGS_PATH, {
        repository,
        ...vmUpdate(entry, values),
      });
      const saved = result.repositories.find((row) => row.repository === repository);
      if (!saved) throw new Error("The repository is missing from the saved VM settings.");
      vmSettings = {
        sizes: result.sizes,
        repositories: vmSettings!.repositories.map((row) =>
          row.repository === repository ? saved : row,
        ),
      };
      vmDrafts.delete(repository);
      vmFeedback.set(repository, { error: false, text: "VM settings saved." });
    } catch (e) {
      vmFeedback.set(repository, {
        error: true,
        text: e instanceof Error ? e.message : "Could not save VM settings.",
      });
    }
    savingVm.delete(repository);
    paint();
  };
  const changeDescription = async (index: number, text?: string) => {
    const entry = descriptions?.[index];
    if (!entry || !settingsAreEditable() || describing) return;
    const { repository } = entry;
    if (text !== undefined && (!text.trim() || text.length > 300)) {
      rowErrors.set(repository, "A repository description must be 1 to 300 characters.");
      paint();
      return;
    }
    if (loaded && !busy) draft();
    describing = true;
    rowErrors.delete(repository);
    paint();
    try {
      descriptions = (
        await request<{ repositories: Description[] }>(
          DESCRIPTIONS_PATH,
          text === undefined ? { repository } : { repository, text },
          text === undefined ? "DELETE" : "PUT",
        )
      ).repositories;
      drafts.delete(repository);
      editing.delete(repository);
    } catch (e) {
      rowErrors.set(repository, e instanceof Error ? e.message : "Could not save the description.");
    }
    describing = false;
    paint();
  };
  listen("input", (event) => {
    const input = event.target as HTMLInputElement;
    const index = input.dataset?.descriptionInput;
    const entry = index === undefined ? undefined : descriptions?.[Number(index)];
    if (!entry) return;
    drafts.set(entry.repository, input.value);
    const count = root.querySelector(`[data-description-counter="${index}"]`);
    if (count) count.textContent = counter(input.value);
  });
  const toggle = (index: number, open: boolean) => {
    const entry = descriptions?.[index];
    if (!entry || describing) return;
    if (loaded && !busy) draft();
    if (open) editing.add(entry.repository);
    else {
      editing.delete(entry.repository);
      drafts.delete(entry.repository);
      rowErrors.delete(entry.repository);
    }
    paint();
    root
      .querySelector<HTMLElement>(
        open ? `#description-${index}` : `[data-description-edit="${index}"]`,
      )
      ?.focus();
  };
  listen("click", (event) => {
    const rulesTab = (event.target as Element).closest<HTMLElement>("[data-rules-tab]");
    if (rulesTab) {
      void toggleRules(Number(rulesTab.dataset.rulesTab));
      return;
    }
    const target = (event.target as Element).closest<HTMLElement>(
      "[data-description-clear], [data-description-edit], [data-description-cancel]",
    );
    if (!target) return;
    const { descriptionClear, descriptionEdit, descriptionCancel } = target.dataset;
    if (descriptionClear !== undefined) void changeDescription(Number(descriptionClear));
    else toggle(Number(descriptionEdit ?? descriptionCancel), descriptionEdit !== undefined);
  });
  listen("submit", (event) => {
    event.preventDefault();
    if (!settingsAreEditable()) return;
    const agentForm = (event.target as Element).closest<HTMLFormElement>(
      "[data-repository-agents]",
    );
    if (agentForm) {
      void agents.save(agentForm);
      return;
    }
    const rules = (event.target as Element).closest<HTMLFormElement>("[data-repository-rules]");
    if (rules) {
      void saveRules(rules);
      return;
    }
    const vm = (event.target as Element).closest<HTMLFormElement>("[data-repository-vm]");
    if (vm) {
      void saveVm(vm);
      return;
    }
    const form = (event.target as Element).closest<HTMLElement>("[data-description]");
    if (form) {
      const index = Number(form.dataset.description);
      const input = form.querySelector<HTMLInputElement>('[name="description"]');
      void changeDescription(index, input?.value ?? "");
      return;
    }
    if (busy || !loaded) return;
    draft();
    void run(async () => {
      access = await request<Access>("/api/settings/github-access", {
        agentRead: access.agentRead,
        mirrors: access.mirrors,
      });
      message = "Settings saved.";
    });
  });
  async function run(action: () => Promise<void>) {
    busy = true;
    error = message = "";
    paint();
    try {
      await action();
    } catch (e) {
      error = e instanceof Error ? e.message : "Could not update settings.";
    }
    busy = false;
    paint();
  }
  const loadVm = async () => {
    try {
      vmSettings = await request<VmSettings>(VM_SETTINGS_PATH);
    } catch (e) {
      vmError = e instanceof Error ? e.message : "Could not load VM settings.";
    }
  };
  const loadDescriptions = async () => {
    try {
      descriptions = (await request<{ repositories: Description[] }>(DESCRIPTIONS_PATH))
        .repositories;
    } catch (e) {
      descriptionsError = e instanceof Error ? e.message : "Could not load descriptions.";
    }
  };
  void run(async () => {
    if (!settingsAreEditable()) {
      await loadVm();
      await agents.load(vmSettings?.repositories.map(({ repository }) => repository) ?? [], false);
      return;
    }
    const [githubAccess] = await Promise.allSettled([
      request<Access>("/api/settings/github-access"),
      loadDescriptions(),
      loadVm(),
    ]);
    if (githubAccess.status === "fulfilled") {
      access = githubAccess.value;
      loaded = true;
    }
    await agents.load(
      (descriptions ?? vmSettings?.repositories ?? []).map(({ repository }) => repository),
      true,
    );
    if (githubAccess.status === "rejected") throw githubAccess.reason;
  });
}
