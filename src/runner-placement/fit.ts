import type { RunnerAccountLimit } from "../core";
import { itemWorkPlacementSteps } from "./session";
import {
  previewRunnerPlacementSteps,
  PlacementUnavailableError,
  type PlacementPrecomputed,
} from "./placement";
import {
  accountSlotsInUseSteps,
  agentAccountSignInMethodSteps,
  agentCredentialCiphertextSteps,
  bindingAccountHealthSteps,
  getAgentAccountSteps,
  getRunnerSteps,
  pendingRunnerAgentUpdatesSteps,
  runnerAgentCurrentVersionSteps,
  getWorkItemRepositorySteps,
  itemAllowsGoogleAiPlanSteps,
  latestModelCatalogRowSteps,
  listAgentBindingsSteps,
  modelUnofferedReason,
  modelsNotProbedReason,
  recentFinishedAgentModelProbesSteps,
  runnerAccountUnsupportedSteps,
  runnerRepositoryRefusalSteps,
  runnerSlotFreeSteps,
  slotWaitRunnersSteps,
  type RunnerCapacityWaitState,
  type ItemRunnerVerdict,
  runnerPausePeriodSteps,
  unboundSignedInAccountsSteps,
  runnerVerdictsOnly,
  type ItemRunnerVerdicts,
  type ItemRunnerVerdictsOutcome,
  type PlacementRefusalCode,
  type Db,
  type Q,
  type Steps,
} from "../db";
import {
  CENTRAL_CREDENTIAL_AGENTS,
  catalogModelId,
  googleAiPlanModel,
  RunnerHealthResultSchema,
  type RunnerCodingAgent,
} from "../runner-protocol";
import {
  accountHealthBlockSteps,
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
  itemOwnerScopeSteps,
} from "./eligible";
import type { EligibleRunner, PlacementAccount, PlacementPurpose } from "./index";

export type AccountRefusal = {
  reason: string;
  code?:
    | BindingUnavailableReason
    | "account-home"
    | "model"
    | "not_signed_in"
    | "upgrading"
    | "repository";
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
};

