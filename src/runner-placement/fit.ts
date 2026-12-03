import { admissionReads } from "./admission-reads";
import { itemWorkPlacementSteps } from "./session";
import { createRunnerPlacement, PlacementUnavailableError } from "./placement";
import {
  bindingAccountHealthSteps,
  getAgentAccountSteps,
  getRunnerSteps,
  runnerHostVersionSteps,
  getWorkItemRepositorySteps,
  latestModelCatalogRowSteps,
  listAgentBindingsSteps,
  modelUnofferedReason,
  runnerAccountUnsupportedSteps,
  runnerRepositoryRefusalSteps,
  type ItemRunnerVerdict,
  type ItemRunnerVerdicts,
  type PlacementRefusalCode,
  type Db,
  type Q,
  type Steps,
} from "../db";
import {
  REVIEW_COMMAND_OAUTH_RUNNER_VERSION,
  RunnerHealthResultSchema,
  runnerReleaseAtLeast,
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
  admissionEligibleRunnersSteps,
  isInRunnerScope,
  itemOwnerScopeSteps,
} from "./eligible";
import type { EligibleRunner, PlacementAccount, PlacementPurpose } from "./index";

export type AccountRefusal = {
  reason: string;
  code?: BindingUnavailableReason | "account-home" | "model" | "runner-version";
  until?: number;
  account?: string;
  resetsAt?: number | null;
  refusals?: AccountRefusal[];
};
type AccountFit = { account: PlacementAccount; low: boolean };

const ACCOUNT_REFUSAL_CODES: Partial<
  Record<NonNullable<AccountRefusal["code"]>, PlacementRefusalCode>
> = { busy: "account_concurrency_limit", exhausted: "quota_cooldown", model: "model_not_offered" };

