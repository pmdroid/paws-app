import type { AgentModelCatalog, AgentProfile, AgentRole } from "../agent-settings";
import {
  AGENTS,
  effortChoices,
  profileFields,
  profileSelect,
  profileSummary,
} from "./agent-settings";
import { esc } from "./format";

const AGENT_SETTINGS = "/api/settings/repository-agents";
const agentIds = () => Object.keys(AGENTS) as AgentProfile["agent"][];
const roles: AgentRole[] = ["implementer", "reviewer"];
type Limits = {
  allowedAgents: AgentProfile["agent"][] | null;
  allowedModels: Record<string, string[]> | null;
  maxEffort: Record<string, string> | null;
  reviewer: AgentProfile | null;
};
type Settings = Limits & {
  requested: Record<AgentRole, AgentProfile | null>;
  effective: Record<AgentRole, { profile: AgentProfile; reason: string }>;
  mainCommit: string | null;
  error?: string;
  source?: Record<keyof Limits, "default" | "dashboard" | "paws.yaml">;
};
type Row = {
  data?: Settings;
  draft?: Partial<Limits>;
  saving?: boolean;
  saved?: boolean;
  error?: string;
};
type Request = <T>(path: string, body?: unknown) => Promise<T>;

const pathFor = (repository: string) =>
  `${AGENT_SETTINGS}?repository=${encodeURIComponent(repository)}`;
const fromFile = "Set in .agents/paws.yaml";

function readDraft(
  form: HTMLFormElement,
  data: Settings,
  previous: Partial<Limits>,
): Partial<Limits> {
  const agents = agentIds();
  const values = new FormData(form);
  const allowedAgents = agents.filter((agent) => values.has(`allowed-${agent}`));
  const models: NonNullable<Limits["allowedModels"]> = {};
  const efforts: NonNullable<Limits["maxEffort"]> = {};
  const reviewer = values.get(`${form.id}-reviewer-agent`) as AgentProfile["agent"] | "" | null;
  const previousReviewer = previous.reviewer === undefined ? data.reviewer : previous.reviewer;
  const model =
    String(values.get(`${form.id}-reviewer-model`) ?? previousReviewer?.model ?? "") || null;
  const effort = String(values.get(`${form.id}-reviewer-effort`) ?? previousReviewer?.effort ?? "");
  for (const agent of agents) {
    const selected = values.getAll(`${form.id}-models-${agent}`).map(String);
    if (selected.length) models[agent] = selected;
    const max = values.get(`${form.id}-max-${agent}`);
    if (max) efforts[agent] = String(max);
  }
  const fast = form.elements.namedItem(`${form.id}-reviewer-fast`)
    ? values.has(`${form.id}-reviewer-fast`)
    : previousReviewer?.fast;
  const profile = reviewer
    ? {
        agent: reviewer,
        model: reviewer === previousReviewer?.agent ? model : null,
        ...(reviewer === previousReviewer?.agent && model === previousReviewer.model && effort
          ? { effort }
          : {}),
        ...(reviewer === previousReviewer?.agent && model === previousReviewer.model && fast
          ? { fast: true }
          : {}),
      }
    : null;
  return {
    ...(data.source?.allowedAgents === "paws.yaml"
      ? {}
      : { allowedAgents: allowedAgents.length === agents.length ? null : allowedAgents }),
    ...(data.source?.allowedModels === "paws.yaml"
      ? {}
      : { allowedModels: Object.keys(models).length ? models : null }),
    ...(data.source?.maxEffort === "paws.yaml"
      ? {}
      : { maxEffort: Object.keys(efforts).length ? efforts : null }),
    ...(data.source?.reviewer === "paws.yaml" ? {} : { reviewer: profile }),
  };
}

