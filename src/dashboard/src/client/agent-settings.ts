import { journalCaught } from "../journal";
import { renderMarkup } from "./theme";
import type {
  AgentModelCatalog,
  AgentPreset,
  AgentProfile,
  AgentRole,
  AgentSettings,
} from "../agent-settings";
import { esc } from "./format";
import { environmentHint } from "./env-source";
import { readCsrfToken } from "./csrf";
import { workspaceReader } from "./workspace";

const ROLES: AgentRole[] = ["implementer", "reviewer"];
const OPTIONAL_DEFAULTS = {
  reviewerFallback: {
    label: "Reviewer fallback",
    empty: "None",
    help: "Reviews use this agent when the reviewer is unavailable, for example at its usage limit.",
  },
  helper: {
    label: "Helper",
    empty: "Same as implementer",
    help: "Short tasks before work starts: understanding the request and choosing the repository.",
  },
};
type OptionalDefault = keyof typeof OPTIONAL_DEFAULTS;
const OPTIONAL_ROLES = Object.keys(OPTIONAL_DEFAULTS) as OptionalDefault[];
const AGENTS = { claude: "Claude Code", codex: "Codex", grok: "Grok", opencode: "OpenCode" };
const AGENT_NAMES = Object.keys(AGENTS) as AgentProfile["agent"][];
const FAILOVER_CONTEXT_OPTIONS = [
  [
    "note",
    "Recovery note only",
    "The new agent starts fresh with a short note: why the last attempt stopped, the work-in-progress commit and the latest checks. About 2k tokens.",
  ],
  [
    "recent",
    "Note and the latest work",
    "Adds the newest part of the earlier conversation. About 5k tokens.",
  ],
  ["full", "Full conversation", "Adds the earlier conversation, up to about 50k tokens."],
] as const;

function failoverContextRow(
  context: AgentSettings["failoverContext"] = "note",
  readOnly = false,
): string {
  const [, selected, description] =
    FAILOVER_CONTEXT_OPTIONS.find(([value]) => value === context) ?? FAILOVER_CONTEXT_OPTIONS[0];
  return `<section class="ds-setting">
    <div><span id="failover-context-label">When work moves to another agent</span></div>
    ${
      readOnly
        ? `<div><span>${selected}</span><p class="ds-hint">${description}</p></div>`
        : `<div class="col" role="radiogroup" aria-labelledby="failover-context-label">${FAILOVER_CONTEXT_OPTIONS.map(
            ([value, label, hint]) => `<label class="ds-choice">
        <input id="failover-context-${value}" type="radio" name="failoverContext" value="${value}" aria-label="${label}" aria-describedby="failover-context-${value}-hint" ${value === context ? "checked" : ""}>
        <span class="ds-choice-mark ds-choice-radio" aria-hidden="true"></span>
        <span class="min-w-0 flex-1"><span class="text-[length:var(--t-body)] font-medium">${label}</span><span id="failover-context-${value}-hint" class="ds-hint">${hint}</span></span>
      </label>`,
          ).join("")}</div>`
    }
  </section>`;
}

const sameProfiles = ({ implementer, reviewer }: AgentPreset) =>
  implementer.agent === reviewer.agent && implementer.model === reviewer.model;

export function settingsProblems(settings: AgentSettings): string[] {
  const { defaults } = settings;
  const problems: string[] = [];
  if (sameProfiles(defaults))
    problems.push("Implementer and reviewer must use different agents or different models");
  if (defaults.reviewerFallback?.agent === defaults.reviewer.agent)
    problems.push("The reviewer fallback must use a different agent than the reviewer");
  return problems;
}

function presetProblem(row: PresetRow): string | null {
  return sameProfiles(row.preset)
    ? "Choose a different reviewer agent or model for independent review."
    : null;
}

