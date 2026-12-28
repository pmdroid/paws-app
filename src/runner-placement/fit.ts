import type { RunnerAccountLimit } from "../core";
import { repositoryIdOf } from "../core";
import { matchingAccounts } from "./account-route";
import { itemWorkPlacementSteps } from "./session";
import {
  previewRunnerPlacementSteps,
  PlacementUnavailableError,
  type PlacementPrecomputed,
} from "./placement";
import {
  agentAccountSignInMethodSteps,
  bindingAccountHealthSteps,
  getAgentAccountSteps,
  getRunnerSteps,
  holderSignInsSteps,
  runnerAgentCurrentVersionSteps,
  getWorkItemRepositorySteps,
  itemRunProfileSteps,
  latestModelCatalogRowSteps,
  localRepositoryNamesSteps,
  runnerAgentBindingsSteps,
  modelUnofferedReason,
  modelsNotProbedReason,
  recentFinishedAgentModelProbesSteps,
  runnerAccountUnsupportedSteps,
  runnerRepositoryRefusalSteps,
  runnerSlotFreeSteps,
  slotWaitRunnersSteps,
  type RunnerCapacityWaitState,
  type ItemRunnerVerdict,
  runnerVerdictsOnly,
  type ItemRunnerVerdicts,
  type ItemRunnerVerdictsOutcome,
  type PlacementRefusalCode,
  type Db,
  type Q,
  type Steps,
  workAccountPolicySteps,
} from "../db";
import {
  catalogModelId,
  legacyAgent,
  RunnerHealthResultSchema,
  type RunnerCodingAgent,
} from "../runner-protocol";
import {
  bindingReadinessSteps,
  BINDING_REASON_TEXT,
  type BindingUnavailableReason,
} from "./account-health";
import {
  eligibleReasonText,
  eligibleRefusalCode,
  eligibleRunnersSteps,
  isInRunnerScope,
  itemOwnerScopeOutcomeSteps,
} from "./eligible";
import type { EligibleRunner, PlacementAccount, PlacementPurpose, PlacementRequest } from "./index";

export type AccountRefusal = {
  reason: string;
  code?: BindingUnavailableReason | "account-home" | "model" | "not_signed_in" | "repository";
  until?: number;
  account?: string;
  resetsAt?: number | null;
  refusals?: AccountRefusal[];
  models?: string[];
};
export type AccountFit = { account: PlacementAccount; low: boolean };

const ACCOUNT_REFUSAL_CODES: Partial<
  Record<NonNullable<AccountRefusal["code"]>, PlacementRefusalCode>
> = {
  busy: "account_concurrency_limit",
  exhausted: "quota_cooldown",
  model: "model_not_offered",
  "runner-fault": "runner_fault",
};

export function accountRefusalCode(refusal: AccountRefusal): PlacementRefusalCode {
  if (refusal.code === "not_signed_in") return refusal.code;
  return (refusal.code && ACCOUNT_REFUSAL_CODES[refusal.code]) ?? "other";
}
type SignInRunner = Pick<EligibleRunner, "id">;
type SignInInput = {
  agent: RunnerCodingAgent;
  model: string | null | undefined;
  purpose: PlacementPurpose;
  at: number;
  itemId?: string;
  // Invariant: Left out only when no work is placed, as for a model probe.
  requesterId?: string;
  admitting?: boolean;
  exceptCommandId?: string;
  excludeBindingIds?: readonly string[];
  preferredAccountId?: string;
  bindingId?: string;
  role?: "implementer" | "reviewer";
  catalog?: boolean;
};

export function* repositoryRejectionSteps(
  q: Q,
  runnerId: string,
  repository: string,
): Steps<string | null> {
  const refusal = yield* runnerRepositoryRefusalSteps(q, runnerId, repository);
  if (!refusal) return null;
  return refusal.list === "admin"
    ? "repository not allowed on the runner's page"
    : "repository not allowed in the runner's host config";
}

export function* runnerModelCatalogSteps(
  q: Q,
  runnerId: string,
  agent: string,
): Steps<{
  models: string[];
  entries: Array<{ id: string; name: string }>;
  updatedAt: number;
  agentVersion: string | null;
} | null> {
  const row = yield* latestModelCatalogRowSteps(q, runnerId, agent);
  if (!row) return null;
  const parsed = RunnerHealthResultSchema.safeParse(JSON.parse(row.resultJson));
  const entries = parsed.success ? (parsed.data.models ?? []) : [];
  const models = entries.map((entry) => entry.id);
  return { models, entries, updatedAt: row.updatedAt, agentVersion: row.agentVersion };
}

