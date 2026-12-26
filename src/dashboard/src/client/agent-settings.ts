import { contextLink, contextSection, workspaceContext } from "./workspace-context";
import type { InstalledAgent } from "../agents";
import { journalCaught } from "../journal";
import { renderMarkup } from "./theme";
import type {
  AgentModelCatalog,
  AgentPreset,
  AgentProfile,
  AgentRole,
  AgentSettings,
} from "../agent-settings";
import { addAgentNotice, agentName, agentOptions, loadAgents, refreshAgents } from "./agents";
import { esc } from "./format";
import { readCsrfToken } from "./csrf";
import { settingsStatus } from "./settings-markup";
import { paintSaveBar, type SaveBarState } from "./settings-save-bar";
import { settingsFold, settingsRow, settingsSection } from "./ui/design-markup";
import { errorBanner } from "./page-states";
import { workspaceReader } from "./workspace";

const ROLES: AgentRole[] = ["implementer", "reviewer"];
const CATALOG_TTL_MS = 60_000;
const DEFAULTS = {
  implementer: {
    label: "Implementer",
    hint: "Used by every issue unless a repository's .agents/paws.yaml chooses otherwise. Defaults and presets support built-in agents only.",
    empty: "",
    variable: "PAWS_DEFAULT_IMPLEMENTER_AGENT",
  },
  reviewer: {
    label: "Reviewer",
    hint: "Reviews pull requests before Closeout accepts them.",
    empty: "",
    variable: "PAWS_DEFAULT_REVIEWER_AGENT",
  },
  reviewerFallback: {
    label: "Reviewer fallback",
    hint: "Reviews when the reviewer is unavailable, for example at its usage limit.",
    empty: "None",
    variable: "PAWS_DEFAULT_REVIEWER_FALLBACK_AGENT",
  },
};
type DefaultRole = keyof typeof DEFAULTS;
const PROFILE_FIELDS = ["agent", "model", "effort"] as const;
const sameProfiles = ({ implementer, reviewer }: AgentPreset) =>
  implementer.agent === reviewer.agent && implementer.model === reviewer.model;

export function settingsProblems(settings: AgentSettings): string[] {
  const { defaults } = settings;
  const problems: string[] = [];
  if (sameProfiles(defaults))
    problems.push("Implementer and reviewer must use different agents or different models");
  return problems;
}

function presetProblem(row: PresetRow): string | null {
  return sameProfiles(row.preset)
    ? "Choose a different reviewer agent or model for independent review."
    : null;
}

export async function settingsRequest<T>(
  engine: string,
  method: "GET" | "PUT",
  body?: unknown,
  csrf = "",
  fetchImpl: typeof fetch = fetch,
): Promise<T> {
  const response = await fetchImpl(new URL("/api/settings/agents", engine), {
    method,
    cache: "no-store",
    headers: {
      Accept: "application/json",
      ...(method === "GET" ? {} : { "Content-Type": "application/json", "x-paws-csrf": csrf }),
    },
    ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
  });
  const data = (await response.json().catch(() => null)) as { error?: unknown } | null;
  if (!response.ok || data === null)
    throw typeof data?.error === "string"
      ? new SettingsError(data.error, response.status, true)
      : new SettingsError(`Request failed (${response.status}).`, response.status, false);
  return data as T;
}

export class SettingsError extends Error {
  constructor(
    message: string,
    status: number,
    readonly fromServer: boolean,
  ) {
    super(message, { cause: status });
  }
}

export function loadDetail(error: unknown): string {
  return error instanceof SettingsError && error.fromServer ? error.message : "";
}

export function loadFailed(resource: string, retry: string, detail: string): string {
  return errorBanner(`Couldn't load ${resource}.`, detail, retry);
}

type PresetRow = { name: string; preset: AgentPreset };

type SettingsView = {
  pendingAgent?: string;
  // Why: An unsaved pick counts against the choice that was shown when it was made, not a later one.
  pickedOn?: Choice | undefined;
  presetEdits?: boolean;
  presetRows?: PresetRow[];
  data: AgentSettings | null;
  busy: string | null;
  error: string | null;
  saved: boolean;
  warnings?: string[];
  denied?: boolean;
  agents?: InstalledAgent[] | null;
  catalogs?: AgentModelCatalog[];
  catalogError?: string | null;
};