function clearAccounts(settings: AgentSettings, role: string): void {
  const owner = settings.defaults;
  if (!owner.accounts) return;
  const lists: Record<string, unknown> = { ...owner.accounts };
  delete lists[role];
  if (Object.keys(lists).length) owner.accounts = lists as typeof owner.accounts;
  else delete owner.accounts;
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
  return `<div class="settings-load" role="alert"><span>Couldn't load ${esc(resource)}.${detail ? ` ${esc(detail)}` : ""}</span><button class="btn" type="button" ${retry}>Retry</button></div>`;
}

export function aboutDisclosure(id: string, name: string, body: string): string {
  return `<details id="${id}"><summary>${esc(name)}</summary><p class="sub">${body}</p></details>`;
}

export function valueRow(id: string, label: string, value: string, body: string, open = false) {
  return `<details id="${id}" class="border-t border-border"${open ? " open" : ""}><summary class="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 pt-3 mb-0"><span>${label}</span><span class="font-normal" data-value>${value}</span></summary><div class="col pt-3">${body}</div></details>`;
}

type PresetRow = { name: string; preset: AgentPreset };

type SettingsView = {
  memberContext?: NonNullable<AgentSettings["failoverContext"]>;
  presetRows?: PresetRow[];
  data: AgentSettings | null;
  busy: string | null;
  error: string | null;
  saved: boolean;
  warnings?: string[];
  denied?: boolean;
  catalogs?: AgentModelCatalog[];
  catalogError?: string | null;
};

function allowlistError(error: string | null): string | null {
  return error &&
    /^The (implementer|reviewer|reviewerFallback) default is not allowed for this workspace$/.test(
      error,
    )
    ? error
    : null;
}

function allowlistSection(view: SettingsView): string {
  const heading =
    '<h2 id="agent-allowlist-title" class="ds-settings-section">Allowed agents and models</h2>';
  if (view.memberContext)
    return `<section aria-labelledby="agent-allowlist-title">${heading}<p class="sub">Workspace admins can view and edit this policy.</p></section>`;
  const allowed = view.data?.allowed;
  const error = allowlistError(view.error);
  const choice = (attributes: string, label: string, kind = "checkbox") =>
    `<label class="ds-choice"><input type="checkbox" ${attributes}><span class="ds-choice-mark ds-choice-${kind}" aria-hidden="true"></span><span>${esc(label)}</span></label>`;
  const rows = AGENT_NAMES.map((agent) => {
    const key = `allowed-${agent}`;
    const enabled = allowed?.agents?.includes(agent) ?? true;
    const selected = allowed?.models?.[agent];
    const catalog = view.catalogs?.find((value) => value.agent === agent)?.models ?? [];
    const choices = [
      ...catalog,
      ...(selected ?? [])
        .filter((id) => !catalog.some((model) => model.id === id))
        .map((id) => ({ id, name: `${id} (not reported by runners)` })),
    ];
    const disabled = enabled ? "" : "disabled";
    return `<div class="ds-setting" role="group" aria-labelledby="${key}-label">
      <div><span id="${key}-label">${AGENTS[agent]}</span></div>
      <div class="ds-controls">
        ${choice(`id="${key}" name="${key}" role="switch" ${enabled ? "checked" : ""}`, "Allowed", "toggle")}
        ${choice(`id="${key}-all" name="${key}-all" ${selected === undefined ? "checked" : ""} ${disabled || (!choices.length && !selected ? "disabled" : "")}`, "All models")}
        ${enabled && !choices.length ? '<p class="ds-hint">No models reported by runners.</p>' : ""}
        ${
          selected === undefined || !enabled
            ? ""
            : choices
                .map(({ id, name }) =>
                  choice(
                    `id="${key}-pick-${esc(encodeURIComponent(id))}" data-allowed-model="${agent}" value="${esc(id)}" ${selected.includes(id) ? "checked" : ""}`,
                    name,
                  ),
                )
                .join("")
        }
      </div>
    </div>`;
  }).join("");
  return `<section id="agent-allowlist" aria-labelledby="agent-allowlist-title">${heading}
    ${error ? `<p class="settings-message err" role="alert" tabindex="-1">${esc(error)}</p>` : ""}
    ${rows}
  </section>`;
}