function controls(
  data: Settings,
  row: Row,
  id: string,
  repository: string,
  catalogs: AgentModelCatalog[],
) {
  const agents = agentIds();
  const values = { ...data, ...row.draft };
  const locked = (field: keyof Limits) => data.source?.[field] === "paws.yaml";
  const allowed = agents.filter((agent) => values.allowedAgents?.includes(agent) ?? true);
  const group = (field: keyof Limits, label: string, fields: string, summary: string, hint = "") =>
    `<section class="ds-setting"><div><h5>${label}</h5>${hint ? `<p class="ds-hint">${hint}</p>` : ""}</div><div class="col">${locked(field) ? `<p>${esc(summary)}</p><p class="ds-hint">${fromFile}</p>` : fields}</div></section>`;
  const limits = agents.map((agent) => {
    const catalog = catalogs.find((entry) => entry.agent === agent);
    const models = `${id}-models-${agent}`;
    const effort = `${id}-max-${agent}`;
    return {
      models:
        catalog?.models.length || values.allowedModels?.[agent]?.length
          ? `<div class="settings-field"><label for="${models}">${AGENTS[agent]} models</label>${profileSelect(models, values.allowedModels?.[agent] ?? [], catalog?.models)}</div>`
          : `<p class="ds-hint">No models available for ${AGENTS[agent]}.</p>`,
      effort: `<div class="settings-field"><label for="${effort}">${AGENTS[agent]} maximum effort</label>${profileSelect(effort, values.maxEffort?.[agent], effortChoices(catalog?.efforts) ?? [], "No maximum")}</div>`,
    };
  });
  const inherited = "Use the repository's file or the workspace default";
  return `<details id="${id}-editor"><summary>Agent limits and reviewer override</summary><form id="${id}" class="settings-fields" data-repository-agents="${esc(repository)}">
    <fieldset class="settings-fields" ${row.saving ? "disabled" : ""}>
      ${group("allowedAgents", "Allowed agents", agents.map((agent) => `<label class="settings-inherit"><input id="${id}-allowed-${agent}" type="checkbox" name="allowed-${agent}" ${allowed.includes(agent) ? "checked" : ""}>${AGENTS[agent]}</label>`).join(""), allowed.map((agent) => AGENTS[agent]).join(", ") || "None")}
      ${group("allowedModels", "Allowed models", limits.map((item) => item.models).join(""), Object.values(values.allowedModels ?? {})[0]?.join(", ") || "None", "Leave a list empty to allow any model for that agent.")}
      ${group("maxEffort", "Maximum effort", limits.map((item) => item.effort).join(""), Object.values(values.maxEffort ?? {})[0] ?? "No maximum")}
      ${group("reviewer", "Reviewer override", profileFields(`${id}-reviewer`, values.reviewer ?? undefined, catalogs, { empty: inherited, error: null }), values.reviewer ? profileSummary(values.reviewer, catalogs) : inherited)}
    </fieldset>
    ${Object.values(data.source ?? {}).every((source) => source === "paws.yaml") && data.source ? "" : `<button id="${id}-save" class="btn primary" type="submit" ${row.saving ? 'aria-disabled="true"' : ""}>${row.saving ? "Saving…" : "Save agent settings"}</button>`}
  </form></details>`;
}

export function repositoryAgents(request: Request, paint: () => void) {
  const rows = new Map<string, Row>();
  let catalogError = false;
  let catalogs: AgentModelCatalog[] = [];
  return {
    async load(repositories: string[], editable: boolean) {
      await Promise.all([
        ...repositories.map(async (repository) => {
          try {
            rows.set(repository, { data: await request<Settings>(pathFor(repository)) });
          } catch (error) {
            rows.set(repository, {
              error: error instanceof Error ? error.message : "Could not load agent settings.",
            });
          }
          paint();
        }),
        editable && repositories.length
          ? request<{ catalogs: AgentModelCatalog[] }>("/api/runners/models").then(
              (data) => {
                catalogs = data.catalogs;
              },
              () => {
                catalogError = true;
              },
            )
          : null,
      ]);
    },
    markup(repository: string, index: number, editable: boolean) {
      const row = rows.get(repository);
      const data = row?.data;
      const readout = roles
        .map((role) => {
          if (!data) return "";
          const requested = data.requested[role];
          const { profile, reason } = data.effective[role];
          const label = role === "implementer" ? "Implementer" : "Reviewer";
          return `<section class="ds-setting"><h5>${label}</h5><div class="col">
          <p>Requested: ${requested ? esc(profileSummary(requested)) : "Not set; uses the workspace default"}</p>
          ${requested && data.mainCommit ? `<p class="ds-hint">main at <code class="break-all">${esc(data.mainCommit)}</code></p>` : ""}
          <p>Effective: ${esc(profileSummary(profile))}</p><p class="ds-hint">${esc(reason)}</p>
        </div></section>`;
        })
        .join("");
      return `<section class="col mt-3 pb-2"><h4>Agents</h4>${data ? '<p class="sub">Effective profiles are the workspace defaults for this repository. Individual runs can differ.</p>' : ""}${readout}
        ${row?.error || data?.error ? `<p class="err" role="alert">${esc(row?.error ?? data?.error ?? "")}</p>` : ""}
        ${row?.saved ? '<p role="status">Agent settings saved.</p>' : ""}
        ${!row ? '<p role="status">Loading agent settings…</p>' : ""}
        ${editable && data?.source && row ? `${catalogError ? `<p class="err" role="alert">Model choices could not be loaded.</p>` : ""}${controls(data, row, `repo-agents-${index}`, repository, catalogs)}` : ""}
      </section>`;
    },
    change(form: HTMLFormElement, input: HTMLInputElement) {
      const row = rows.get(form.dataset.repositoryAgents!);
      if (!row?.data || row.saving) return;
      row.draft = readDraft(form, row.data, row.draft ?? {});
      if ([`${form.id}-reviewer-agent`, `${form.id}-reviewer-model`].includes(input.name)) paint();
    },
    async save(form: HTMLFormElement) {
      const repository = form.dataset.repositoryAgents!;
      const row = rows.get(repository);
      if (!row?.data || row.saving) return;
      row.draft = readDraft(form, row.data, row.draft ?? {});
      row.saving = true;
      row.saved = false;
      row.error = undefined;
      paint();
      try {
        const saved = await request<Limits & Pick<Settings, "source">>(
          pathFor(repository),
          row.draft,
        );
        row.data = { ...row.data, ...saved };
        row.draft = undefined;
        row.saved = true;
        row.data = await request<Settings>(pathFor(repository));
      } catch (error) {
        row.error = error instanceof Error ? error.message : "Could not save agent settings.";
      }
      row.saving = false;
      paint();
    },
  };
}