export const openRouterModel = (agent: string, model: string | null | undefined) =>
  agent === "opencode" && (model?.startsWith("openrouter/") ?? false);

export const MODEL_PROBE_FAILURE_STREAK = 3;

export function modelProbeSaves(probe: { model: string; resultJson: string | null }): boolean {
  if (!probe.resultJson) return false;
  const result = RunnerHealthResultSchema.safeParse(JSON.parse(probe.resultJson)).data;
  return (
    result?.stopReason === "end_turn" &&
    result.agentExited &&
    !result.authRequired &&
    !result.cancelled &&
    !result.timedOut &&
    !result.errorMessage &&
    !!result.models?.length &&
    (!probe.model || result.identity?.model === probe.model)
  );
}

export function* modelProbeFailuresSteps(
  q: Q,
  runnerId: string,
  agent: string,
): Steps<{ count: number; lastError: string }> {
  const probes = yield* recentFinishedAgentModelProbesSteps(
    q,
    runnerId,
    agent,
    MODEL_PROBE_FAILURE_STREAK + 1,
  );
  const saved = probes.findIndex(modelProbeSaves);
  const count = saved === -1 ? probes.length : saved;
  const last = probes[0]?.resultJson;
  const error = last
    ? RunnerHealthResultSchema.safeParse(JSON.parse(last)).data?.errorMessage
    : undefined;
  return { count, lastError: error ?? "no result before the probe expired" };
}

function* notProbedSteps(q: Q, runnerId: string, agent: string): Steps<AccountRefusal> {
  const failures = yield* modelProbeFailuresSteps(q, runnerId, agent);
  const reason =
    failures.count < MODEL_PROBE_FAILURE_STREAK
      ? modelsNotProbedReason(agent)
      : `${modelsNotProbedReason(agent)}; the last ${MODEL_PROBE_FAILURE_STREAK} probes failed: ${failures.lastError}`;
  return { reason, code: "model" };
}

/* Why: Only accounts of these sign-ins run the model, so a runner's own model list doesn't show it. */
export const signInsForModel = (q: Q, agent: string, model: string | null | undefined) =>
  (model && q.signIns?.(agent)?.filter(({ models }) => models?.includes(model))) || [];

export function* modelRefusalSteps(
  q: Q,
  runnerId: string,
  agent: string,
  model: string | null | undefined,
  routed: boolean,
): Steps<AccountRefusal | null> {
  const version = yield* runnerAgentCurrentVersionSteps(q, runnerId, agent);
  // Why: Installed plugin programs have no built-in model probe. A named model still needs a catalog.
  if (version && !model && !legacyAgent(agent) && q.agentProviders?.()?.has(agent)) return null;
  const catalog = yield* runnerModelCatalogSteps(q, runnerId, agent);
  if (version && catalog && catalog.agentVersion !== version)
    return yield* notProbedSteps(q, runnerId, agent);
  if (signInsForModel(q, agent, model).length) return null;
  if (routed && openRouterModel(agent, model)) return null;
  if (!catalog && (model || version)) return yield* notProbedSteps(q, runnerId, agent);
  if (model && catalog && !catalogModelId(model, catalog.entries))
    return { reason: modelUnofferedReason(agent, model), code: "model", models: catalog.models };
  return null;
}

/* Invariant: Null when the run stored no settings of the agent, so nobody can tell. */
function* runSettingOnSteps(
  q: Q,
  itemId: string,
  agent: string,
  setting: string,
): Steps<boolean | null> {
  const profile = (yield* itemRunProfileSteps(q, itemId)) as {
    repositoryConfig?: { kind?: string };
    pluginInputs?: { pluginId: string; values: Record<string, unknown> }[];
  } | null;
  if (profile?.repositoryConfig?.kind === "unavailable") return false;
  const input = profile?.pluginInputs?.find(
    ({ pluginId }) => pluginId === `agent-provider:${agent}`,
  );
  return input ? input.values[setting] === true : null;
}