export function renderAgentSettings(view: SettingsView): string {
  if (view.denied) return "";
  if (view.memberContext)
    return `${failoverContextRow(view.memberContext, true)}${allowlistSection(view)}`;
  if (!view.data)
    return view.error === null
      ? '<p class="sub" role="status">Loading agent settings…</p>'
      : loadFailed("agent settings", 'data-settings="reload"', view.error);
  const problems = settingsProblems(view.data);
  const rows =
    view.presetRows ??
    Object.entries(view.data.presets ?? {}).map(([name, preset]) => ({ name, preset }));
  const blocked = problems.length > 0 || rows.some((row) => presetProblem(row));
  const feedback =
    view.error || problems.length
      ? (view.error ? [view.error] : problems)
          .map(
            (error) =>
              `<p class="settings-message err" role="alert" tabindex="-1">${esc(error)}</p>`,
          )
          .join("")
      : view.saved
        ? `<p class="settings-message" role="status">Agent settings saved. New work will use these profiles.</p>${view.warnings?.length ? `<p class="settings-message err" role="alert">${view.warnings.map(esc).join("<br>")} Closeout's review waits until a runner signs in to this agent.</p>` : ""}`
        : "";
  const defaultsError = (role: AgentRole | OptionalDefault) =>
    [view.error, ...problems].filter((error) => defaultErrorAt(error, role)).join(". ");
  return `${view.catalogError ? loadFailed("model choices", 'data-settings="models"', "") : ""}<form id="agent-settings-form"><div id="settings-feedback">${feedback}</div>
    <fieldset class="settings-fields" ${view.busy ? "disabled" : ""}>
      <section class="settings-section"><div class="settings-label"><h2>Global defaults</h2><p class="sub">Used by every issue without a preset label.</p></div><div class="settings-roles">${ROLES.map(
        (role) => {
          const { agent, model, effort, source, sources = {} } = view.data!.defaults[role];
          const summary = `${agent} · ${model ?? "Agent default model"} · ${effort ?? "Agent default effort"}`;
          const variable = source?.variable.replace(/_AGENT$/, "_*");
          const fromEnvironment = (["agent", "model", "effort"] as const).filter(
            (field) => sources[field]?.source === "environment",
          );
          const hint = fromEnvironment.length
            ? `<dl class="m-0">${fromEnvironment.map((field) => `<div class="mt-2" data-env-source="${field}"><dt class="text-sm text-muted-foreground">${FIELD_LABELS[field]}</dt><dd class="m-0 text-sm">${esc(view.data!.defaults[role][field] ?? "")}${environmentHint(sources[field]!.variable)}</dd></div>`).join("")}</dl><p class="ds-hint">A repository's <code>.agents/paws.yaml</code> can override it.</p>`
            : variable
              ? `<p class="ds-hint">Set by <code>${esc(variable)}</code> on the Paws host. A repository's <code>.agents/paws.yaml</code> can override it.</p>`
              : "";
          return `<div class="row"><div><h3>${LABELS[role]}</h3><p>${esc(summary)}</p>${hint}</div></div>`;
        },
      ).join(
        "",
      )}${OPTIONAL_ROLES.map((role) => optionalDefaultRow(view, role, defaultsError(role))).join("")}</div></section>
      ${failoverContextRow(view.data.failoverContext)}
      <section class="settings-section"><div class="settings-label"><h2>Label presets</h2><p class="sub">Add a Linear label with a preset's name to run that issue with the preset from its next run.</p></div><div class="col">
      ${rows
        .map((row, index) => {
          const key = `preset-${index}`;
          const error = presetError(view.error, row.name) ?? presetProblem(row);
          return `<section class="settings-project" data-preset-row="${index}"><div class="row"><div><p><strong>${row.name ? esc(row.name) : "New preset"}</strong></p>${ROLES.map((role) => `<p class="sub">${LABELS[role]}: ${esc(profileSummary(row.preset[role], view.catalogs))}</p>`).join("")}</div><details id="${key}-editor" ${error ? "open" : ""}><summary>Edit<span class="sr-only"> ${esc(row.name || "new preset")}</span></summary><div class="col"><div class="settings-field"><label for="${key}-name">Name</label><input id="${key}-name" name="${key}-name" value="${esc(row.name)}" autocapitalize="none" spellcheck="false" ${error ? `aria-invalid="true" aria-describedby="${key}-error"` : ""}></div>
        ${ROLES.map((role) => `<div class="settings-profile"><div class="settings-role"><h3>${LABELS[role]}</h3></div>${profileFields(`${key}-${role}`, row.preset[role], view.catalogs)}</div>`).join("")}
        ${error ? `<p id="${key}-error" class="settings-message err" role="alert" tabindex="-1">${esc(error)}</p>` : ""}
        <button class="btn" type="button" data-settings="remove-preset" data-index="${index}">Remove preset</button></div></details></div></section>`;
        })
        .join("")}
      <button class="btn" type="button" data-settings="add-preset">Add preset</button></div></section>
      ${allowlistSection(view)}
      <div class="settings-actions"><button class="btn primary" type="submit" ${blocked ? "disabled" : ""}>Save settings</button><button class="btn" type="button" data-settings="reload">Discard changes</button></div>
    </fieldset>${view.busy ? `<p class="settings-message" role="status">${esc(view.busy)}</p>` : ""}</form>`;
}

const LABELS: Record<AgentRole, string> = { implementer: "Implementer", reviewer: "Reviewer" };
const FIELD_LABELS = { agent: "Agent", model: "Model", effort: "Effort" };

function optionalDefaultRow(view: SettingsView, role: OptionalDefault, error: string): string {
  const key = `defaults-${role}`;
  const { label, empty, help } = OPTIONAL_DEFAULTS[role];
  const profile = view.data!.defaults[role];
  return `<div class="row"><h3>${label}</h3><p class="sub">${esc(profile ? profileSummary(profile, view.catalogs) : empty)}</p><p class="sub">${help}</p><details id="${key}-editor" ${error ? "open" : ""}><summary>Edit ${label.toLowerCase()}</summary>${profileFields(key, profile, view.catalogs, { empty, error })}</details></div>`;
}

function profileSummary(profile: AgentProfile, catalogs: AgentModelCatalog[] = []): string {
  const catalog = catalogs.find((value) => value.agent === profile.agent);
  const selected = catalog?.models.find((model) => model.id === profile.model);
  const efforts = (profile.model === null ? catalog?.efforts : selected?.efforts) ?? [];
  const effort = efforts.find((option) => option.id === profile.effort)?.name ?? profile.effort;
  return [
    AGENTS[profile.agent] ?? profile.agent,
    selected?.name ?? profile.model ?? "Agent default model",
    `${effort ?? "Agent default"} effort`,
    ...(profile.fast && (!catalog || selected?.fast) ? ["Fast mode"] : []),
  ].join(" · ");
}

function profileFields(
  key: string,
  profile: AgentProfile | undefined,
  catalogs: AgentModelCatalog[] = [],
  { empty, error }: { empty?: string; error?: string } = {},
): string {
  const catalog = catalogs.find((value) => value.agent === profile?.agent);
  const selected = catalog?.models.find((model) => model.id === profile?.model);
  const longContext =
    profile?.agent === "claude" &&
    profile.model !== null &&
    (selected?.longContext ?? /\[1m\]$/i.test(profile.model));
  const efforts = profile?.model === null ? catalog?.efforts : selected?.efforts;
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
  return `${error ? `<p id="${key}-error" class="settings-message err" role="alert" tabindex="-1">${esc(error)}</p>` : ""}<div class="settings-controls"><div class="settings-field"><label for="${key}-agent">Agent</label><select id="${key}-agent" name="${key}-agent"${error ? ` aria-invalid="true" aria-describedby="${key}-error"` : ""}>${empty ? `<option value="" ${profile ? "" : "selected"}>${empty}</option>` : ""}${Object.entries(
    AGENTS,
  )
    .map(
      ([id, name]) =>
        `<option value="${id}" ${id === profile?.agent ? "selected" : ""}>${name}</option>`,
    )
    .join("")}</select></div>${
    profile
      ? `
    <div class="settings-field"><label for="${key}-model">Model</label>${choices("model", profile.model, catalog?.models)}${longContext ? `<small class="sub" id="${key}-model-hint">1M context uses more of your Claude usage.</small>` : ""}</div>
    <div class="settings-field"><label for="${key}-effort">Effort</label>${choices("effort", profile.effort, efforts)}${catalog && efforts == null ? '<small class="sub" role="status">Loading effort choices…</small>' : ""}</div>${selected?.fast ? `<div class="settings-field"><label class="settings-inherit"><input type="checkbox" id="${key}-fast" name="${key}-fast" aria-describedby="${key}-fast-hint" ${profile.fast ? "checked" : ""}>Fast mode</label><small class="sub" id="${key}-fast-hint">Fast applies to agent turns; Paws' short helper turns always run without it.</small></div>` : profile.fast ? `<small class="sub">Fast mode isn't available for this model</small>` : ""}`
      : ""
  }</div>`;
}

function defaultErrorAt(error: string | null, role: AgentRole | OptionalDefault): boolean {
  if (!error || /^(?:Preset |Duplicate preset:)/.test(error)) return false;
  const issues = schemaIssues(error);
  if (issues)
    return issues.some((issue) => issue.path?.[0] === "defaults" && issue.path[1] === role);
  return (
    error
      .match(/\b(?:reviewer\s+fallback|reviewerFallback|implementer|reviewer|helper)\b/gi)
      ?.some((name) => name.replace(/\s+/g, "").toLowerCase() === role.toLowerCase()) ?? false
  );
}

function schemaIssues(error: string): { path?: unknown[] }[] | null {
  try {
    const issues = JSON.parse(error) as { path?: unknown[] }[];
    return Array.isArray(issues) ? issues : null;
  } catch {
    return null;
  }
}

function presetError(error: string | null, name: string): string | null {
  if (!error) return null;
  if (error === `Duplicate preset: ${name}` || error.startsWith(`Preset ${name}: `)) return error;
  return schemaIssues(error)?.some(
    (issue) => issue.path?.[0] === "presets" && issue.path[1] === name,
  )
    ? error
    : null;
}

function editableSettings({
  defaults: { implementer: _implementer, reviewer: _reviewer, ...defaults },
  presets,
  revision,
  failoverContext,
  allowed,
}: AgentSettings) {
  return { defaults, presets, revision, failoverContext, allowed };
}

function readAllowlist(
  form: HTMLFormElement,
  previous: AgentSettings["allowed"],
): AgentSettings["allowed"] {
  const agents = AGENT_NAMES.filter(
    (agent) => form.querySelector<HTMLInputElement>(`#allowed-${agent}`)?.checked,
  );
  const models: NonNullable<AgentSettings["allowed"]>["models"] = {};
  for (const agent of AGENT_NAMES) {
    if (form.querySelector<HTMLInputElement>(`#allowed-${agent}-all`)?.checked) continue;
    const picks = form.querySelectorAll<HTMLInputElement>(`[data-allowed-model="${agent}"]`);
    models[agent] = picks.length
      ? [...picks].filter((pick) => pick.checked).map((pick) => pick.value)
      : (previous?.models?.[agent] ?? []);
  }
  const restrictedAgents = agents.length < AGENT_NAMES.length;
  const restrictedModels = Object.keys(models).length > 0;
  if (!restrictedAgents && !restrictedModels) return undefined;
  return {
    ...(restrictedAgents ? { agents } : {}),
    ...(restrictedModels ? { models } : {}),
  };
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
  let view: SettingsView = {
    data: null,
    busy: null,
    error: null,
    saved: false,
  };
  const paint = () => {
    if (!root) return;
    let heldFocus: string | null = null;
    const active = document.activeElement;
    if (active instanceof HTMLElement && root.contains(active)) {
      heldFocus = active.id
        ? `#${CSS.escape(active.id)}`
        : active.getAttribute("name")
          ? `[name="${active.getAttribute("name")}"]`
          : active.dataset.profile
            ? `[data-profile="${active.dataset.profile}"]`
            : active.dataset.settings
              ? `[data-settings="${active.dataset.settings}"]`
              : null;
    }
    renderMarkup(root, renderAgentSettings(view));
    if (heldFocus) root.querySelector<HTMLElement>(heldFocus)?.focus({ preventScroll: true });
  };
  const revealError = () => {
    if (!root?.isConnected) return;
    const error =
      root.querySelector<HTMLElement>('fieldset [role="alert"][tabindex="-1"]') ??
      root.querySelector<HTMLElement>('#settings-feedback [role="alert"][tabindex="-1"]');
    error?.focus({ preventScroll: true });
    error?.scrollIntoView({ block: "center" });
  };
  const draft = () => {
    if (!root || !view.data) return;
    const form = root.querySelector("form");
    if (!form) return;
    view.data.allowed = readAllowlist(form, view.data.allowed);
    const read = (key: string, previous: AgentProfile): AgentProfile => {
      const effort = form.querySelector<HTMLSelectElement>(`[name="${key}-effort"]`)?.value.trim();
      const toggle = form.querySelector<HTMLInputElement>(`[name="${key}-fast"]`);
      const fast = toggle ? toggle.checked : previous.fast;
      return {
        agent: (form.querySelector<HTMLSelectElement>(`[name="${key}-agent"]`)?.value ??
          previous.agent) as AgentProfile["agent"],
        model: form.querySelector<HTMLSelectElement>(`[name="${key}-model"]`)?.value.trim() || null,
        ...(effort ? { effort } : {}),
        ...(fast ? { fast: true } : {}),
      };
    };
    for (const role of OPTIONAL_ROLES) {
      const key = `defaults-${role}`;
      const agent = form.querySelector<HTMLSelectElement>(`[name="${key}-agent"]`)?.value as
        | AgentProfile["agent"]
        | ""
        | undefined;
      if (agent)
        view.data.defaults[role] = read(key, view.data.defaults[role] ?? { agent, model: null });
      else if (agent === "") delete view.data.defaults[role];
    }
    const context = form.querySelector<HTMLInputElement>('[name="failoverContext"]:checked')?.value;
    const choice = FAILOVER_CONTEXT_OPTIONS.find(([value]) => value === context);
    if (choice) view.data.failoverContext = choice[0];
    view.presetRows?.forEach((row, index) => {
      row.name =
        form.querySelector<HTMLInputElement>(`[name="preset-${index}-name"]`)?.value ?? row.name;
      for (const role of ROLES)
        row.preset[role] = read(`preset-${index}-${role}`, row.preset[role]);
    });
    view.saved = false;
    view.error = null;
  };
  const loadCatalog = async () => {
    if (!engine || !root?.isConnected) return;
    const started = generation;
    const before = JSON.stringify({ catalogs: view.catalogs, error: view.catalogError });
    try {
      const response = await fetch(new URL("/api/runners/models", engine), {
        cache: "no-store",
        headers: { Accept: "application/json" },
      });
      if (!response.ok) {
        if ([401, 403].includes(response.status)) view.catalogs = [];
        throw new Error("Model choices could not be loaded.");
      }
      const data = (await response.json()) as { catalogs: AgentModelCatalog[] };
      if (started !== generation) return;
      view.catalogs = data.catalogs;
      view.catalogError = null;
    } catch (error) {
      journalCaught(error, "agent-settings.createAgentSettings.fetch", null);
      if (started !== generation) return;
      view.catalogError =
        error instanceof Error ? error.message : "Model choices could not be loaded.";
    }
    if (
      !view.busy &&
      before !== JSON.stringify({ catalogs: view.catalogs, error: view.catalogError })
    ) {
      const saved = view.saved,
        error = view.error;
      draft();
      view.saved = saved;
      view.error = error;
      paint();
    }
    clearTimeout(catalogTimer);
    catalogTimer = setTimeout(() => void loadCatalog(), 10_000);
  };
  const request = async (busy: string, operation: () => Promise<void>, revealFailure = false) => {
    const started = generation;
    view.busy = busy;
    view.error = null;
    try {
      paint();
      await operation();
    } catch (error) {
      journalCaught(error, "agent-settings.createAgentSettings.paint", null);
      if (started === generation)
        view.error = error instanceof Error ? error.message : "Could not update agent settings.";
    } finally {
      if (started === generation) {
        view.busy = null;
        paint();
        invalidate();
        if (revealFailure && view.error) revealError();
      }
    }
  };
  const load = () =>
    request("Loading agent settings…", async () => {
      const started = generation;
      let data: AgentSettings | { failoverContext: NonNullable<AgentSettings["failoverContext"]> };
      try {
        data = await settingsRequest<typeof data>(engine!, "GET");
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
      view.memberContext = "defaults" in data ? undefined : data.failoverContext;
      if (!("defaults" in data)) {
        view.data = null;
        return;
      }
      view.data = data;
      view.presetRows = Object.entries(data.presets ?? {}).map(([name, preset]) => ({
        name,
        preset,
      }));
      view.saved = false;
    });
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
    }
  };
  const submit = (event: Event) => {
    event.preventDefault();
    if (view.busy || !view.data || !engine) return;
    draft();
    const rows = view.presetRows ?? [];
    if (settingsProblems(view.data).length || rows.some(presetProblem)) {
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
              view.presetRows = Object.entries(fresh.presets ?? {}).map(([name, preset]) => ({
                name,
                preset,
              }));
            }
          }
          throw error;
        });
        if (started !== generation) return;
        const { warnings, ...settings } = data;
        view.data = settings;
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
    if (name.endsWith("-agent") || name.endsWith("-model")) {
      const key = name.replace(/-(agent|model)$/, "");
      const [scope, first, second] = key.split("-") as [string, string, AgentRole];
      const role = first as AgentRole | OptionalDefault;
      const profile =
        scope === "preset"
          ? view.presetRows?.[Number(first)]?.preset[second]
          : view.data?.defaults[role];
      if (profile) {
        delete profile.effort;
        if (name.endsWith("-agent")) profile.model = null;
      }
      if (scope !== "preset" && name.endsWith("-agent") && view.data)
        clearAccounts(view.data, role);
      const effort = root?.querySelector<HTMLSelectElement>(`[name="${key}-effort"]`);
      if (effort) effort.value = "";
    }
    if (target instanceof HTMLInputElement && target.type !== "checkbox") {
      const blocked = view.data ? settingsProblems(view.data).length > 0 : false;
      if (!blocked) root?.querySelector("#settings-feedback")?.replaceChildren();
      const save = root?.querySelector<HTMLButtonElement>('button[type="submit"]');
      if (save) save.disabled = blocked || (view.presetRows ?? []).some(presetProblem);
      return;
    }
    paint();
    if (!name) return;
    requestAnimationFrame(() => {
      const field = root?.querySelector<HTMLElement>(`[name="${name}"]`);
      field?.focus();
    });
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
      root?.removeEventListener("change", change);
      root?.removeEventListener("input", change);
      const sourceChanged = engine !== nextEngine || reader !== nextReader;
      reader = nextReader;
      root = next;
      engine = nextEngine;
      if (sourceChanged) {
        generation += 1;
        view = { data: null, busy: null, error: null, saved: false };
      }
      root.addEventListener("click", click);
      root.addEventListener("submit", submit);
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
        else paint();
        void loadCatalog();
      }
    },
  };
}