export function accountRefusalCode(refusal: AccountRefusal): PlacementRefusalCode {
  if (refusal.code === "not_signed_in" || refusal.code === "upgrading") return refusal.code;
  return (refusal.code && ACCOUNT_REFUSAL_CODES[refusal.code]) ?? "other";
}
type SignInRunner = Pick<EligibleRunner, "id">;
type SignInInput = {
  agent: RunnerCodingAgent;
  model: string | null | undefined;
  purpose: PlacementPurpose;
  at: number;
  itemId?: string;
  admitting?: boolean;
  exceptCommandId?: string;
  excludeBindingIds?: readonly string[];
  bindingId?: string;
  role?: "implementer" | "reviewer";
  catalog?: boolean;
  homeReported?: boolean;
  checkPaused?: boolean;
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

export function* modelRefusalSteps(
  q: Q,
  runnerId: string,
  agent: string,
  model: string | null | undefined,
  routed: boolean,
  at: number,
): Steps<AccountRefusal | null> {
  const version = yield* runnerAgentCurrentVersionSteps(q, runnerId, agent);
  const catalog = yield* runnerModelCatalogSteps(q, runnerId, agent);
  const updating =
    version !== null &&
    (yield* pendingRunnerAgentUpdatesSteps(q, at, { runnerId, agent })).some(
      (update) => !update.stalled,
    );
  if (updating) return { reason: `${agent} is updating on this runner`, code: "upgrading" };
  if (version && catalog && catalog.agentVersion !== version)
    return yield* notProbedSteps(q, runnerId, agent);
  if (googleAiPlanModel(model)) return null;
  if (routed && openRouterModel(agent, model)) return null;
  if (!catalog && (model || version)) return yield* notProbedSteps(q, runnerId, agent);
  if (model && catalog && !catalogModelId(model, catalog.entries))
    return { reason: modelUnofferedReason(agent, model), code: "model", models: catalog.models };
  return null;
}

function* googleAiPlanRefusalSteps(
  q: Q,
  accountId: string,
  model: string | null | undefined,
  itemId: string | undefined,
  admitting = false,
): Steps<AccountRefusal | null> {
  const plan = (yield* agentAccountSignInMethodSteps(q, accountId)) === "google-ai-plan";
  if (!plan)
    return googleAiPlanModel(model)
      ? { reason: "Google AI plan models need a Google AI plan account", code: "model" }
      : null;
  if (model && !googleAiPlanModel(model))
    return { reason: "a Google AI plan account runs only Google AI plan models", code: "model" };
  const allowed = itemId ? yield* itemAllowsGoogleAiPlanSteps(q, itemId) : false;
  if (allowed === false || (allowed === null && !admitting))
    return {
      reason:
        allowed === false
          ? "the repository refuses Google AI plan accounts"
          : "Google AI plan accounts run only items whose repository settings are stored",
      code: "repository",
    };
  return null;
}

export const RETRO_ACCOUNT_CHECKS = {
  purpose: "work",
  catalog: false,
  homeReported: true,
} as const satisfies Partial<SignInInput>;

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
  const bindings = (yield* listAgentBindingsSteps(q, workspaceId)).filter(
    (binding) =>
      binding.runnerId === runner.id && binding.agent === input.agent && binding.removedAt === null,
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
    const planRefusal = yield* googleAiPlanRefusalSteps(
      q,
      binding.accountId,
      input.model,
      input.itemId,
      input.admitting,
    );
    if (planRefusal) {
      refusals.push(planRefusal);
      continue;
    }
    const homeless = yield* runnerAccountUnsupportedSteps(q, runner.id, binding.id, input.agent, {
      reported: input.homeReported,
    });
    if (homeless) {
      refusals.push(
        !input.homeReported && homeless === "The runner has not reported this account binding"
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
      checkPaused: input.checkPaused,
      exceptCommandId: input.exceptCommandId,
    });
    if (readiness.ready) {
      const refusal =
        input.catalog === false
          ? null
          : yield* modelRefusalSteps(q, runner.id, input.agent, input.model, !!routed, input.at);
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
      code: readiness.reason,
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

type SignInChecks = NonNullable<Parameters<typeof resolveRunnerAccountSteps>[4]>;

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

function* canBindOnResumeSteps(
  q: Q,
  runnerId: string,
  scope: { workspaceId: string; ownerUserId: string },
  input: ItemRunnerProfile,
  checks: SignInChecks,
) {
  const { workspaceId, ownerUserId } = scope;
  const agent = input.agent as RunnerCodingAgent;
  const { model, now } = input;
  const routed = checks.apiKeySteps && openRouterModel(agent, model) ? checks.apiKeySteps : null;
  for (const { id: accountId, concurrency } of yield* unboundSignedInAccountsSteps(
    q,
    workspaceId,
    ownerUserId,
    runnerId,
    agent,
  )) {
    const account = { accountId };
    if (yield* runnerAccountUnsupportedSteps(q, runnerId, account, agent)) continue;
    if (
      CENTRAL_CREDENTIAL_AGENTS.includes(agent) &&
      !(yield* agentCredentialCiphertextSteps(q, accountId))?.ciphertext
    )
      continue;
    if (routed && !(yield* routed(q, accountId))) continue;
    if (yield* googleAiPlanRefusalSteps(q, accountId, model, input.itemId, true)) continue;
    const modelRefusal = yield* modelRefusalSteps(q, runnerId, agent, model, !!routed, now);
    if (
      modelRefusal &&
      (modelRefusal.code !== "model" || (yield* runnerModelCatalogSteps(q, runnerId, agent)))
    )
      continue;
    const health = yield* bindingAccountHealthSteps(
      q,
      { ...account, workspaceId, agent, runnerId },
      model,
    );
    if (yield* accountHealthBlockSteps(q, account, health, now, "work")) continue;
    if (concurrency !== null && (yield* accountSlotsInUseSteps(q, accountId, now)) >= concurrency)
      continue;
    return true;
  }
  return false;
}

function* runnerVerdictsSteps(q: Q, input: ItemRunnerProfile, checks: SignInChecks = {}) {
  const scope = yield* itemOwnerScopeOutcomeSteps(q, input.itemId);
  if ("missing" in scope) return scope;
  const binding = (yield* getWorkItemRepositorySteps(q, input.itemId)) ?? input.repository;
  const repository = binding ? `${binding.owner}/${binding.repo}` : null;
  const eligible = yield* eligibleRunnersSteps(q, {
    ...scope,
    agent: input.agent,
    purpose: "work",
    now: input.now,
    includeRevoked: true,
    checkPaused: true,
  });
  const repositoryRefusals = new Map<string, string | null>();
  const accountFits = new Map<string, AccountFit | AccountRefusal>();
  const runners: ItemRunnerVerdict[] = [];
  const resumable: ItemRunnerVerdict[] = [];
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
    if (!runner.eligible && !runner.readyWhenResumed) {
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
        checkPaused: runner.readyWhenResumed,
        at: input.now,
        itemId: input.itemId,
        admitting: true,
      },
      checks,
    );
    accountFits.set(runner.id, fit);
    if (
      !("reason" in fit) ||
      (runner.readyWhenResumed && (yield* canBindOnResumeSteps(q, runner.id, scope, input, checks)))
    ) {
      const result = runner.readyWhenResumed
        ? verdict("paused", null, "paused")
        : verdict(null, null);
      if (runner.readyWhenResumed) resumable.push(result);
      runners.push(result);
      continue;
    }
    const cooling = (fit.refusals ?? [fit])
      .filter((refusal) => refusal.code === "exhausted")
      .sort((a, b) => (a.resetsAt ?? Infinity) - (b.resetsAt ?? Infinity))[0];
    runners.push({
      ...verdict(
        fit.reason,
        runner.readyWhenResumed && fit.code === "not_signed_in" ? "sign-in" : null,
        accountRefusalCode(fit),
      ),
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
  const noOwnRunner = !eligible.some(
    (runner) =>
      runner.ownerId === scope.ownerUserId &&
      runner.isolation === "none" &&
      runner.reason !== "vm-host" &&
      runner.reason !== "revoked",
  );
  return { repository, runners, precomputed, resumable, noOwnRunner };
}

export function* itemRunnerVerdictsSteps(
  q: Q,
  store: Db,
  input: ItemRunnerProfile,
  checks: SignInChecks = {},
): Steps<ItemRunnerVerdicts | null> {
  return runnerVerdictsOnly(yield* itemRunnerVerdictsOutcomeSteps(q, store, input, checks));
}

/** Like `itemRunnerVerdictsSteps`, but says why there are no verdicts instead of null. */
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
  const runners = found.runners.filter(
    ({ id }) => id !== placement.handedOverFrom && !placement.excludeRunnerIds?.includes(id),
  );
  const pinnedRunnerId = placement.handedOverFrom ? undefined : placement.pinnedRunnerId;
  const pinned = new Set<string>();
  const reasons = new Map<string, { detail: string; code: PlacementRefusalCode }>();
  try {
    // A new instance is safe here: session grace is kept per database, so this does not restart it.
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
        onRejected: ({ runnerId, code, detail }) => {
          if (code === "pinned_elsewhere") pinned.add(runnerId);
          else if (!reasons.has(runnerId)) reasons.set(runnerId, { detail, code });
        },
      },
      precomputed,
    )).map((r) => r.id);
    // Like the runner backend: the run's runner first, then any other eligible one.
    const prefer = placement.preferRunnerId;
    if (prefer)
      order = [...order.filter((id) => id === prefer), ...order.filter((id) => id !== prefer)];
  } catch (error) {
    if (error instanceof PlacementUnavailableError) return error.missing;
    throw error;
  }
  const pin = pinnedRunnerId
    ? ((yield* getRunnerSteps(q, pinnedRunnerId))?.name ?? pinnedRunnerId)
    : null;
  for (const runner of runners)
    if (
      !order.includes(runner.id) &&
      (runner.rejection === null ||
        (runner.models && (reasons.has(runner.id) || pinned.has(runner.id))))
    ) {
      const reason = reasons.get(runner.id);
      const pinnedHere = pin && pinned.has(runner.id);
      if (pinnedHere || (reason && reason.detail !== runner.rejection)) delete runner.models;
      runner.rejection = pinnedHere
        ? `run pinned to ${pin}`
        : (reason?.detail ?? "not available for this placement");
      runner.code = pinnedHere ? "pinned_elsewhere" : (reason?.code ?? "other");
    }
  runners.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  const paused =
    order.length === 0 &&
    runners.find(
      (runner) =>
        found.resumable.includes(runner) && (!pinnedRunnerId || runner.id === pinnedRunnerId),
    );
  const runnerHold = paused
    ? {
        text: `Your runner ${paused.name} is paused. Resume it on the Runners page to start this issue.`,
        reminderKey: `paused-runner:${input.itemId}:${paused.id}:${yield* runnerPausePeriodSteps(q, paused.id)}`,
      }
    : undefined;
  return {
    repository,
    agent: input.agent,
    model: input.model ?? null,
    runners,
    ...(found.noOwnRunner ? { noOwnRunner: true } : {}),
    ...(runnerHold && { runnerHold }),
    ...(pinnedRunnerId ? { placementPinnedRunnerId: pinnedRunnerId } : {}),
    ...(pinnedRunnerId && order.length && order.every((id) => id === pinnedRunnerId)
      ? { pinnedRunnerId }
      : {}),
    ...(placement.needsMoreMemory && placement.handedOverFrom && !runners.length
      ? {
          waitingForMoreMemory: `waiting for a runner with more memory than ${
            (yield* getRunnerSteps(q, placement.handedOverFrom))?.name ?? placement.handedOverFrom
          }`,
        }
      : {}),
  };
}

