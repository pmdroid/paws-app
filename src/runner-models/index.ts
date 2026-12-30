import { ContractResponseError, send } from "../http-contract";
import { modelsContract } from "./http-contracts";
export { modelsContract, HTTP_CONTRACTS } from "./http-contracts";
import {
  afterCommit,
  getWorkItemSteps,
  itemOwnerScopeRowSteps,
  itemWorkspaceAgentOffSteps,
  agentAccountOverviewSteps,
  workAccountPolicySteps,
  agentModelSourcesSteps,
  availableRunnerIdentitySteps,
  issueVmReadyAgentsSteps,
  issueVmModelTargetsSteps,
  queuedModelWaitsSteps,
  runnerCapacityWait,
  cachedAgentModelsSteps,
  copyAgentModelCatalogSteps,
  emitJobReady,
  newestAgentModelsSteps,
  latestModelCatalogRowSteps,
  finishAgentModelProbeSteps,
  getRunnerSteps,
  insertAgentModelProbeSteps,
  lastAgentModelProbeAtSteps,
  needsProviderRoute,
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
  wakeRunnerSlotWaitsSteps,
  agentFacts,
  ownAgent,
  type AgentFacts,
  type AgentModelSource,
  type ProbeProfile,
  type Q,
  type Steps,
  type Db,
  signInsForModel,
} from "../db";
import { journal, journalCaught } from "../journal";
import type { AgentProvider } from "../plugins";
import { randomUUID } from "node:crypto";
import type { RunnerWork } from "../runner-work";
import {
  MODEL_PROBE_FAILURE_STREAK,
  modelProbeFailuresSteps,
  modelProbeSaves,
  PlacementUnavailableError,
  resolveRunnerAccountSteps,
  type RunnerPlacement,
} from "../runner-placement";
import { MODELS_DEV_URL } from "../core";
import type { AgentProfile } from "../config";
import { RunnerHealthResultSchema, catalogModelId, labelModels } from "../runner-protocol";
import type { z } from "zod";
import { defaultModels, modelsDevAdditions } from "./defaults";

type Agent = AgentModelSource["agent"];
type Choice = { id: string; name: string };
type Source = AgentModelSource;
const ModelProbeSchema = RunnerHealthResultSchema.pick({ efforts: true, effort: true, fast: true });
type ModelProbe = z.infer<typeof ModelProbeSchema>;
type Principal = { workspaceId: string; userId: string };
type ModelSelection = { agent: string | null; model: string | null };
type ProbeCandidate = { source: Source; issueVm: boolean; need?: ProbeProfile };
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
const concrete = (q: Q, id: string) =>
  !["default", "auto"].includes(id.toLowerCase()) && !agentFacts(q, id.toLowerCase());

function compareVersions(left: readonly number[], right: readonly number[]): number {
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0);
    if (difference) return difference;
  }
  return 0;
}

