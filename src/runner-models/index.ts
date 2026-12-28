import { IMPLEMENTERS, isImplementer } from "../config";
import {
  afterCommit,
  getWorkItemSteps,
  itemOwnerScopeRowSteps,
  itemWorkspaceAgentOffSteps,
  agentAccountOverviewSteps,
  workAccountPolicySteps,
  agentModelSourcesSteps,
  availableRunnerIdentitySteps,
  issueVmItemAgentsSteps,
  issueVmModelTargetsSteps,
  queuedModelWaitsSteps,
  runnerCapacityWait,
  cachedAgentModelsSteps,
  newestAgentModelsSteps,
  latestModelCatalogRowSteps,
  finishAgentModelProbeSteps,
  getRunnerSteps,
  insertAgentModelProbeSteps,
  lastAgentModelProbeAtSteps,
  pendingAgentModelProbesSteps,
  recentAgentModelsSteps,
  runnerHealthCommandOutstandingSteps,
  runnerAgentCurrentSinceSteps,
  runnerOccupancySteps,
  runnerStandingSteps,
  setSyncCursorSteps,
  syncCursorSteps,
  saveAgentModelCatalogSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  type AgentModelSource,
  type ProbeProfile,
  type Q,
  type Steps,
  type Db,
} from "../db";
import { readAgentCredentialSteps } from "../credentials";
import { journal, journalCaught } from "../journal";
import type { AgentProvider } from "../plugins";
import { randomUUID } from "node:crypto";
import type { RunnerWork } from "../runner-work";
import {
  MODEL_PROBE_FAILURE_STREAK,
  modelProbeFailuresSteps,
  modelProbeSaves,
  openRouterModel,
  PlacementUnavailableError,
  resolveRunnerAccountSteps,
  signInsForModel,
  type RunnerPlacement,
} from "../runner-placement";
import { MODELS_DEV_URL } from "../core";
import { versionedModel, type AgentProfile } from "../config";
import { RunnerHealthResultSchema, catalogModelId, labelModels } from "../runner-protocol";
import type { z } from "zod";
import {
  OPENROUTER_MODELS_URL,
  defaultModels,
  modelsDevAdditions,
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
type ProbeCandidate = { source: Source; need?: ProbeProfile };
export type AgentModelCatalog = {
  agent: Agent;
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
  !["default", "auto", "claude", "codex", "opencode"].includes(id.toLowerCase());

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

export function* repositoryProfileSteps(
  q: Q,
  placement: Pick<RunnerPlacement, "previewSteps"> | undefined,
  itemId: string,
  role: "implementer" | "reviewer",
  profile: AgentProfile,
  repository?: { owner: string; repo: string },
): Steps<AgentProfile | string> {
  const { agent, model, effort } = profile;
  const item = yield* getWorkItemSteps(q, itemId);
  const workspaceId = (yield* itemOwnerScopeRowSteps(q, itemId))?.workspaceId;
  if (
    !item?.currentRunId &&
    workspaceId &&
    (yield* itemWorkspaceAgentOffSteps(q, itemId, workspaceId, agent))
  )
    return "this agent is off for this workspace";
  const preview = placement?.previewSteps;
  if (!preview) return "no usable agent account";
  const request = { itemId, role, repository, purpose: "work" as const };
  try {
    const candidates = yield* preview(q, { ...request, profile: { agent, model: null } });
    if (!candidates.length) return "no usable agent account";
    if (model === null && effort === undefined) return profile;
    if (
      model !== null &&
      (openRouterModel(agent, model) || signInsForModel(q, agent, model).length > 0) &&
      effort === undefined
    ) {
      return (yield* preview(q, { ...request, profile: { agent, model } })).length
        ? profile
        : "no usable agent account for the model";
    }
    const listed = new Set<string>();
    const supported = new Map<string, Set<string>>();
    for (const runner of candidates) {
      const row = yield* latestModelCatalogRowSteps(q, runner.id, agent);
      if (!row) continue;
      const header = RunnerHealthResultSchema.parse(JSON.parse(row.resultJson));
      const ids = model === null ? [header.identity?.model] : header.models?.map(({ id }) => id);
      const alias = model === null ? undefined : catalogModelId(model, header.models ?? []);
      for (const id of ids ?? []) {
        if (!id) continue;
        const key = model !== null && id === alias ? model : id;
        listed.add(key);
        if (effort !== undefined) {
          const probe = yield* latestModelCatalogRowSteps(q, runner.id, agent, id);
          const result = probe
            ? RunnerHealthResultSchema.parse(JSON.parse(probe.resultJson))
            : header.identity?.model === id
              ? header
              : null;
          if (!result?.efforts?.some((choice) => choice.id === effort)) continue;
        }
        let runners = supported.get(key);
        if (!runners) supported.set(key, (runners = new Set()));
        runners.add(runner.id);
      }
    }
    if (model === null)
      return supported.size ? profile : "the default model has no matching probed effort";
    const listedModel = resolveModelFamily(model, [...listed]);
    const selected = resolveModelFamily(model, [...supported.keys()]);
    const concreteModel = supported.has(selected) ? selected : listedModel;
    const runners = supported.get(concreteModel);
    if (!runners)
      return listed.has(concreteModel)
        ? "the model has no matching probed effort"
        : "the model is missing from eligible runners' probed catalogs";
    const matching = yield* preview(q, { ...request, profile: { agent, model: concreteModel } });
    const runner = matching.find(({ id }) => runners.has(id));
    if (!runner) return "no usable agent account for the model";
    return { ...profile, model: concreteModel };
  } catch (error) {
    if (error instanceof PlacementUnavailableError) return "no usable agent account";
    throw error;
  }
}

type CatalogOptions = {
  store: Db;
  now?: () => number;
  fetch?: typeof fetch;
  secretsDir?: string;
  agents?: () => readonly AgentProvider[];
  apiKeyAccountSteps?: (q: Q, principal: Principal, agent: Agent) => Steps<boolean>;
};

export function createRunnerModels(
  options: CatalogOptions & {
    work: RunnerWork;
    catalog?: ReturnType<typeof createRunnerModelCatalog>;
  },
) {
  const { store, work, catalog: modelCatalog = createRunnerModelCatalog(options) } = options;
  const now = options.now ?? Date.now;
  const skipInterval = 60 * 60_000;
  async function receive() {
    const pending = await store.run((q) => pendingAgentModelProbesSteps(q));
    for (const probe of pending) {
      if (!probe.resultJson && probe.expiresAt > now()) continue;
      await store.transaction(function* (q) {
        const saves = modelProbeSaves(probe);
        if (saves)
          yield* saveAgentModelCatalogSteps(q, {
            runnerId: probe.runnerId,
            userId: probe.userId,
            agent: probe.agent,
            model: probe.model,
            resultJson: probe.resultJson!,
            updatedAt: now(),
          });
        yield* finishAgentModelProbeSteps(q, probe.commandId, now());
        if (saves) return;
        const failures = yield* modelProbeFailuresSteps(q, probe.runnerId, probe.agent);
        if (failures.count !== MODEL_PROBE_FAILURE_STREAK) return;
        const runner = (yield* getRunnerSteps(q, probe.runnerId))?.name ?? probe.runnerId;
        afterCommit(q, () => journal(`model_probe_failing runner=${runner} agent=${probe.agent}`));
      });
    }
  }
  const sourceKey = (runnerId: string, agent: string) => `${runnerId}:${agent}`;
  /* Invariant: One list for each runner. What its waiting items need comes first, the oldest item first. */
  function* availableSteps(q: Q, runnerId?: string): Steps<ProbeCandidate[][]> {
    const needs = new Map<string, ProbeProfile[]>();
    const add = (id: string, profiles: ProbeProfile[]) =>
      needs.set(id, [...(needs.get(id) ?? []), ...profiles]);
    for (const vm of yield* issueVmModelTargetsSteps(q, runnerId)) {
      if (!vm.runnerId) continue;
      if (vm.profiles.length) add(vm.runnerId, vm.profiles);
      else if (vm.agent) add(vm.runnerId, [{ agent: vm.agent, model: null }]);
    }
    if (runnerId === undefined)
      for (const { payload } of yield* queuedModelWaitsSteps(q)) {
        const probe = runnerCapacityWait(payload)?.modelProbe;
        if (probe) for (const id of probe.runnerIds) add(id, [{ agent: probe.agent, model: null }]);
      }
    const ranked: Array<{ source: Source; lastAt: number; priority: number }> = [];
    const itemAgents = new Map<string, ReadonlySet<string> | null>();
    for (const source of yield* agentModelSourcesSteps(q, now(), undefined, runnerId)) {
      if (!isImplementer(source.agent)) continue;
      if (!itemAgents.has(source.runnerId))
        itemAgents.set(source.runnerId, yield* issueVmItemAgentsSteps(q, source.runnerId));
      if (!(itemAgents.get(source.runnerId)?.has(source.agent) ?? true)) continue;
      const priority = Number(
        needs.get(source.runnerId)?.some(({ agent }) => agent === source.agent) ?? false,
      );
      if (runnerId !== undefined && !priority) continue;
      ranked.push({ source, priority, lastAt: yield* lastAgentModelProbeAtSteps(q, source) });
    }
    const sources = ranked
      .sort((a, b) => b.priority - a.priority || a.lastAt - b.lastAt)
      .map(({ source }) => source);
    return [...Map.groupBy(sources, (source) => source.runnerId)].map(([id, group]) => [
      ...Map.groupBy(needs.get(id) ?? [], ({ agent, model, effort }) =>
        JSON.stringify([agent, model, effort]),
      )
        .values()
        .flatMap(([need]) =>
          group.flatMap((source) => (source.agent === need!.agent ? [{ source, need }] : [])),
        ),
      ...group.map((source) => ({ source })),
    ]);
  }
  function* dueSteps(
    q: Q,
    { source, need }: ProbeCandidate,
    modelsInUse: () => Steps<ModelSelection[]>,
  ): Steps<string | undefined> {
    const rows = yield* cachedAgentModelsSteps(q, source);
    const header = rows.find((row) => row.model === "");
    const catalog = header ? RunnerHealthResultSchema.parse(JSON.parse(header.resultJson)) : null;
    const { version, since } = yield* runnerAgentCurrentSinceSteps(
      q,
      source.runnerId,
      source.agent,
    );
    const fresh = (row: NonNullable<typeof header>, interval: number) =>
      row.updatedAt > now() - interval &&
      (row.agentVersion === null || version === null || row.agentVersion === version);
    // Why: A probe of an earlier version says nothing about this one, so it doesn't delay the next.
    const retryable = function* (model: string) {
      const last = yield* lastAgentModelProbeAtSteps(q, source, model);
      return last < since || last <= now() - retryMs;
    };
    const ids = (catalog?.models ?? []).map(({ id }) => id).filter(concrete);
    const eligible = new Set<string>();
    for (const { agent, model } of need ? [need] : yield* modelsInUse()) {
      if (agent === source.agent && model && concrete(model))
        eligible.add(
          catalogModelId(model, catalog?.models ?? []) ?? resolveModelFamily(model, ids),
        );
    }
    const lacking = [...eligible].some((model) => !ids.includes(model));
    if ((!header || !fresh(header, refreshMs) || lacking) && (yield* retryable(""))) return "";
    if (!ids.length) return undefined;
    for (const model of ids) {
      if (!eligible.has(model)) continue;
      // Why: The default probe already lists every model. A model's own probe only adds its efforts.
      const row = rows.find((entry) => entry.model === model);
      const covered = !row && catalog?.identity?.model === model ? catalog.efforts : [];
      if (need && (!need.effort || covered?.some(({ id }) => id === need.effort))) continue;
      if (row && fresh(row, modelRefreshMs)) continue;
      if (yield* retryable(model)) return model;
    }
    return undefined;
  }
  function* nextProbeSteps(
    q: Q,
    candidates: ProbeCandidate[],
    byWorkspace: Map<string, ModelSelection[]>,
  ) {
    function* modelsInUse(workspaceId: string) {
      const cached = byWorkspace.get(workspaceId);
      if (cached) return cached;
      const models = yield* recentAgentModelsSteps(q, workspaceId, now() - recentUsageMs);
      byWorkspace.set(workspaceId, models);
      return models;
    }
    const runnerId = candidates[0]!.source.runnerId;
    if (!(yield* availableRunnerIdentitySteps(q, runnerId, true))) return null;
    const standing = yield* runnerStandingSteps(q, runnerId);
    if (
      standing?.status !== "active" ||
      standing.lastSeenAt === null ||
      standing.lastSeenAt <= now() - 60_000
    )
      return null;
    const { capacity, occupied } = yield* runnerOccupancySteps(q, runnerId, now());
    if (occupied >= capacity) return null;
    if (yield* runnerHealthCommandOutstandingSteps(q, runnerId, now())) return null;
    for (const candidate of candidates) {
      const { source } = candidate;
      const due = yield* dueSteps(q, candidate, () => modelsInUse(source.workspaceId));
      if (due === undefined) continue;
      const fit = yield* resolveRunnerAccountSteps(q, { id: source.runnerId }, source.workspaceId, {
        agent: source.agent,
        model: null,
        purpose: "helper",
        catalog: false,
        at: now(),
      });
      if ("reason" in fit) {
        const key = `model-probe-skip:${sourceKey(source.runnerId, source.agent)}`;
        const last = yield* syncCursorSteps(q, key);
        if (last === null || last <= now() - skipInterval) {
          yield* setSyncCursorSteps(q, key, now());
          afterCommit(q, () =>
            journal(
              `model probe skipped runner=${source.runnerId} agent=${source.agent} reason=${fit.reason}`,
            ),
          );
        }
        continue;
      }
      return { source, due, account: fit.account };
    }
    return null;
  }
  function enqueue(candidates: ProbeCandidate[], byWorkspace: Map<string, ModelSelection[]>) {
    return store.transaction(function* (q) {
      const next = yield* nextProbeSteps(q, candidates, byWorkspace);
      if (!next) return false;
      const { source, due, account } = next;
      const { runnerId, userId, agent } = source;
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
      return true;
    });
  }
  async function refresh(runnerId?: string) {
    if (runnerId === undefined) await receive();
    const groups = await store.run((q) => availableSteps(q, runnerId));
    const byWorkspace = new Map<string, ModelSelection[]>();
    let enqueued = 0;
    for (const group of groups) {
      try {
        if (await enqueue(group, byWorkspace)) enqueued++;
      } catch (error) {
        journalCaught(error, "runner-models.enqueue", null);
      }
      if (enqueued === 10) break;
    }
  }
  return { ...modelCatalog, refresh };
}

export function createRunnerModelCatalog(options: CatalogOptions) {
  const { store, secretsDir } = options;
  const now = options.now ?? Date.now;
  const catalogsByQuery = new WeakMap<Q, Map<string, AgentModelCatalog[]>>();
  const { agents = () => [] } = options;
  let added: ReadonlyMap<string, readonly string[]> = new Map();
  let addedAt = 0;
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
      download(MODELS_DEV_URL, (document) => modelsDevAdditions(document, agents())),
      download(OPENROUTER_MODELS_URL, openRouterModels),
    ]);
    if (merged) [added, addedAt] = [merged, now()];
    if (routed) [openRouter, openRouterAt] = [routed, now()];
  }
  function* payerAccountsSteps(q: Q, { workspaceId, userId }: Principal) {
    const { payer } = yield* workAccountPolicySteps(q, { workspaceId, requesterId: userId });
    return yield* agentAccountOverviewSteps(q, workspaceId, now(), payer.ownerUserId);
  }
  const apiKeyAccountSteps =
    options.apiKeyAccountSteps ??
    (secretsDir &&
      function* (q: Q, { workspaceId, userId }: Principal, agent: Agent): Steps<boolean> {
        for (const account of yield* payerAccountsSteps(q, { workspaceId, userId })) {
          if (account.agent !== agent || !account.enabled || !account.credential) continue;
          const blob = (yield* readAgentCredentialSteps(q, secretsDir, account.id))?.blob;
          const files: Array<{ path: string }> = blob ? JSON.parse(blob) : [];
          if (files.some(({ path }) => path === ".paws/api-key.json")) return true;
        }
        return false;
      });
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
    const apiKey = openRouter.length > 0 && apiKeyAccountSteps;
    const signedIn = (yield* payerAccountsSteps(q, principal)).filter(
      (account) => account.enabled && account.credential,
    );
    const signInModels = (agent: string) =>
      (q.signIns?.(agent) ?? [])
        .filter(({ id }) => signedIn.some((a) => a.agent === agent && a.signIn?.id === id))
        .flatMap(({ models = [] }) => models);
    const routed = apiKey && (yield* apiKey(q, principal, "opencode")) ? openRouter : [];
    const more = (agent: string) =>
      [
        ...(agent === "opencode" ? routed : []),
        ...signInModels(agent).map((id) => ({ id, name: id, longContext: false })),
      ].map((model) => ({ ...model, efforts: null, defaultEffort: null }));
    for (const agent of IMPLEMENTERS) {
      const header = newest.get(`${agent}\n`);
      if (!header) {
        if (agent === "opencode") {
          const empty = { efforts: [], defaultModel: null, updatedAt: openRouterAt };
          if (more(agent).length) catalogs.push({ agent, ...empty, models: [] });
          continue;
        }
        const choices = (ids: string[]) => ids.map((id) => ({ id, name: id }));
        const provider = agents().find(({ definition }) => definition.name === agent);
        const defaults = provider && defaultModels(provider, added.get(agent));
        if (!defaults) continue;
        const { models, efforts, defaultModel } = defaults;
        catalogs.push({
          agent,
          updatedAt: addedAt,
          efforts: choices(efforts),
          defaultModel,
          models: choices(models).map((model) => ({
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
    }
    for (const { agent, models } of catalogs)
      models.push(...more(agent).filter(({ id }) => !models.some((model) => model.id === id)));
    catalogsByPrincipal.set(key, catalogs);
    return catalogs;
  }
  return {
    refreshDefaults,
    readSteps,
    read: (principal: { workspaceId: string; userId: string }) =>
      store.run((q) => readSteps(q, principal)),
    async browser(request: Request, principal: { workspaceId: string; userId: string }) {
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
