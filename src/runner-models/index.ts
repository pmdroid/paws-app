import {
  agentModelSourcesSteps,
  cachedAgentModelsSteps,
  newestAgentModelsSteps,
  latestModelCatalogRowSteps,
  finishAgentModelProbeSteps,
  insertAgentModelProbeSteps,
  lastAgentModelProbeAtSteps,
  pendingAgentModelProbesSteps,
  recentAgentModelsSteps,
  runnerHealthCommandOutstandingSteps,
  runnerAgentCurrentVersionSteps,
  runnerOccupancySteps,
  runnerStandingSteps,
  saveAgentModelCatalogSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  type AgentModelSource,
  type Q,
  type Steps,
  type Db,
} from "../db";
import { journalCaught } from "../journal";
import { randomUUID } from "node:crypto";
import type { RepositoryAgentLimits } from "../repository-config";
import type { RunnerWork } from "../runner-work";
import {
  openRouterModel,
  PlacementUnavailableError,
  resolveRunnerAccountSteps,
  type RunnerPlacement,
} from "../runner-placement";
import {
  modelMatches,
  versionedModel,
  workspaceProfileAllowed,
  type AgentProfile,
  type AgentProfiles,
  type AgentSettings,
} from "../config";
import { RunnerHealthResultSchema, labelModels } from "../runner-protocol";
import type { z } from "zod";
import {
  BUNDLED_MODELS,
  MODELS_DEV_URL,
  OPENROUTER_MODELS_URL,
  bundledList,
  mergeModelsDev,
  openRouterModels,
  type OpenRouterModel,
} from "./defaults";

type Agent = AgentModelSource["agent"];
type Choice = { id: string; name: string };
type Source = AgentModelSource;
const ModelProbeSchema = RunnerHealthResultSchema.pick({ efforts: true, effort: true, fast: true });
type ModelProbe = z.infer<typeof ModelProbeSchema>;
type Principal = { workspaceId: string; userId: string };
type ModelSelection = { agent: string | null; model: string | null };
export type AgentModelCatalog = {
  agent: Agent;
  /** Labelled for people: a 1M entry is named "<model> · 1M context" and flagged. */
  models: Array<
    Choice & {
      longContext: boolean;
      efforts: Choice[] | null;
      defaultEffort: string | null;
      fast?: boolean;
    }
  >;
  efforts: Choice[];
  defaultModel: string | null;
  updatedAt: number;
};
const refreshMs = 6 * 60 * 60_000;
const modelRefreshMs = 24 * 60 * 60_000;
const recentUsageMs = 7 * 24 * 60 * 60_000;
const retryMs = 10 * 60_000;
const concrete = (id: string) =>
  !["default", "auto", "claude", "codex", "grok", "opencode"].includes(id.toLowerCase());

function compareVersions(left: bigint[], right: bigint[]): number {
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const difference = (left[i] ?? 0n) - (right[i] ?? 0n);
    if (difference !== 0n) return difference > 0n ? 1 : -1;
  }
  return 0;
}

export function resolveModelFamily(value: string, catalogIds: readonly string[]): string {
  if (catalogIds.includes(value)) return value;
  const family = value.toLowerCase();
  let selected = value;
  let newest: bigint[] | undefined;
  for (const id of catalogIds) {
    const match = versionedModel(id);
    if (!match || match.family !== family) continue;
    const { version } = match;
    if (newest && compareVersions(version, newest) <= 0) continue;
    selected = id;
    newest = version;
  }
  return selected;
}

export const WORKSPACE_PROFILE_REFUSAL = "not allowed for this workspace";