export function renderAgentSettings(view: SettingsView): string {
  if (view.denied)
    return '<p class="settings-empty">Only workspace admins can view and change agent settings.</p>';
  if (!view.data)
    return view.error === null
      ? '<p class="settings-empty" role="status">Loading agent settings…</p>'
      : loadFailed("agent settings", 'data-settings="reload"', view.error);
  const rows = presetRows(view);
  const choice = view.data.workspaceChoice;
  return `${view.catalogError ? loadFailed("model choices", 'data-settings="models"', "") : ""}<form id="agent-settings-form">
    <fieldset class="settings-agents" ${view.busy ? "disabled" : ""}>
      ${view.data?.retiredAgent ? '<p class="ds-hint">Grok is no longer supported. Paws uses defaults for affected settings. Save to clear this notice.</p>' : ""}
    ${settingsSection(choice ? "Workspace defaults" : "Global defaults")}${(Object.keys(DEFAULTS) as DefaultRole[]).map((role) => defaultRow(view, role)).join("")}
      ${settingsSection("Routing presets")}${settingsRow(
        {
          label: "Presets",
          hint: "A routing rule in a repository's .agents/paws.yaml names a preset to run matching changes with it. Linear label presets do not apply to GitHub issues.",
        },
        `${view.agents === null ? '<p role="alert">The installed agents could not be loaded. Reload to choose another agent.</p>' : ""}${view.agents?.length === 0 && !choice ? addAgentNotice(true) : ""}${rows.length ? "" : '<p class="settings-empty">No presets yet.</p>'}<button class="btn compact" id="add-preset" type="button" data-settings="add-preset">Add preset</button>`,
      )}${rows.map((row, index) => presetFold(view, row, index)).join("")}
    </fieldset></form>`;
}

const LABELS: Record<AgentRole, string> = { implementer: "Implementer", reviewer: "Reviewer" };

function presetRows(view: SettingsView): PresetRow[] {
  return (
    view.presetRows ??
    Object.entries(view.data?.presets ?? {}).map(([name, preset]) => ({ name, preset }))
  );
}

function agentSaveBar(view: SettingsView): SaveBarState | null {
  if (!view.data) return null;
  const marked = presetRows(view).some((row) => rowError(view.error, row));
  return {
    busy: view.busy,
    error:
      view.error && marked ? "Agent settings were not saved. Fix the marked preset." : view.error,
    saved: view.saved ? "Agent settings saved. New work will use these profiles." : null,
  };
}

function code(text: string, attributes = ""): string {
  return `<code${attributes}>${esc(text)}</code>`;
}

/* Why: Where a default comes from. The Paws host's environment sets it, so the page only shows it. */
function defaultSource(view: SettingsView, role: DefaultRole): string {
  const profile = view.data!.defaults[role];
  const { variable, empty } = DEFAULTS[role];
  if (!profile && empty) return `Set ${code(variable)} on the Paws host to choose one.`;
  const all = (profile?.source?.variable ?? variable).replace(/_AGENT$/, "_*");
  if (empty) return `Set by ${code(all)} on the Paws host.`;
  const { sources = {} } = view.data!.defaults[role as AgentRole];
  const set = PROFILE_FIELDS.filter((field) => sources[field]?.source === "environment");
  if (set.length === 0) return `Set ${code(all)} on the Paws host to change it.`;
  const names =
    set.length === PROFILE_FIELDS.length
      ? code(all)
      : set
          .map((field) => code(sources[field]!.variable, ` data-env-source="${field}"`))
          .join(" and ");
  return `Set by ${names} on the Paws host.`;
}

type Choice = NonNullable<AgentSettings["workspaceChoice"]>;

function configurationProblem(choice: Choice) {
  return choice.reason?.startsWith("The installed plugin") ? choice.reason : null;
}