export function* itemRunnerAccountSteps(
  q: Q,
  store: Db,
  input: ItemRunnerProfile & { runnerId: string },
  checks: SignInChecks = {},
): Steps<{ account?: PlacementAccount } | null> {
  const placement = yield* itemWorkPlacementSteps(q, input.itemId, input.agent);
  try {
    const candidates = yield* previewRunnerPlacementSteps(
      q,
      { store, now: () => input.now, ...checks },
      {
        itemId: input.itemId,
        profile: { agent: input.agent as RunnerCodingAgent, model: input.model },
        role: "implementer",
        purpose: "work",
        ...placement,
      },
    );
    const found = candidates.find((candidate) => candidate.id === input.runnerId);
    return found ? (found.account ? { account: found.account } : {}) : null;
  } catch (error) {
    if (error instanceof PlacementUnavailableError) return null;
    throw error;
  }
}

export function* ownRunnerFreeSteps(
  q: Q,
  store: Db,
  input: ItemRunnerProfile,
  checks: SignInChecks = {},
): Steps<boolean> {
  const scope = yield* itemOwnerScopeSteps(q, input.itemId);
  if (!scope?.ownerUserId) return false;
  const personal = new Set(
    (yield* eligibleRunnersSteps(q, {
      ...scope,
      agent: input.agent,
      purpose: "work",
      now: input.now,
    }))
      .filter((runner) => runner.ownerId === scope.ownerUserId && runner.isolation !== "issue_vm")
      .map((runner) => runner.id),
  );
  if (personal.size === 0) return false;
  const verdicts = yield* itemRunnerVerdictsSteps(q, store, input, checks);
  const own = (verdicts?.runners ?? [])
    .filter((verdict) => verdict.rejection === null && personal.has(verdict.id))
    .map((verdict) => verdict.id);
  return own.length > 0 && (yield* runnerSlotFreeSteps(q, own, input.now));
}