export function* repositoryProfileSteps(
  q: Q,
  placement: Pick<RunnerPlacement, "previewSteps"> | undefined,
  itemId: string,
  role: "implementer" | "reviewer",
  profile: AgentProfile,
  repository?: { owner: string; repo: string },
  limits?: RepositoryAgentLimits,
  allowed?: AgentSettings["allowed"],
): Steps<AgentProfile | string> {
  const { agent, model, effort } = profile;
  const allowedModels = limits?.allowedModels?.[agent];
  const workspaceModels = allowed?.models?.[agent];
  const workspaceAllowsModel = (id: string) =>
    workspaceProfileAllowed({ agent, model: id }, allowed);
  const repositoryAllowsModel = (id: string) =>
    !allowedModels || allowedModels.some((selection) => modelMatches(id, selection));
  const modelAllowed = (id: string) => workspaceAllowsModel(id) && repositoryAllowsModel(id);
  const maxEffort = limits?.maxEffort?.[agent];
  if (
    (allowed?.agents && !allowed.agents.includes(agent)) ||
    (workspaceModels &&
      !workspaceModels.some(
        (selection) =>
          model === null ||
          selection.toLowerCase() === model.toLowerCase() ||
          modelMatches(model, selection) ||
          modelMatches(selection, model),
      ))
  )
    return WORKSPACE_PROFILE_REFUSAL;
  if (limits?.allowedAgents && !limits.allowedAgents.includes(agent))
    return "not allowed for this repository";
  const preview = placement?.previewSteps;
  if (!preview) return "no usable agent account";
  const request = { itemId, role, repository, purpose: "work" as const };
  try {
    const candidates = yield* preview(q, { ...request, profile: { agent, model: null } });
    if (!candidates.length) return "no usable agent account";
    if (
      model === null &&
      effort === undefined &&
      !allowedModels &&
      !workspaceModels &&
      maxEffort === undefined
    )
      return profile;
    if (
      model !== null &&
      openRouterModel(agent, model) &&
      effort === undefined &&
      maxEffort === undefined
    ) {
      if (!workspaceAllowsModel(model)) return WORKSPACE_PROFILE_REFUSAL;
      if (!repositoryAllowsModel(model)) return "not allowed for this repository";
      return (yield* preview(q, { ...request, profile: { agent, model } })).length
        ? profile
        : "no usable agent account for the model";
    }
    const listed = new Set<string>();
    const supported = new Map<string, Map<string, string | undefined>>();
    for (const runner of candidates) {
      const row = yield* latestModelCatalogRowSteps(q, runner.id, agent);
      if (!row) continue;
      const header = RunnerHealthResultSchema.parse(JSON.parse(row.resultJson));
      const ids = model === null ? [header.identity?.model] : header.models?.map(({ id }) => id);
      for (const id of ids ?? []) {
        if (!id) continue;
        listed.add(id);
        let selectedEffort = effort;
        if (effort !== undefined || maxEffort !== undefined) {
          const probe = yield* latestModelCatalogRowSteps(q, runner.id, agent, id);
          const result = probe
            ? RunnerHealthResultSchema.parse(JSON.parse(probe.resultJson))
            : header.identity?.model === id
              ? header
              : null;
          const efforts = result?.efforts?.map((choice) => choice.id) ?? [];
          const requested = effort ?? result?.effort;
          const rank = efforts.indexOf(requested ?? "");
          if (maxEffort !== undefined) {
            const maximum = efforts.indexOf(maxEffort);
            if (maximum < 0) continue;
            selectedEffort = rank < 0 || rank > maximum ? maxEffort : (requested ?? undefined);
          } else if (rank < 0) continue;
        }
        let runners = supported.get(id);
        if (!runners) supported.set(id, (runners = new Map()));
        runners.set(runner.id, selectedEffort);
      }
    }
    if (model === null && !allowedModels && !workspaceModels && maxEffort === undefined)
      return supported.size ? profile : "the default model has no matching probed effort";
    const listedModel = model === null ? null : resolveModelFamily(model, [...listed]);
    const eligible = [...supported.keys()].filter(modelAllowed);
    const selected = model === null ? eligible[0] : resolveModelFamily(model, eligible);
    const concreteModel = selected && supported.has(selected) ? selected : listedModel;
    if (workspaceModels && (concreteModel === null || !workspaceAllowsModel(concreteModel))) {
      const workspaceIds = [...listed].filter(workspaceAllowsModel);
      if (
        model === null
          ? workspaceIds.length === 0
          : !workspaceIds.includes(resolveModelFamily(model, workspaceIds))
      )
        return WORKSPACE_PROFILE_REFUSAL;
    }
    if (
      allowedModels &&
      (concreteModel !== null ? !modelAllowed(concreteModel) : ![...listed].some(modelAllowed))
    )
      return "not allowed for this repository";
    const runners = concreteModel === null ? undefined : supported.get(concreteModel);
    if (!runners || concreteModel === null || !modelAllowed(concreteModel))
      return model === null
        ? "the default model has no matching probed effort"
        : listed.has(concreteModel ?? model)
          ? "the model has no matching probed effort"
          : "the model is missing from eligible runners' probed catalogs";
    const matching = yield* preview(q, { ...request, profile: { agent, model: concreteModel } });
    const runner = matching.find(({ id }) => runners.has(id));
    if (!runner) return "no usable agent account for the model";
    const chosenEffort = runners.get(runner.id);
    return {
      ...profile,
      model: concreteModel,
      ...(chosenEffort === undefined ? {} : { effort: chosenEffort }),
    };
  } catch (error) {
    if (error instanceof PlacementUnavailableError) return "no usable agent account";
    throw error;
  }
}