function* signInRefusalSteps(
  q: Q,
  agent: string,
  accountId: string,
  model: string | null | undefined,
  itemId: string | undefined,
  admitting = false,
): Steps<AccountRefusal | null> {
  const stored = yield* agentAccountSignInMethodSteps(q, accountId);
  const signIn = q.signIns?.(agent)?.find(({ id }) => id === stored);
  const only = signInsForModel(q, agent, model);
  if (only.length && !only.some(({ id }) => id === stored))
    return { reason: `${model} needs an account with ${only[0]!.label}`, code: "model" };
  if (!signIn) return null;
  const { label, models, neededSetting } = signIn;
  if (model && models && !models.includes(model))
    return { reason: `an account with ${label} runs only that sign-in's models`, code: "model" };
  if (!neededSetting) return null;
  const on = itemId ? yield* runSettingOnSteps(q, itemId, agent, neededSetting) : false;
  if (on === false || (on === null && !admitting))
    return {
      reason:
        on === false
          ? `the repository or workspace refuses accounts with ${label}`
          : `accounts with ${label} run only work that stored its settings`,
      code: "repository",
    };
  return null;
}

export function* resolveRunnerAccountSteps(
  q: Q,
  runner: SignInRunner,
  workspaceId: string,
  input: SignInInput,
  checks: {
    apiKeySteps?: (q: Q, accountId: string) => Steps<boolean>;
  } = {},
): Steps<AccountFit | AccountRefusal> {
  const { apiKeySteps } = checks;
  const routed = apiKeySteps && openRouterModel(input.agent, input.model) ? apiKeySteps : null;
  const policy = yield* workAccountPolicySteps(q, {
    workspaceId,
    requesterId: input.requesterId ?? null,
    itemId: input.itemId,
  });
  const eligible = (yield* runnerAgentBindingsSteps(q, {
    workspaceId,
    runnerId: runner.id,
    agent: input.agent,
  })).filter(policy.mayPay);
  const ownerUserId = eligible[0]?.ownerUserId;
  const accounts =
    ownerUserId && (input.agent === "claude" || input.agent === "codex")
      ? matchingAccounts(
          yield* holderSignInsSteps(q, { ...policy.payer, ownerUserId }, input.agent),
          input.model,
          input.preferredAccountId ??
            eligible.find((a) => a.binding.id === input.bindingId)?.binding.accountId,
        )
      : null;
  const bindings = eligible.flatMap(({ binding }) =>
    !accounts || accounts.includes(binding.accountId) ? [binding] : [],
  );
  if (accounts && !bindings.length)
    return {
      reason: "The selected account and model are unavailable on this runner.",
      code: "model",
    };
  if (input.preferredAccountId)
    bindings.sort(
      (a, b) =>
        Number(b.accountId === input.preferredAccountId) -
        Number(a.accountId === input.preferredAccountId),
    );
  if (!bindings.length) return { reason: "agent not signed in", code: "not_signed_in" };
  const refusals: AccountRefusal[] = [];
  for (const binding of bindings) {
    if (
      input.excludeBindingIds?.includes(binding.id) ||
      (input.bindingId && input.bindingId !== binding.id)
    )
      continue;
    if (routed && !(yield* routed(q, binding.accountId))) {
      refusals.push({ reason: "OpenRouter models need an API-key account", code: "model" });
      continue;
    }
    const signInRefusal = yield* signInRefusalSteps(
      q,
      input.agent,
      binding.accountId,
      input.model,
      input.itemId,
      input.admitting,
    );
    if (signInRefusal) {
      refusals.push(signInRefusal);
      continue;
    }
    const homeless = yield* runnerAccountUnsupportedSteps(q, runner.id, binding.id, input.agent);
    if (homeless) {
      refusals.push(
        homeless === "The runner has not reported this account binding"
          ? { reason: "agent not signed in", code: "not_signed_in" }
          : { reason: homeless, code: "account-home" },
      );
      continue;
    }
    const readiness = yield* bindingReadinessSteps(q, {
      bindingId: binding.id,
      model: input.model,
      now: input.at,
      purpose: input.purpose,
      runnerCapacity: false,
      exceptCommandId: input.exceptCommandId,
    });
    if (readiness.ready) {
      const refusal =
        input.catalog === false
          ? null
          : yield* modelRefusalSteps(q, runner.id, input.agent, input.model, !!routed);
      if (refusal) return refusal;
      return {
        account: { accountId: binding.accountId, bindingId: binding.id, named: true },
        low: readiness.low,
      };
    }
    refusals.push({
      reason:
        readiness.reason === "busy"
          ? "account at its concurrency limit"
          : BINDING_REASON_TEXT[readiness.reason],
      code: readiness.reason === "runtime-unavailable" ? "runner-fault" : readiness.reason,
      ...(readiness.until !== null ? { until: readiness.until } : {}),
      ...(readiness.reason === "exhausted"
        ? {
            account: (yield* getAgentAccountSteps(q, workspaceId, binding.accountId)).label,
            resetsAt:
              (yield* bindingAccountHealthSteps(q, binding.id, input.model)).find(
                (row) => row.state === "exhausted",
              )?.resetsAt ?? null,
          }
        : {}),
    });
  }
  const first = refusals.find((r) => r.code === "busy") ?? refusals[0];
  return { ...(first ?? { reason: "agent not signed in" }), refusals };
}