function implementation(choice: Choice): [string, ...string[]] {
  const { selected, agents } = choice;
  if (configurationProblem(choice))
    return [selected ? agentName([], selected.agent) : "Coding agent", "Unavailable"];
  if (!selected) return [agents.length ? "Choose a coding agent" : "Add a coding agent"];
  const provider = agents.find(({ id }) => id === selected.agent);
  if (!provider) return [agentName([], selected.agent), "Not installed"];
  return [
    provider.label,
    selected.model ?? "Agent default model",
    selected.effort ? selected.effort + " effort" : "Agent default effort",
  ];
}

function workspaceImplementer(choice: Choice, pending?: string) {
  const { selected, agents } = choice;
  const problem = configurationProblem(choice);
  const current = pending ?? selected?.agent;
  const installed = agents.some(({ id }) => id === current);
  const empty = installed
    ? ""
    : `<option value="" disabled selected>${current ? esc(agentName([], current)) + (problem ? " (unavailable)" : " (not installed)") : "Choose a coding agent"}</option>`;
  const options = agents
    .map(
      ({ id, label }) =>
        `<option value="${esc(id)}"${id === current ? " selected" : ""}>${esc(label)}</option>`,
    )
    .join("");
  const prompt =
    !agents.length && !problem
      ? contextLink("Add a coding agent", { view: "workspace", page: "plugins" })
      : "";
  const select =
    agents.length || current
      ? `<select id="workspace-implementer" data-saved-value="${esc(agents.find((a) => a.id === selected?.agent)?.id ?? "")}" name="workspace-implementer" aria-describedby="workspace-implementer-hint" ${agents.length ? "" : "disabled"}>${empty}${options}</select>`
      : "";
  const hint =
    problem ??
    (!agents.length
      ? "New work waits until a coding agent is installed."
      : !installed && current
        ? "Waiting work still needs this agent. Choose a replacement for new work."
        : "New work uses this agent unless the repository chooses another.");
  return `<div data-default="implementer">${settingsRow({ label: "Implementer", controlId: select ? "workspace-implementer" : undefined, hint }, select + prompt)}</div>`;
}

function defaultRow(view: SettingsView, role: DefaultRole): string {
  const choice = view.data?.workspaceChoice;
  if (role === "implementer" && choice) return workspaceImplementer(choice, view.pendingAgent);
  const { label, hint, empty } = DEFAULTS[role];
  const profile = view.data!.defaults[role];
  const id = `default-${role}`;
  const problems = role === "reviewer" ? settingsProblems(view.data!) : [];
  const warnings = role === "reviewer" && view.saved ? (view.warnings ?? []) : [];
  if (role === "reviewer" && choice && profile) {
    const current = view.pendingAgent ?? choice.selected?.agent;
    const model = current === choice.selected?.agent ? choice.selected?.model : null;
    if (current === profile.agent && model === profile.model)
      problems.push(
        "Independent review needs a different agent or model. Check your reviewer settings.",
      );
  }
  const fields =
    profile && role !== "reviewerFallback"
      ? `<div data-design-primitive><div class="ws-profile">${profileParts(profile, view)
          .map((value, index) => {
            const fieldLabel = ["Agent", "Model", "Effort"][index]!;
            const field = index === 0 ? id : id + "-" + fieldLabel.toLowerCase();
            return `<div><label for="${field}">${fieldLabel}</label><input id="${field}" type="text" readonly value="${esc(value)}" aria-describedby="${id}-hint ${id}-source"></div>`;
          })
          .join("")}</div></div>`
      : `<input id="${id}" type="text" readonly value="${esc(profile ? profileSummary(profile, view) : empty)}" aria-describedby="${id}-hint ${id}-source">`;
  return `<div data-default="${role}">${settingsRow(
    { label, controlId: id, hint },
    `${fields}<p class="ds-hint" id="${id}-source">${defaultSource(view, role)}</p>${problems.map((problem) => `<p class="settings-agents-error" role="alert">${esc(problem)}</p>`).join("")}${
      warnings.length
        ? `<div class="settings-agents-warning" role="alert">${settingsStatus("attention", `${warnings.join(" ")} Closeout's review waits until a runner signs in to this agent.`)}</div>`
        : ""
    }`,
  )}</div>`;
}