export function createRunnerModels(options: {
  store: Db;
  work: RunnerWork;
  now?: () => number;
  fetch?: typeof fetch;
  defaultProfiles?: () => AgentProfiles;
  apiKeyAccountSteps?: (q: Q, principal: Principal, agent: Agent) => Steps<boolean>;
}) {
  const { store, work } = options;
  const now = options.now ?? Date.now;
  const catalogsByQuery = new WeakMap<Q, Map<string, AgentModelCatalog[]>>();
  let bundled = bundledList();
  let bundledAt = 0;
  let openRouter: OpenRouterModel[] = [];
  let openRouterAt = 0;
  const failing = new Set<string>();
  async function download<T>(url: string, read: (document: unknown) => T): Promise<T | null> {
    try {
      const response = await (options.fetch ?? fetch)(url);
      if (!response.ok) throw new Error(`${url} answered ${response.status}.`);
      const result = read(await response.json());
      failing.delete(url);
      return result;
    } catch (caught) {
      if (!failing.has(url)) journalCaught(caught, "runner-models.refreshDefaults", null);
      failing.add(url);
      return null;
    }
  }
  async function refreshDefaults() {
    const [merged, routed] = await Promise.all([
      download(MODELS_DEV_URL, mergeModelsDev),
      download(OPENROUTER_MODELS_URL, openRouterModels),
    ]);
    if (merged) [bundled, bundledAt] = [merged, now()];
    if (routed) [openRouter, openRouterAt] = [routed, now()];
  }
  async function receive() {
    const pending = await store.run((q) => pendingAgentModelProbesSteps(q));
    for (const probe of pending) {
      if (!probe.resultJson && probe.expiresAt > now()) continue;
      await store.transaction(function* (q) {
        if (probe.resultJson) {
          const result = RunnerHealthResultSchema.parse(JSON.parse(probe.resultJson));
          if (
            result.stopReason === "end_turn" &&
            result.agentExited &&
            !result.authRequired &&
            !result.cancelled &&
            !result.timedOut &&
            !result.errorMessage &&
            result.models?.length &&
            (!probe.model || result.identity?.model === probe.model)
          ) {
            yield* saveAgentModelCatalogSteps(q, {
              runnerId: probe.runnerId,
              userId: probe.userId,
              agent: probe.agent,
              model: probe.model,
              resultJson: probe.resultJson,
              updatedAt: now(),
            });
          }
        }
        yield* finishAgentModelProbeSteps(q, probe.commandId, now());
      });
    }
  }
  function* availableSteps(q: Q): Steps<Source[]> {
    const ranked: Array<{ source: Source; lastAt: number }> = [];
    for (const source of yield* agentModelSourcesSteps(q, now()))
      ranked.push({ source, lastAt: yield* lastAgentModelProbeAtSteps(q, source) });
    return ranked.sort((a, b) => a.lastAt - b.lastAt).map(({ source }) => source);
  }
  function* dueSteps(
    q: Q,
    source: Source,
    modelsInUse: () => Steps<ModelSelection[]>,
  ): Steps<string | undefined> {
    const rows = yield* cachedAgentModelsSteps(q, source);
    const header = rows.find((row) => row.model === "");
    const catalog = header ? RunnerHealthResultSchema.parse(JSON.parse(header.resultJson)) : null;
    const version = yield* runnerAgentCurrentVersionSteps(q, source.runnerId, source.agent);
    const fresh = (row: NonNullable<typeof header>, interval: number) =>
      row.updatedAt > now() - interval &&
      (row.agentVersion === null || version === null || row.agentVersion === version);
    if (!header || !fresh(header, refreshMs)) {
      const last = yield* lastAgentModelProbeAtSteps(q, source, "");
      if (!last || last <= now() - retryMs) return "";
    }
    const ids = (catalog?.models ?? []).map(({ id }) => id).filter(concrete);
    if (!ids.length) return undefined;
    const eligible = new Set<string>();
    for (const { agent, model } of yield* modelsInUse()) {
      if (agent === source.agent && model) eligible.add(resolveModelFamily(model, ids));
    }
    for (const model of ids) {
      if (!eligible.has(model)) continue;
      const row = rows.find((entry) => entry.model === model);
      if (row && fresh(row, modelRefreshMs)) continue;
      const last = yield* lastAgentModelProbeAtSteps(q, source, model);
      if (!last || last <= now() - retryMs) return model;
    }
    return undefined;
  }
  function* nextProbeSteps(q: Q) {
    const byWorkspace = new Map<string, ModelSelection[]>();
    function* modelsInUse(workspaceId: string) {
      const cached = byWorkspace.get(workspaceId);
      if (cached) return cached;
      const defaults = options.defaultProfiles?.();
      const profiles = defaults ? [defaults.implementer, defaults.reviewer] : [];
      const models = [
        ...profiles,
        ...(yield* recentAgentModelsSteps(q, workspaceId, now() - recentUsageMs)),
      ];
      byWorkspace.set(workspaceId, models);
      return models;
    }
    for (const source of yield* availableSteps(q)) {
      const standing = yield* runnerStandingSteps(q, source.runnerId);
      if (
        standing?.status !== "active" ||
        standing.lastSeenAt === null ||
        standing.lastSeenAt <= now() - 60_000
      )
        continue;
      const { capacity, occupied } = yield* runnerOccupancySteps(q, source.runnerId, now());
      if (occupied >= capacity) continue;
      if (yield* runnerHealthCommandOutstandingSteps(q, source.runnerId, now())) continue;
      const due = yield* dueSteps(q, source, () => modelsInUse(source.workspaceId));
      if (due === undefined) continue;
      const fit = yield* resolveRunnerAccountSteps(q, { id: source.runnerId }, source.workspaceId, {
        agent: source.agent,
        model: null,
        purpose: "helper",
        at: now(),
      });
      if ("reason" in fit) continue;
      return { source, due, account: fit.account };
    }
    return null;
  }
  async function refresh() {
    await receive();
    const next = await store.run((q) => nextProbeSteps(q));
    if (!next) return;
    const { source, due, account } = next;
    const { runnerId, userId, agent } = source;
    await store.transaction(function* (q) {
      const commandId = randomUUID();
      yield* work.enqueueSteps(q, {
        id: commandId,
        runnerId,
        workspaceId: source.workspaceId,
        type: "probe",
        profile: { agent, model: due || null },
        account: { accountId: account.accountId, bindingId: account.bindingId },
        issuedAt: now(),
        expiresAt: now() + 120_000,
      });
      yield* insertAgentModelProbeSteps(q, {
        commandId,
        runnerId,
        userId,
        agent,
        model: due,
        requestedAt: now(),
      });
    });
  }
  function* readSteps(
    q: Q,
    principal: { workspaceId: string; userId: string },
  ): Steps<AgentModelCatalog[]> {
    const key = JSON.stringify([principal.workspaceId, principal.userId]);
    let catalogsByPrincipal = catalogsByQuery.get(q);
    if (!catalogsByPrincipal) {
      catalogsByPrincipal = new Map();
      catalogsByQuery.set(q, catalogsByPrincipal);
    }
    const cached = catalogsByPrincipal.get(key);
    if (cached) return cached;
    if (
      !workspaceMemberUsable(
        yield* workspaceMemberSteps(q, principal.workspaceId, principal.userId),
      )
    )
      throw new Error("Workspace access is unavailable.");
    const sources = yield* agentModelSourcesSteps(q, Number.MAX_SAFE_INTEGER, principal);
    const newest = new Map(
      (yield* newestAgentModelsSteps(q, sources)).map((row) => [`${row.agent}\n${row.model}`, row]),
    );
    const parsed = new Map<string, ModelProbe | null>();
    const modelProbe = (agent: string, model: string) => {
      const rowKey = `${agent}\n${model}`;
      if (!parsed.has(rowKey)) {
        const row = newest.get(rowKey);
        parsed.set(rowKey, row ? ModelProbeSchema.parse(JSON.parse(row.resultJson)) : null);
      }
      return parsed.get(rowKey)!;
    };
    const catalogs: AgentModelCatalog[] = [];
    const apiKey = openRouter.length > 0 && options.apiKeyAccountSteps;
    const routed =
      apiKey && (yield* apiKey(q, principal, "opencode"))
        ? openRouter.map((model) => ({ ...model, efforts: null, defaultEffort: null }))
        : [];
    for (const agent of ["claude", "codex", "grok", "opencode"] as const) {
      const header = newest.get(`${agent}\n`);
      if (!header) {
        if (agent === "opencode") {
          const empty = { efforts: [], defaultModel: null, updatedAt: openRouterAt };
          if (routed.length) catalogs.push({ agent, ...empty, models: routed });
          continue;
        }
        const choices = (ids: string[]) => ids.map((id) => ({ id, name: id }));
        const { efforts, defaultModel } = BUNDLED_MODELS[agent];
        catalogs.push({
          agent,
          updatedAt: bundledAt,
          efforts: choices(efforts),
          defaultModel,
          models: choices(bundled[agent]).map((model) => ({
            ...model,
            longContext: false,
            efforts: choices(efforts),
            defaultEffort: null,
          })),
        });
        continue;
      }
      const result = RunnerHealthResultSchema.parse(JSON.parse(header.resultJson));
      const current = (model: string) =>
        modelProbe(agent, model) ?? (result.identity?.model === model ? result : null);
      catalogs.push({
        agent,
        updatedAt: header.updatedAt,
        efforts: result.efforts ?? [],
        defaultModel: result.identity?.model ?? null,
        models: labelModels(result.models ?? [])
          .filter((model) => concrete(model.id))
          .map(({ id, name, longContext }) => ({
            id,
            name,
            longContext,
            efforts: current(id) ? (current(id)!.efforts ?? []) : null,
            defaultEffort: current(id)?.effort ?? null,
            ...(current(id)?.fast === undefined ? {} : { fast: current(id)!.fast }),
          })),
      });
      const listed = catalogs.at(-1)!.models;
      if (agent === "opencode")
        listed.push(...routed.filter(({ id }) => !listed.some((model) => model.id === id)));
    }
    catalogsByPrincipal.set(key, catalogs);
    return catalogs;
  }
  return {
    refresh,
    refreshDefaults,
    readSteps,
    read: (principal: { workspaceId: string; userId: string }) =>
      store.run((q) => readSteps(q, principal)),
    async browser(request: Request, principal: { workspaceId: string; userId: string }) {
      if (new URL(request.url).pathname !== "/api/runners/models") return null;
      if (request.method !== "GET") return Response.json({ error: "Use GET." }, { status: 405 });
      try {
        return Response.json(
          { catalogs: await store.run((q) => readSteps(q, principal)) },
          { headers: { "cache-control": "no-store" } },
        );
      } catch (caughtError1) {
        journalCaught(caughtError1, "runner-models.browser.json", null);
        return Response.json({ error: "Agent model choices are unavailable." }, { status: 403 });
      }
    },
  };
}