type SignInChecks = NonNullable<Parameters<typeof resolveRunnerAccountSteps>[4]> & {
  restoreForRun?: (runId: string, agent: string) => PlacementRequest["restore"];
};

export function* accountLimitClearedSteps(
  q: Q,
  limit: RunnerAccountLimit,
  now: number,
  checks: SignInChecks = {},
): Steps<boolean> {
  const runner = yield* getRunnerSteps(q, limit.runnerId);
  if (!runner) return true;
  const fit = yield* resolveRunnerAccountSteps(
    q,
    runner,
    runner.workspaceId,
    { ...limit, agent: limit.agent as RunnerCodingAgent, at: now },
    checks,
  );
  return !("reason" in fit) || fit.code !== "busy";
}
export function* capacityWaitReadySteps(
  q: Q,
  runId: string,
  waited: RunnerCapacityWaitState,
  now: number,
  accountChecks?: SignInChecks,
): Steps<boolean> {
  const runners = yield* slotWaitRunnersSteps(q, runId, waited, now);
  const slotWaits = runners.filter(
    (id) => !waited.accountLimits?.some((limit) => limit.runnerId === id),
  );
  if (
    (!runners.length || slotWaits.length) &&
    (yield* runnerSlotFreeSteps(q, slotWaits, now, runId))
  )
    return true;
  for (const limit of waited.accountLimits ?? [])
    if (
      runners.includes(limit.runnerId) &&
      (yield* runnerSlotFreeSteps(q, [limit.runnerId], now, runId)) &&
      (yield* accountLimitClearedSteps(q, limit, now, accountChecks))
    )
      return true;
  return false;
}
type ItemRunnerProfile = {
  itemId: string;
  agent: string;
  model?: string | null;
  now: number;
  repository?: { owner: string; repo: string };
  role?: "implementer" | "reviewer";
};