function presetFold(view: SettingsView, row: PresetRow, index: number): string {
  const key = `preset-${index}`;
  const error = rowError(view.error, row);
  const message = (field: PresetField) =>
    error?.field === field
      ? `<p id="${key}-error" class="settings-agents-error" role="alert" tabindex="-1">${esc(error.text)}</p>`
      : "";
  const roleRow = (role: AgentRole, hint: string) =>
    settingsRow(
      { label: LABELS[role], hint },
      `<div class="settings-agents-profile" role="group" aria-label="${LABELS[role]}">${profileFields(`${key}-${role}`, row.preset[role], view)}</div>${role === "reviewer" ? message("reviewer") : ""}`,
    );
  return `<section data-preset-row="${index}">${settingsFold(
    {
      id: `${key}-editor`,
      open: error !== null,
      label: row.name || "New preset",
      value: ROLES.map((role) => `${LABELS[role]}: ${profileSummary(row.preset[role], view)}`).join(
        "\n",
      ),
    },
    `${settingsRow(
      {
        label: "Name",
        controlId: `${key}-name`,
        hint: "1 to 40 letters, digits, spaces, dots, underscores or hyphens.",
      },
      `<input id="${key}-name" name="${key}-name" value="${esc(row.name)}" autocapitalize="none" spellcheck="false" ${error?.field === "name" ? `aria-invalid="true" aria-describedby="${key}-name-hint ${key}-error"` : `aria-describedby="${key}-name-hint"`}>${message("name")}`,
    )}${roleRow("implementer", "Works on the changes a routing rule sends to this preset.")}${roleRow("reviewer", "Needs a different agent or model than the implementer.")}${settingsRow(
      {
        label: "Remove",
        hint: "A routing rule that still names this preset has no effect.",
      },
      `<button class="btn compact" id="${key}-remove" type="button" data-settings="remove-preset" data-index="${index}">Remove preset<span class="sr-only"> ${esc(row.name)}</span></button>`,
    )}`,
  )}</section>`;
}

type Known = Pick<SettingsView, "agents" | "catalogs">;

function shownAgent(id: string, { agents }: Known): string {
  const missing = agents && !agents.some((agent) => agent.id === id);
  return agentName(agents ?? [], id) + (missing ? " (not installed)" : "");
}

function profileSummary(profile: AgentProfile, known: Known): string {
  return profileParts(profile, known).join(" · ");
}
function profileParts(profile: AgentProfile, known: Known) {
  const { catalogs = [] } = known;
  const catalog = catalogs.find((value) => value.agent === profile.agent);
  const selected = catalog?.models.find((model) => model.id === profile.model);
  const efforts = (profile.model === null ? catalog?.efforts : selected?.efforts) ?? [];
  const effort = efforts.find((option) => option.id === profile.effort)?.name ?? profile.effort;
  return [
    shownAgent(profile.agent, known),
    selected?.name ?? profile.model ?? "Agent default model",
    `${effort ?? "Agent default"} effort`,
  ] as const;
}

function profileFields(
  key: string,
  profile: AgentProfile,
  { agents = null, catalogs = [] }: Known,
): string {
  const catalog = catalogs.find((value) => value.agent === profile.agent);
  const selected = catalog?.models.find((model) => model.id === profile.model);
  const longContext =
    profile.agent === "claude" &&
    profile.model !== null &&
    (selected?.longContext ?? /\[1m\]$/i.test(profile.model));
  const efforts = profile.model === null ? catalog?.efforts : selected?.efforts;
  const choices = (
    field: "model" | "effort",
    value: string | null | undefined,
    options: { id: string; name: string }[] | null | undefined,
  ) => {
    const available = (options ?? []).filter(
      (option) => field !== "effort" || !["default", "auto"].includes(option.id),
    );
    if (value && !available.some((option) => option.id === value))
      available.unshift({ id: value, name: value });
    const hint = field === "model" && longContext ? ` aria-describedby="${key}-model-hint"` : "";
    return `<select id="${key}-${field}" name="${key}-${field}"${hint} ${options == null ? "disabled" : ""}><option value="" ${value ? "" : "selected"}>Agent default</option>${available.map((option) => `<option value="${esc(option.id)}" ${option.id === value ? "selected" : ""}>${esc(option.name)}</option>`).join("")}</select>`;
  };
  return `<label for="${key}-agent">Agent</label><select id="${key}-agent" name="${key}-agent">${agentOptions(agents, profile.agent, "presets")}</select>
    <label for="${key}-model">Model</label>${choices("model", profile.model, catalog?.models)}${longContext ? `<small class="ds-hint" id="${key}-model-hint">1M context uses more of your Claude usage.</small>` : ""}
    <label for="${key}-effort">Effort</label>${choices("effort", profile.effort, efforts)}${catalog && efforts == null ? '<small class="ds-hint" role="status">Loading effort choices…</small>' : ""}`;
}