export function accountRefusalCode(refusal: AccountRefusal): PlacementRefusalCode {
  return (refusal.code && ACCOUNT_REFUSAL_CODES[refusal.code]) ?? "other";
}
type SignInRunner = Pick<EligibleRunner, "id">;
type SignInInput = {
  agent: RunnerCodingAgent;
  model: string | null | undefined;
  purpose: PlacementPurpose;
  at: number;
  exceptCommandId?: string;
  excludeBindingIds?: readonly string[];
  bindingId?: string;
  role?: "implementer" | "reviewer";
  catalog?: boolean;
  homeReported?: boolean;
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

const FIXED_CREDENTIAL_FILES = [".claude/paws-oauth.json", ".paws/api-key.json"];

export function credentialRefreshable(blob: string | null | undefined): boolean {
  try {
    const files = JSON.parse(blob ?? "") as unknown;
    if (!Array.isArray(files) || files.length === 0) return true;
    return !files.some(
      (file) =>
        typeof file === "object" &&
        file !== null &&
        FIXED_CREDENTIAL_FILES.includes((file as { path?: unknown }).path as string),
    );
  } catch {
    return true;
  }
}

export function* runnerModelCatalogSteps(
  q: Q,
  runnerId: string,
  agent: string,
): Steps<{ models: string[]; updatedAt: number } | null> {
  const row = yield* latestModelCatalogRowSteps(q, runnerId, agent);
  if (!row) return null;
  const parsed = RunnerHealthResultSchema.safeParse(JSON.parse(row.resultJson));
  const models = (parsed.success ? (parsed.data.models ?? []) : []).map((entry) => entry.id);
  return { models, updatedAt: row.updatedAt };
}

export const openRouterModel = (agent: string, model: string | null | undefined) =>
  agent === "opencode" && (model?.startsWith("openrouter/") ?? false);

export function* runnerOffersModelSteps(
  q: Q,
  runnerId: string,
  agent: string,
  model: string,
  apiKeyChecked = false,
): Steps<boolean> {
  if (apiKeyChecked && openRouterModel(agent, model)) return true;
  const catalog = yield* runnerModelCatalogSteps(q, runnerId, agent);
  return catalog?.models.includes(model) ?? false;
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
    requiresOAuthSteps?: (q: Q, accountId: string) => Steps<boolean>;
    refreshableSteps?: (q: Q, accountId: string) => Steps<boolean>;
    apiKeySteps?: (q: Q, accountId: string) => Steps<boolean>;
  } = {},
): Steps<AccountFit | AccountRefusal> {
  const { requiresOAuthSteps, refreshableSteps, apiKeySteps } = checks;
  const routed = apiKeySteps && openRouterModel(input.agent, input.model) ? apiKeySteps : null;
  const bindings = (yield* listAgentBindingsSteps(q, workspaceId)).filter(
    (binding) => binding.runnerId === runner.id && binding.agent === input.agent,
  );
  if (
    bindings.length &&
    input.role !== "reviewer" &&
    input.catalog !== false &&
    input.model &&
    !(yield* runnerOffersModelSteps(q, runner.id, input.agent, input.model, !!routed))
  )
    return {
      reason: modelUnofferedReason(input.agent, input.model),
      code: "model",
      refusals: [],
    };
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
    if (
      input.agent === "claude" &&
      input.role === "reviewer" &&
      requiresOAuthSteps &&
      (yield* requiresOAuthSteps(q, binding.accountId)) &&
      !runnerReleaseAtLeast(
        yield* runnerHostVersionSteps(q, runner.id),
        REVIEW_COMMAND_OAUTH_RUNNER_VERSION,
      )
    ) {
      refusals.push({
        reason: `Claude OAuth credentials need runner ${REVIEW_COMMAND_OAUTH_RUNNER_VERSION.join(".")} or later`,
        code: "runner-version",
      });
      continue;
    }
    const homeless = yield* runnerAccountUnsupportedSteps(q, runner.id, binding.id, input.agent, {
      reported: input.homeReported,
    });
    if (homeless) {
      refusals.push({ reason: homeless, code: "account-home" });
      continue;
    }
    const readiness = yield* bindingReadinessSteps(q, {
      bindingId: binding.id,
      model: input.model,
      now: input.at,
      purpose: input.purpose,
      runnerCapacity: false,
      exceptCommandId: input.exceptCommandId,
      refreshable: refreshableSteps ? yield* refreshableSteps(q, binding.accountId) : true,
    });
    if (readiness.ready)
      return {
        account: { accountId: binding.accountId, bindingId: binding.id, named: true },
        low: readiness.low,
      };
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
const defaultChecks: SignInChecks = {};
const accountReads = new WeakMap<
  SignInChecks,
  ReturnType<typeof admissionReads<AccountFit | AccountRefusal>>
>();

function admissionAccountResolver(checks: SignInChecks): typeof resolveRunnerAccountSteps {
  let read = accountReads.get(checks);
  if (!read) {
    read = admissionReads<AccountFit | AccountRefusal>();
    accountReads.set(checks, read);
  }
  const memo = read;
  return function* (q, runner, workspaceId, input) {
    const {
      agent,
      model,
      purpose,
      at,
      exceptCommandId,
      excludeBindingIds,
      bindingId,
      role,
      catalog,
      homeReported,
    } = input;
    return yield* memo(
      q,
      [
        workspaceId,
        runner.id,
        agent,
        model || null,
        purpose,
        at,
        exceptCommandId,
        excludeBindingIds?.length ? excludeBindingIds : null,
        bindingId,
        role === "reviewer",
        !!model && catalog !== false,
        homeReported,
      ],
      () => resolveRunnerAccountSteps(q, runner, workspaceId, input, checks),
    );
  };
}

type ItemRunnerProfile = {
  itemId: string;
  agent: string;
  model?: string | null;
  now: number;
  repository?: { owner: string; repo: string };
};

function* runnerVerdictsSteps(
  q: Q,
  input: ItemRunnerProfile,
  resolveAccount: typeof resolveRunnerAccountSteps,
) {
  const scope = yield* itemOwnerScopeSteps(q, input.itemId);
  if (!scope) return null;
  const binding = (yield* getWorkItemRepositorySteps(q, input.itemId)) ?? input.repository;
  const repository = binding ? `${binding.owner}/${binding.repo}` : null;
  const runners: ItemRunnerVerdict[] = [];
  for (const runner of yield* admissionEligibleRunnersSteps(q, {
    ...scope,
    agent: input.agent,
    purpose: "work",
    now: input.now,
  })) {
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
    const refused = repository && (yield* repositoryRejectionSteps(q, runner.id, repository));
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
    const fit = yield* resolveAccount(q, runner, scope.workspaceId, {
      agent: input.agent as RunnerCodingAgent,
      model: input.model,
      purpose: "work",
      at: input.now,
    });
    if (!("reason" in fit)) {
      runners.push(verdict(null, null));
      continue;
    }
    const cooling = (fit.refusals ?? [fit])
      .filter((refusal) => refusal.code === "exhausted")
      .sort((a, b) => (a.resetsAt ?? Infinity) - (b.resetsAt ?? Infinity))[0];
    runners.push({
      ...verdict(fit.reason, null, accountRefusalCode(fit)),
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
  return { repository, runners };
}

export function* itemRunnerVerdictsSteps(
  q: Q,
  store: Db,
  input: ItemRunnerProfile,
  checks: SignInChecks = defaultChecks,
): Steps<ItemRunnerVerdicts | null> {
  const resolveAccount = admissionAccountResolver(checks);
  const found = yield* runnerVerdictsSteps(q, input, resolveAccount);
  if (!found) return null;
  const { repository, runners } = found;
  let order: string[];
  const placement = yield* itemWorkPlacementSteps(q, input.itemId, input.agent);
  const pinned = new Set<string>();
  const reasons = new Map<string, { detail: string; code: PlacementRefusalCode }>();
  try {
    // A new instance is safe here: session grace is kept per database, so this does not restart it.
    order = (yield* createRunnerPlacement({
      store,
      now: () => input.now,
      ...checks,
      previewAccountSteps: resolveAccount,
    }).previewSteps!(q, {
      itemId: input.itemId,
      repository: input.repository,
      profile: { agent: input.agent as RunnerCodingAgent, model: input.model },
      role: "implementer",
      purpose: "work",
      ...placement,
      onRejected: ({ runnerId, code, detail }) => {
        if (code === "pinned_elsewhere") pinned.add(runnerId);
        else if (!reasons.has(runnerId)) reasons.set(runnerId, { detail, code });
      },
    })).map((r) => r.id);
    // Like the runner backend: the run's runner first, then any other eligible one.
    const prefer = placement.preferRunnerId;
    if (prefer)
      order = [...order.filter((id) => id === prefer), ...order.filter((id) => id !== prefer)];
  } catch (error) {
    if (error instanceof PlacementUnavailableError) return null;
    throw error;
  }
  const pin = placement.pinnedRunnerId
    ? ((yield* getRunnerSteps(q, placement.pinnedRunnerId))?.name ?? placement.pinnedRunnerId)
    : null;
  for (const runner of runners)
    if (runner.rejection === null && !order.includes(runner.id)) {
      const reason = reasons.get(runner.id);
      const pinnedHere = pin && pinned.has(runner.id);
      runner.rejection = pinnedHere
        ? `run pinned to ${pin}`
        : (reason?.detail ?? "not available for this placement");
      runner.code = pinnedHere ? "pinned_elsewhere" : (reason?.code ?? "other");
    }
  runners.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  return {
    repository,
    agent: input.agent,
    model: input.model ?? null,
    runners,
    ...(placement.pinnedRunnerId && !placement.handedOverFrom
      ? { placementPinnedRunnerId: placement.pinnedRunnerId }
      : {}),
    ...(placement.pinnedRunnerId &&
    order.length &&
    order.every((id) => id === placement.pinnedRunnerId)
      ? { pinnedRunnerId: placement.pinnedRunnerId }
      : {}),
  };
}