function* runnerVerdictsSteps(q: Q, input: ItemRunnerProfile, checks: SignInChecks = {}) {
  const scope = yield* itemOwnerScopeOutcomeSteps(q, input.itemId);
  if ("missing" in scope) return scope;
  const binding = (yield* getWorkItemRepositorySteps(q, input.itemId)) ?? input.repository;
  const repository = binding ? repositoryIdOf(binding) : null;
  const eligible = yield* eligibleRunnersSteps(q, {
    ...scope,
    agent: input.agent,
    purpose: "work",
    now: input.now,
    includeRevoked: true,
  });
  const repositoryRefusals = new Map<string, string | null>();
  const accountFits = new Map<string, AccountFit | AccountRefusal>();
  const runners: ItemRunnerVerdict[] = [];
  for (const runner of eligible) {
    if (!isInRunnerScope(runner.reason)) continue;
    const name = (yield* getRunnerSteps(q, runner.id))?.name ?? runner.id;
    const verdict = (
      rejection: string | null,
      hostConfig: ItemRunnerVerdict["hostConfig"],
      code: PlacementRefusalCode = "other",
    ): ItemRunnerVerdict => ({
      id: runner.id,
      name,
      rejection,
      ...(rejection === null ? {} : { code }),
      hostConfig,
    });
    if (!runner.eligible) {
      runners.push(
        verdict(
          eligibleReasonText(runner),
          runner.reason === "agent-not-signed-in" || runner.reason === "auth-expired"
            ? "sign-in"
            : null,
          eligibleRefusalCode(runner.reason),
        ),
      );
      continue;
    }
    const refused = repository ? yield* repositoryRejectionSteps(q, runner.id, repository) : null;
    if (repository) repositoryRefusals.set(runner.id, refused);
    if (refused) {
      runners.push(
        verdict(
          refused,
          (yield* runnerRepositoryRefusalSteps(q, runner.id, repository!))?.list === "host"
            ? "repository"
            : null,
        ),
      );
      continue;
    }
    const fit = yield* resolveRunnerAccountSteps(
      q,
      runner,
      scope.workspaceId,
      {
        agent: input.agent as RunnerCodingAgent,
        model: input.model,
        purpose: "work",
        role: input.role ?? "implementer",
        at: input.now,
        itemId: input.itemId,
        requesterId: scope.ownerUserId,
        admitting: true,
      },
      checks,
    );
    accountFits.set(runner.id, fit);
    if (!("reason" in fit)) {
      runners.push(verdict(null, null));
      continue;
    }
    const cooling = (fit.refusals ?? [fit])
      .filter((refusal) => refusal.code === "exhausted")
      .sort((a, b) => (a.resetsAt ?? Infinity) - (b.resetsAt ?? Infinity))[0];
    runners.push({
      ...verdict(fit.reason, null, accountRefusalCode(fit)),
      ...(fit.models ? { models: fit.models } : {}),
      ...(fit.code === "exhausted" && cooling
        ? {
            cooldown: {
              account: cooling.account ?? "an agent account",
              until: cooling.resetsAt ?? null,
            },
          }
        : {}),
    });
  }
  const precomputed: PlacementPrecomputed = { eligible, repositoryRefusals, accountFits };
  return { repository, runners, precomputed };
}

export function* itemRunnerVerdictsSteps(
  q: Q,
  store: Db,
  input: ItemRunnerProfile,
  checks: SignInChecks = {},
): Steps<ItemRunnerVerdicts | null> {
  return runnerVerdictsOnly(yield* itemRunnerVerdictsOutcomeSteps(q, store, input, checks));
}

export function* itemRunnerVerdictsOutcomeSteps(
  q: Q,
  store: Db,
  input: ItemRunnerProfile,
  checks: SignInChecks = {},
): Steps<ItemRunnerVerdictsOutcome> {
  const found = yield* runnerVerdictsSteps(q, input, checks);
  if ("missing" in found) return found;
  const { repository, precomputed } = found;
  let order: string[];
  const placement = yield* itemWorkPlacementSteps(q, input.itemId, input.agent);
  const runners = found.runners.filter(({ id }) => id !== placement.handedOverFrom);
  let sessionWaitRunnerId: string | undefined;
  const reasons = new Map<string, { detail: string; code: PlacementRefusalCode }>();
  try {
    /* Why: A new instance is safe here: session grace is kept per database, so this does not
     * restart it.
     */
    order = (yield* previewRunnerPlacementSteps(
      q,
      { store, now: () => input.now, ...checks },
      {
        itemId: input.itemId,
        repository: input.repository,
        profile: { agent: input.agent as RunnerCodingAgent, model: input.model },
        role: input.role ?? "implementer",
        purpose: "work",
        ...placement,
        onSessionWait: (id) => {
          sessionWaitRunnerId = id;
        },
        restore: placement.runId ? checks.restoreForRun?.(placement.runId, input.agent) : undefined,
        onRejected: ({ runnerId, code, detail }) => {
          if (!reasons.has(runnerId)) reasons.set(runnerId, { detail, code });
        },
      },
      precomputed,
    )).map((r) => r.id);
  } catch (error) {
    if (error instanceof PlacementUnavailableError) return error.missing;
    throw error;
  }
  for (const runner of runners)
    if (
      !order.includes(runner.id) &&
      (runner.rejection === null || (runner.models && reasons.has(runner.id)))
    ) {
      const reason = reasons.get(runner.id);
      if (reason && reason.detail !== runner.rejection) delete runner.models;
      runner.rejection = reason?.detail ?? "not available for this placement";
      runner.code = reason?.code ?? "other";
    }
  runners.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  return {
    repository:
      repository &&
      ((yield* localRepositoryNamesSteps(q, [repository])).get(repository) ?? repository),
    agent: input.agent,
    model: input.model ?? null,
    runners,
    ...(sessionWaitRunnerId ? { sessionWaitRunnerId } : {}),
  };
}