function schemaIssues(error: string): { path?: unknown[] }[] | null {
  try {
    const issues = JSON.parse(error) as { path?: unknown[] }[];
    return Array.isArray(issues) ? issues : null;
  } catch {
    return null;
  }
}

type PresetField = "name" | "reviewer";

function rowError(
  error: string | null,
  row: PresetRow,
): { field: PresetField; text: string } | null {
  if (error === `Duplicate preset: ${row.name}`) return { field: "name", text: error };
  if (error?.startsWith(`Preset ${row.name}: `)) return { field: "reviewer", text: error };
  const issue = schemaIssues(error ?? "")?.find(
    ({ path }) => path?.[0] === "presets" && path[1] === row.name,
  );
  if (issue && issue.path!.length === 2)
    return {
      field: "name",
      text: "Use 1 to 40 letters, digits, spaces, dots, underscores or hyphens.",
    };
  if (issue)
    return {
      field: "reviewer",
      text: "Paws can't use this agent, model or effort. Choose another.",
    };
  const problem = presetProblem(row);
  return problem === null ? null : { field: "reviewer", text: problem };
}

function editableSettings({
  defaults: {
    implementer: _implementer,
    reviewer: _reviewer,
    reviewerFallback: _reviewerFallback,
    helper: _helper,
    ...defaults
  },
  presets,
  revision,
}: AgentSettings) {
  return { defaults, presets, revision };
}