export function resolveModelFamily(
  value: string,
  catalogIds: readonly string[],
  modelFamily: AgentFacts["modelFamily"],
): string {
  if (!modelFamily || catalogIds.includes(value)) return value;
  const family = value.toLowerCase();
  let selected = value;
  let newest: readonly number[] | undefined;
  for (const id of catalogIds) {
    const match = modelFamily(id);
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
  const { agent, provider, model, effort } = profile;
  const modelFamily = agentFacts(q, agent)?.modelFamily;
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
    // Why: The provider's own list has the model. A runner's catalog only names the agent's own.
    if (
      needsProviderRoute(q, profile) ||
      (signInsForModel(q, agent, model).length > 0 && effort === undefined)
    )
      return (yield* preview(q, { ...request, profile: { agent, provider, model } })).length
        ? profile
        : "no usable agent account for the model";
    const candidates = yield* preview(q, { ...request, profile: { agent, provider, model: null } });
    if (!candidates.length) return "no usable agent account";
    if (model === null && effort === undefined) return profile;
    const listed = new Set<string>();
    const supported = new Map<string, Set<string>>();
    for (const runner of candidates) {
      const row = yield* latestModelCatalogRowSteps(q, runner.id, agent);
      if (!row) continue;
      const header = RunnerHealthResultSchema.parse(JSON.parse(row.resultJson));
      const ids = model === null ? [header.identity?.model] : header.models?.map(({ id }) => id);
      const alias =
        model === null ? undefined : catalogModelId(model, header.models ?? [], modelFamily);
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
    const listedModel = resolveModelFamily(model, [...listed], modelFamily);
    const selected = resolveModelFamily(model, [...supported.keys()], modelFamily);
    const concreteModel = supported.has(selected) ? selected : listedModel;
    const runners = supported.get(concreteModel);
    if (!runners)
      return listed.has(concreteModel)
        ? "the model has no matching probed effort"
        : "the model is missing from eligible runners' probed catalogs";
    const matching = yield* preview(q, {
      ...request,
      profile: { agent, provider, model: concreteModel },
    });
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
  agents?: () => readonly AgentProvider[];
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
  /* Invariant: The current time, never the list's own. A copied list is older than the work that waits for it. */
  function* wakeWaitingSteps(q: Q, runnerId: string) {
    if (yield* wakeRunnerSlotWaitsSteps(q, runnerId, now()))
      afterCommit(q, () => emitJobReady(store));
  }
  async function receive(runnerId?: string) {
    const pending = await store.run((q) => pendingAgentModelProbesSteps(q, runnerId));
    for (const probe of pending) {
      if (!probe.resultJson && probe.expiresAt > now()) continue;
      await store.transaction(function* (q) {
        if (!(yield* finishAgentModelProbeSteps(q, probe.commandId, now()))) return;
        if (modelProbeSaves(probe)) {
          yield* saveAgentModelCatalogSteps(q, {
            runnerId: probe.runnerId,
            userId: probe.userId,
            agent: probe.agent,
            model: probe.model,
            resultJson: probe.resultJson!,
            updatedAt: now(),
            accountId: probe.accountId,
          });
          yield* wakeWaitingSteps(q, probe.runnerId);
          return;
        }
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
    for (const { payload } of yield* queuedModelWaitsSteps(q)) {
      const probe = runnerCapacityWait(payload)?.modelProbe;
      for (const id of probe?.runnerIds ?? [])
        if (runnerId === undefined || id === runnerId)
          add(id, [{ agent: probe!.agent, model: null }]);
    }
    const ranked: Array<{ source: Source; lastAt: number; priority: number }> = [];
    const itemAgents = new Map<string, ReadonlySet<string> | null>();
    for (const source of yield* agentModelSourcesSteps(q, now(), undefined, runnerId)) {
      // Why: Only Paws' own agents have a model probe on the runner.
      if (!ownAgent(q, source.agent)) continue;
      if (!itemAgents.has(source.runnerId))
        itemAgents.set(source.runnerId, yield* issueVmReadyAgentsSteps(q, source.runnerId));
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
    return [...Map.groupBy(sources, (source) => source.runnerId)].map(([id, group]) => {
      const issueVm = itemAgents.get(id) !== null;
      return [
        ...Map.groupBy(needs.get(id) ?? [], ({ agent, model, effort }) =>
          JSON.stringify([agent, model, effort]),
        )
          .values()
          .flatMap(([need]) =>
            group.flatMap((source) =>
              source.agent === need!.agent ? [{ source, issueVm, need }] : [],
            ),
          ),
        ...group.map((source) => ({ source, issueVm })),
      ];
    });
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
    const ids = (catalog?.models ?? []).map(({ id }) => id).filter((id) => concrete(q, id));
    const modelFamily = agentFacts(q, source.agent)?.modelFamily;
    const eligible = new Set<string>();
    for (const { agent, model } of need ? [need] : yield* modelsInUse()) {
      if (agent === source.agent && model && concrete(q, model))
        eligible.add(
          catalogModelId(model, catalog?.models ?? [], modelFamily) ??
            resolveModelFamily(model, ids, modelFamily),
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
      const dueNow = () => dueSteps(q, candidate, () => modelsInUse(source.workspaceId));
      let due = yield* dueNow();
      if (due === undefined) continue;
      const fits = function* (provider: string | undefined) {
        return yield* resolveRunnerAccountSteps(q, { id: source.runnerId }, source.workspaceId, {
          agent: source.agent,
          provider,
          model: null,
          purpose: "helper",
          catalog: false,
          at: now(),
        });
      };
      let fit = yield* fits(undefined);
      // Why: Only the agent's own sign-in or its maker's key lists the agent's own models.
      const ownProvider = q.inference?.agent(source.agent)?.ownProvider;
      if ("reason" in fit && ownProvider) fit = yield* fits(ownProvider);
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
      if (
        candidate.issueVm &&
        (yield* copyAgentModelCatalogSteps(
          q,
          { ...source, accountId: fit.account.accountId },
          { list: now() - refreshMs, model: now() - modelRefreshMs },
        ))
      ) {
        yield* wakeWaitingSteps(q, source.runnerId);
        due = yield* dueNow();
        if (due === undefined) continue;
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
    await receive(runnerId);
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
  const { store } = options;
  const now = options.now ?? Date.now;
  const catalogsByQuery = new WeakMap<object, Map<string, AgentModelCatalog[]>>();
  const { agents = () => [] } = options;
  let added: ReadonlyMap<string, readonly string[]> = new Map();
  let addedAt = 0;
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
    const merged = await download(MODELS_DEV_URL, (document) =>
      modelsDevAdditions(document, agents()),
    );
    if (merged) [added, addedAt] = [merged, now()];
  }
  function* payerAccountsSteps(q: Q, { workspaceId, userId }: Principal) {
    const { payer } = yield* workAccountPolicySteps(q, { workspaceId, requesterId: userId });
    return yield* agentAccountOverviewSteps(q, workspaceId, now(), payer.ownerUserId);
  }
  function* readSteps(
    q: Q,
    principal: { workspaceId: string; userId: string },
  ): Steps<AgentModelCatalog[]> {
    const key = JSON.stringify([principal.workspaceId, principal.userId]);
    const scope = q.transactionScope ?? q;
    let catalogsByPrincipal = catalogsByQuery.get(scope);
    if (!catalogsByPrincipal) {
      catalogsByPrincipal = new Map();
      catalogsByQuery.set(scope, catalogsByPrincipal);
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
    const signedIn = (yield* payerAccountsSteps(q, principal)).filter(
      (account) => account.enabled && account.credential,
    );
    const signInModels = (agent: string) =>
      (q.signIns?.(agent) ?? [])
        .filter(({ id }) => signedIn.some((a) => a.agent === agent && a.signIn?.id === id))
        .flatMap(({ models = [] }) => models)
        .map((id) => ({ id, name: id, longContext: false, efforts: null, defaultEffort: null }));
    for (const agent of q.agentProviders?.().keys() ?? []) {
      const header = newest.get(`${agent}\n`);
      if (!header) {
        const choices = (ids: string[]) => ids.map((id) => ({ id, name: id }));
        const provider = agents().find(({ definition }) => definition.name === agent);
        const defaults = provider && defaultModels(provider, added.get(agent));
        if (!defaults) {
          const empty = { efforts: [], defaultModel: null, updatedAt: addedAt };
          if (signInModels(agent).length) catalogs.push({ agent, ...empty, models: [] });
          continue;
        }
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
          .filter((model) => concrete(q, model.id))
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
      models.push(
        ...signInModels(agent).filter(({ id }) => !models.some((model) => model.id === id)),
      );
    catalogsByPrincipal.set(key, catalogs);
    return catalogs;
  }
  return {
    refreshDefaults,
    readSteps,
    read: (principal: { workspaceId: string; userId: string }) =>
      store.run((q) => readSteps(q, principal)),
    async browser(request: Request, principal: { workspaceId: string; userId: string }) {
      if (request.method !== "GET") return send(modelsContract, 405, { error: "Use GET." });
      try {
        return send(modelsContract, 200, {
          catalogs: await store.run((q) => readSteps(q, principal)),
        });
      } catch (caughtError1) {
        if (caughtError1 instanceof ContractResponseError) throw caughtError1;
        journalCaught(caughtError1, "runner-models.browser.json", null);
        return send(modelsContract, 403, { error: "Agent model choices are unavailable." });
      }
    },
  };
}