export function createAgentSettings(
  invalidate: () => void,
  onSaved: () => void = () => {},
): {
  mount(root: HTMLElement, engine: string | null): void;
  stale(): void;
} {
  let root: HTMLElement | null = null;
  let engine: string | null = null;
  let reader = "";
  let generation = 0;
  let catalogTimer: ReturnType<typeof setTimeout> | undefined;
  let catalogFreshUntil = 0;
  let catalogLoading = false;
  let view: SettingsView = {
    data: null,
    busy: null,
    error: null,
    saved: false,
  };
  const paintBar = () => {
    if (root?.isConnected) paintSaveBar("agent", agentSaveBar(view));
  };
  const paint = (preserveEdits = true) => {
    if (!root) return;
    renderMarkup(root, renderAgentSettings(view), { preserveEdits });
    const defaults = view.data?.defaults;
    workspaceContext(
      root,
      defaults
        ? contextSection(
            "Next run",
            `<div class="ws-path">${ROLES.map((role, index) => {
              const choice = view.data?.workspaceChoice;
              const [agent, ...detail] =
                role === "implementer" && choice
                  ? implementation(choice)
                  : profileParts(defaults[role], view);
              return `<div><i>${index + 1}</i><div><small>${LABELS[role]}</small><b>${esc(agent)}</b><span>${esc(detail.join(" · "))}</span></div></div>`;
            }).join("")}</div>`,
          )
        : "",
    );
    paintBar();
  };
  const revealError = () => {
    const error = root?.isConnected
      ? root.querySelector<HTMLElement>('[data-preset-row] [role="alert"][tabindex="-1"]')
      : null;
    error?.focus({ preventScroll: true });
    error?.scrollIntoView({ block: "center" });
  };
  const draft = () => {
    if (!root || !view.data) return;
    const form = root.querySelector("form");
    if (!form) return;
    const read = (key: string, previous: AgentProfile): AgentProfile => {
      const effort = form.querySelector<HTMLSelectElement>(`[name="${key}-effort"]`)?.value.trim();
      return {
        agent: (form.querySelector<HTMLSelectElement>(`[name="${key}-agent"]`)?.value ??
          previous.agent) as AgentProfile["agent"],
        model: form.querySelector<HTMLSelectElement>(`[name="${key}-model"]`)?.value.trim() || null,
        ...(effort ? { effort } : {}),
      };
    };
    view.presetRows?.forEach((row, index) => {
      row.name =
        form.querySelector<HTMLInputElement>(`[name="preset-${index}-name"]`)?.value ?? row.name;
      for (const role of ROLES)
        row.preset[role] = read(`preset-${index}-${role}`, row.preset[role]);
    });
    view.saved = false;
    view.error = null;
  };
  const paintDraft = () => {
    const { saved, error } = view;
    draft();
    view.saved = saved;
    view.error = error;
    paint();
  };
  const scheduleCatalog = (delay: number) => {
    clearTimeout(catalogTimer);
    catalogTimer = setTimeout(() => void loadCatalog(), delay);
  };
  const loadCatalog = async () => {
    if (!engine || !root?.isConnected || catalogLoading) return;
    const remaining = catalogFreshUntil - Date.now();
    if (remaining > 0) return scheduleCatalog(remaining);
    const started = generation;
    catalogLoading = true;
    const before = JSON.stringify({ catalogs: view.catalogs, error: view.catalogError });
    try {
      const response = await fetch(new URL("/api/runners/models", engine), {
        cache: "no-store",
        headers: { Accept: "application/json" },
      });
      if (started !== generation) return;
      if (!response.ok) {
        if ([401, 403].includes(response.status)) view.catalogs = [];
        throw new Error("Model choices could not be loaded.");
      }
      const data = (await response.json()) as { catalogs: AgentModelCatalog[] };
      if (started !== generation) return;
      view.catalogs = data.catalogs;
      view.catalogError = null;
      catalogFreshUntil = Date.now() + CATALOG_TTL_MS;
    } catch (error) {
      journalCaught(error, "agent-settings.createAgentSettings.fetch", null);
      if (started !== generation) return;
      catalogFreshUntil = 0;
      view.catalogError =
        error instanceof Error ? error.message : "Model choices could not be loaded.";
    } finally {
      if (started === generation) catalogLoading = false;
    }
    if (
      !view.busy &&
      before !== JSON.stringify({ catalogs: view.catalogs, error: view.catalogError })
    )
      paintDraft();
    scheduleCatalog(view.catalogError ? 10_000 : CATALOG_TTL_MS);
  };
  const request = async (busy: string, operation: () => Promise<void>, revealFailure = false) => {
    const started = generation;
    const previous = view.data;
    view.busy = busy;
    view.error = null;
    try {
      paint();
      await operation();
    } catch (error) {
      journalCaught(error, "agent-settings.createAgentSettings.paint", null);
      if (started === generation && error instanceof SettingsError && error.cause === 403) {
        view = { data: null, busy: null, error: null, saved: false, denied: true };
      } else if (started === generation)
        view.error = error instanceof Error ? error.message : "Could not update agent settings.";
    } finally {
      if (started === generation) {
        view.busy = null;
        paint(view.data === previous);
        invalidate();
        if (revealFailure && view.error) revealError();
      }
    }
  };
  const load = () =>
    request("Loading agent settings…", async () => {
      const started = generation;
      let data: AgentSettings;
      try {
        const [settings, installed] = await Promise.all([
          settingsRequest<AgentSettings>(engine!, "GET"),
          loadAgents(engine!),
        ]);
        data = settings;
        if (started === generation) view.agents = installed?.agents ?? view.agents ?? null;
      } catch (error) {
        journalCaught(error, "agent-settings.createAgentSettings.settingsRequest", null);
        if (started !== generation) return;
        const denied = error instanceof Error && error.cause === 403;
        view.denied = denied;
        view.data = null;
        view.error = denied ? null : loadDetail(error);
        return;
      }
      if (started !== generation) return;
      view.denied = false;
      view.data = data;
      view.pendingAgent = undefined;
      view.presetEdits = false;
      view.presetRows = Object.entries(data.presets ?? {}).map(([name, preset]) => ({
        name,
        preset,
      }));
      view.saved = false;
    });
  const refresh = (shown: HTMLElement) => {
    const { data } = view;
    return refreshAgents(engine!, shown, view.agents, async (agents) => {
      // Why: The implementer's choices come with the settings, so both change together.
      const fresh = await settingsRequest<AgentSettings>(engine!, "GET").catch((error) => {
        journalCaught(error, "agent-settings.createAgentSettings.refresh", null);
        return null;
      });
      if (!fresh || !data || root !== shown || view.data !== data || view.busy) return;
      const { pendingAgent, pickedOn } = view;
      const picked =
        pendingAgent && pendingAgent !== pickedOn?.selected?.agent ? pickedOn : undefined;
      if (!picked) view.pendingAgent = undefined;
      view.agents = agents;
      const choice = fresh.workspaceChoice;
      // Invariant: An unsaved choice never overwrites a newer saved one. The old revision makes the server refuse it.
      data.workspaceChoice =
        picked && choice && choice.selected?.agent !== picked.selected?.agent
          ? { ...choice, revision: picked.revision }
          : choice;
      paintDraft();
    });
  };
  const click = (event: Event) => {
    const button = (event.target as Element).closest<HTMLButtonElement>("[data-settings]");
    if (!button || view.busy || !engine) return;
    const action = button.dataset.settings;
    if (action === "models") {
      void loadCatalog();
      return;
    }
    if (action === "reload") {
      void load();
      return;
    }
    draft();
    if (action === "add-preset" || action === "remove-preset") view.presetEdits = true;
    if (action === "add-preset" && view.data) {
      view.presetRows ??= [];
      const { implementer, reviewer } = view.data.defaults;
      view.presetRows.push({
        name: "",
        preset: { implementer: { ...implementer }, reviewer: { ...reviewer } },
      });
      paint();
      const last = view.presetRows.length - 1;
      const editor = root?.querySelector<HTMLDetailsElement>(`#preset-${last}-editor`);
      if (editor) editor.open = true;
      root?.querySelector<HTMLInputElement>(`#preset-${last}-name`)?.focus();
    }
    if (action === "remove-preset") {
      view.presetRows?.splice(Number(button.dataset.index), 1);
      for (const editor of root?.querySelectorAll<HTMLDetailsElement>(
        "[data-preset-row] details",
      ) ?? [])
        editor.open = false;
      paint();
      root?.querySelector<HTMLElement>("#add-preset")?.focus();
    }
  };
  const submit = (event: Event) => {
    event.preventDefault();
    if (view.busy || !view.data || !engine) return;
    draft();
    const rows = view.presetRows ?? [];
    const choice = view.data.workspaceChoice;
    const agent = view.pendingAgent;
    const [problem] = settingsProblems(view.data);
    if (problem || rows.some(presetProblem)) {
      view.error = problem ?? "Agent settings were not saved. Fix the marked preset.";
      paint();
      revealError();
      return;
    }
    const names = new Set<string>();
    for (const row of rows) {
      if (names.has(row.name)) {
        view.error = `Duplicate preset: ${row.name}`;
        paint();
        revealError();
        return;
      }
      names.add(row.name);
    }
    view.data!.presets = Object.fromEntries(rows.map(({ name, preset }) => [name, preset]));
    const started = generation;
    void request(
      "Saving agent settings…",
      async () => {
        let choiceSaved = false;
        if (choice && agent && agent !== choice.selected?.agent) {
          const site = engine!;
          const changed = await settingsRequest(
            site,
            "PUT",
            { workspaceChoice: { agent, revision: choice.revision } },
            readCsrfToken(document),
          ).then(
            () => true,
            (error: unknown) => {
              if (error instanceof SettingsError && error.cause === 409) return false;
              throw error;
            },
          );
          if (started !== generation) return;
          const fresh = await settingsRequest<AgentSettings>(site, "GET");
          if (started !== generation) return;
          view.data = { ...view.data!, workspaceChoice: fresh.workspaceChoice };
          view.pendingAgent = undefined;
          if (!changed || fresh.workspaceChoice?.selected?.agent !== agent)
            throw new Error("Agent settings changed. Check the current choice and try again.");
          choiceSaved = true;
          if (!view.presetEdits) {
            view.saved = true;
            onSaved();
            return;
          }
        }
        const data = await settingsRequest<AgentSettings & { warnings?: string[] }>(
          engine!,
          "PUT",
          editableSettings(view.data!),
          readCsrfToken(document),
        ).catch(async (error: unknown) => {
          if (error instanceof SettingsError && error.cause === 409) {
            const fresh = await settingsRequest<AgentSettings>(engine!, "GET").catch(() => null);
            if (fresh && "defaults" in fresh && started === generation) {
              view.data = fresh;
              view.pendingAgent = undefined;
              view.presetEdits = false;
              view.presetRows = Object.entries(fresh.presets ?? {}).map(([name, preset]) => ({
                name,
                preset,
              }));
            }
          }
          if (choiceSaved && !(error instanceof SettingsError && error.cause === 403)) {
            throw new Error(
              "Implementer saved. Could not save routing presets. " + loadDetail(error),
            );
          }
          throw error;
        });
        if (started !== generation) return;
        const { warnings, ...settings } = data;
        view.data = {
          ...settings,
          workspaceChoice: settings.workspaceChoice ?? view.data?.workspaceChoice,
        };
        view.pendingAgent = undefined;
        view.presetEdits = false;
        view.presetRows = Object.entries(settings.presets ?? {}).map(([name, preset]) => ({
          name,
          preset,
        }));
        view.warnings = warnings;
        view.saved = true;
        onSaved();
      },
      true,
    );
  };
  const change = (event: Event) => {
    if (view.busy) return;
    const target = event.target as HTMLInputElement | HTMLSelectElement;
    if (
      event.type === "input" &&
      (target instanceof HTMLSelectElement || target.type === "checkbox")
    )
      return;
    draft();
    const name = target.name;
    if (name === "workspace-implementer") {
      view.pendingAgent = target.value;
      view.pickedOn = view.data?.workspaceChoice;
    }
    if (name.startsWith("preset-")) view.presetEdits = true;
    if (name.endsWith("-agent") || name.endsWith("-model")) {
      const key = name.replace(/-(agent|model)$/, "");
      const [, index, role] = key.split("-") as [string, string, AgentRole];
      const profile = view.presetRows?.[Number(index)]?.preset[role];
      if (profile) {
        delete profile.effort;
        if (name.endsWith("-agent")) profile.model = null;
      }
      const effort = root?.querySelector<HTMLSelectElement>(`[name="${key}-effort"]`);
      if (effort) effort.value = "";
    }
    if (target instanceof HTMLInputElement && target.type !== "checkbox") {
      paintBar();
      return;
    }
    paint();
    if (!name) return;
    requestAnimationFrame(() => {
      const field = root?.querySelector<HTMLElement>(`[name="${name}"]`);
      field?.focus();
    });
  };
  const reset = (event: Event) => {
    event.preventDefault();
    if (!view.busy && engine) void load();
  };
  return {
    stale() {
      if (!view.busy) view.data = null;
    },
    mount(next, nextEngine) {
      const nextReader = workspaceReader();
      if (root === next && engine === nextEngine && reader === nextReader) return;
      clearTimeout(catalogTimer);
      root?.removeEventListener("click", click);
      root?.removeEventListener("submit", submit);
      root?.removeEventListener("reset", reset);
      root?.removeEventListener("change", change);
      root?.removeEventListener("input", change);
      const sourceChanged = engine !== nextEngine || reader !== nextReader;
      reader = nextReader;
      root = next;
      engine = nextEngine;
      if (sourceChanged) {
        generation += 1;
        catalogFreshUntil = 0;
        catalogLoading = false;
        view = { data: null, busy: null, error: null, saved: false };
      }
      root.addEventListener("click", click);
      root.addEventListener("submit", submit);
      root.addEventListener("reset", reset);
      root.addEventListener("change", change);
      root.addEventListener("input", change);
      if (!engine) {
        view.error = "Connect to your Paws dashboard to edit agent settings.";
        paint();
        const button = root.querySelector<HTMLButtonElement>('[data-settings="reload"]');
        if (button) {
          button.removeAttribute("data-settings");
          button.dataset.action = "source";
          button.textContent = "Connect engine";
        }
      } else {
        if (!view.data && !view.busy && !view.denied) void load();
        else {
          paint();
          if (view.data) void refresh(next);
        }
        void loadCatalog();
      }
    },
  };
}
