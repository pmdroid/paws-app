import { send, ContractResponseError } from "../http-contract";
import { runnerHealthContract } from "./http-contracts";
import { jsonResponse, readBoundedJson } from "../webhook-body";
import {
  emitJobReady,
  wakeRunnerSlotWaitsSteps,
  workspaceMemberUsable,
  auditWorkspaceAccessSteps,
  bindingAccountHealthSteps,
  commandAccountSteps,
  getRunnerSteps,
  HEALTH_COMMAND_KINDS,
  healthCheckHistorySteps,
  healthCommandEnvelopeSteps,
  healthResultJsonSteps,
  insertHealthResultSteps,
  issueVmItemAgentsSteps,
  issueVmReadyAgentsSteps,
  lockAgentAccountSteps,
  ownAgent,
  ownAgents,
  LOGIN_CHECK_KINDS,
  pendingHealthChecksSteps,
  recordAccountObservationSteps,
  recordRunnerAgentUsageSteps,
  runnerAgentCheckStatesSteps,
  runnerLaneHelperWaitingSteps,
  runnerLastSeenSteps,
  keyNeedsRoute,
  runnerNamedBindingsSteps,
  runnerAccountUnsupportedSteps,
  seenMemberRunnersSteps,
  touchRunnerSeenSteps,
  workspaceMemberSteps,
  type Q,
  type Steps,
  type Db,
} from "../db";
import { isWorkspaceAdmin } from "../workspace";
import { journalCaught } from "../journal";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { WorkspacePrincipal } from "../workspace";
import type { RunnerWork } from "../runner-work";
import {
  AGENT_SIGNED_OUT,
  agentNotReady,
  runnerFailureStatus,
  RunnerCommandSchema,
  RUNNER_RESULT_BODY_LIMIT,
  RunnerHealthResultSchema,
  RunnerAgentIdSchema,
  RunnerProfileSchema,
  runnerAccountEchoed,
  type RunnerHealthResult,
  savedRunnerCommand,
} from "../runner-protocol";

const requestSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("probe"), profile: RunnerProfileSchema }),
  z.strictObject({
    type: z.literal("login_check"),
    agent: RunnerAgentIdSchema,
  }),
]);
type HealthRequest = z.infer<typeof requestSchema>;
type History = {
  inFlight: boolean;
  issuedAt: number;
  result: { authenticated: boolean; receivedAt: number; runtimeUnavailable: boolean } | null;
  refusals: number;
};
const RUNTIME_UNAVAILABLE = "The agent runtime is unavailable on this runner.";
const STARTUP_FAILURE =
  /error while loading shared libraries: [\w.+-]+\.so[\w.-]*: cannot open shared object file|\bcould not start: bubblewrap is required/i;

function runtimeUnavailable(result: RunnerHealthResult, agent: string) {
  const message = result.errorMessage ?? "";
  return (
    result.stopReason === "error" &&
    !result.authRequired &&
    !AGENT_SIGNED_OUT.test(message) &&
    (message === RUNTIME_UNAVAILABLE ||
      agentNotReady(agent, message) ||
      STARTUP_FAILURE.test(message))
  );
}

const SIGN_IN_INTERVAL_MS = 5 * 60_000;
const SECOND_CHECK_AFTER_MS = 60_000;
const PASSED_CHECK_INTERVAL_MS = 30 * 60_000;
const RECENT_USE_MS = 24 * 60 * 60_000;
const RECENTLY_SEEN_MS = 60_000;

class NoSignedInAccountError extends Error {
  override readonly name = "NoSignedInAccountError";
  constructor(agent: string, runner: string) {
    super(
      `No signed-in ${agent} account on ${runner}. Sign one in under Settings › Agent accounts.`,
    );
  }
}

class AgentNotUsedError extends Error {
  override readonly name = "AgentNotUsedError";
  constructor(agent: string, runner: string) {
    super(`The issue of ${runner} doesn't use ${agent}, so its sign-in isn't sent to that VM.`);
  }
}

function checkDue(
  entry: History | undefined,
  state: { lastUsedAt: number } | undefined,
  at: number,
  issueVm: boolean,
) {
  if (entry?.inFlight) return false;
  // Why: A new VM can refuse a good sign-in once. Placement stays blocked until this second check passes.
  if (
    issueVm &&
    entry?.refusals === 1 &&
    Math.max(entry.issuedAt, entry.result!.receivedAt) <= at - SECOND_CHECK_AFTER_MS
  )
    return true;
  if (entry && entry.issuedAt > at - SIGN_IN_INTERVAL_MS) return false;
  if (!entry?.result || entry.result.runtimeUnavailable) return true;
  const signedIn = entry.result.authenticated;
  if (!signedIn && (state?.lastUsedAt ?? 0) <= at - RECENT_USE_MS) return false;
  return entry.result.receivedAt < at - (signedIn ? PASSED_CHECK_INTERVAL_MS : SIGN_IN_INTERVAL_MS);
}

export function createRunnerHealth(options: {
  store: Db;
  work: RunnerWork;
  now?: () => number;
  onResult?: (runnerId: string) => Promise<void>;
}) {
  const { store, work } = options;
  const now = options.now ?? Date.now;
  function* visibleSteps(q: Q, principal: WorkspacePrincipal, runnerId: string) {
    const member = yield* workspaceMemberSteps(q, principal.workspaceId, principal.userId);
    const runner = yield* getRunnerSteps(q, runnerId);
    if (!workspaceMemberUsable(member) || runner?.workspaceId !== principal.workspaceId)
      throw new Error("Runner access denied");
    return { member, runner };
  }
  function* identitySteps(q: Q, runnerId: string) {
    const runner = yield* getRunnerSteps(q, runnerId);
    if (
      !runner ||
      runner.status === "revoked" ||
      !workspaceMemberUsable(yield* workspaceMemberSteps(q, runner.workspaceId, runner.ownerUserId))
    )
      throw new Error("Runner identity is unavailable");
    return runner;
  }
  function* commandSteps(q: Q, commandId: string, runnerId: string) {
    const envelopeJson = yield* healthCommandEnvelopeSteps(q, commandId, runnerId);
    if (envelopeJson === null) throw new Error("Runner health command is unavailable");
    const value = RunnerCommandSchema.parse(savedRunnerCommand(envelopeJson));
    if (
      (value.type !== "probe" && value.type !== "login_check") ||
      value.id !== commandId ||
      value.runnerId !== runnerId
    )
      throw new Error("Runner health command binding changed");
    return value;
  }
  function* historySteps(
    q: Q,
    runnerId: string,
    at: number,
  ): Steps<(agent: string) => History | undefined> {
    const latest = new Map<string, History>();
    const passed = new Set<string>();
    const rows = yield* healthCheckHistorySteps(q, runnerId, LOGIN_CHECK_KINDS, 256);
    for (const row of rows) {
      const value = savedRunnerCommand(row.envelope) as {
        id: string;
        type: string;
        runnerId: string;
        agent: string;
        issuedAt: number;
      };
      if (value.type !== "login_check" || value.id !== row.id || value.runnerId !== runnerId)
        continue;
      const entry = latest.get(value.agent) ?? {
        inFlight: false,
        issuedAt: value.issuedAt,
        result: null,
        refusals: 0,
      };
      latest.set(value.agent, entry);
      if (row.resultJson === null) {
        if (row.expiresAt > at) entry.inFlight = true;
      } else if (!entry.result || (entry.refusals === 1 && !passed.has(value.agent))) {
        const result = RunnerHealthResultSchema.parse(JSON.parse(row.resultJson));
        if (!result.login) continue;
        const checked = {
          authenticated: result.login.authenticated,
          receivedAt: row.receivedAt!,
          runtimeUnavailable: runtimeUnavailable(result, value.agent),
        };
        entry.result ??= checked;
        if (checked.authenticated) passed.add(value.agent);
        else if (!checked.runtimeUnavailable) entry.refusals += 1;
      }
    }
    return (agent: string) => latest.get(agent);
  }
  function* accountSteps(
    q: Q,
    runner: { id: string; workspaceId: string },
    agent: string,
    enabled: boolean,
  ) {
    if (!ownAgent(store, agent)) return null;
    const ranked: { accountId: string; bindingId: string; enabled: number; checkedAt: number }[] =
      [];
    for (const row of yield* runnerNamedBindingsSteps(q, runner.id, runner.workspaceId))
      if (
        row.agent === agent &&
        (!enabled || row.enabled === 1) &&
        !keyNeedsRoute(q, row) &&
        !(yield* runnerAccountUnsupportedSteps(q, runner.id, row.bindingId, row.agent))
      )
        ranked.push({
          accountId: row.accountId,
          bindingId: row.bindingId,
          enabled: row.enabled,
          checkedAt: Math.max(
            0,
            ...(yield* bindingAccountHealthSteps(q, row.bindingId))
              .filter((health) => health.kind === "auth")
              .map((health) => health.observedAt),
          ),
        });
    ranked.sort((a, b) => b.enabled - a.enabled || a.checkedAt - b.checkedAt);
    const chosen = ranked[0];
    return chosen ? { accountId: chosen.accountId, bindingId: chosen.bindingId } : null;
  }
  function* queueCheckSteps(
    q: Q,
    runner: { id: string; workspaceId: string },
    agent: string,
    at: number,
    ready: ReadonlySet<string> | null,
  ) {
    if (!(ready?.has(agent) ?? true)) return false;
    const account = yield* accountSteps(q, runner, agent, false);
    if (!account) return false;
    yield* work.enqueueSteps(q, {
      id: randomUUID(),
      type: "login_check",
      runnerId: runner.id,
      workspaceId: runner.workspaceId,
      agent,
      account,
      issuedAt: at,
      expiresAt: at + 120_000,
    });
    return true;
  }
  const api = {
    async request(principal: WorkspacePrincipal, runnerId: string, input: HealthRequest) {
      const parsed = requestSchema.parse(input);
      return store.transaction(function* (q) {
        const at = now();
        const { member, runner } = yield* visibleSteps(q, principal, runnerId);
        if (!isWorkspaceAdmin(member.role))
          throw new Error("Workspace administrator access is required");
        if ((yield* pendingHealthChecksSteps(q, runnerId, at)) >= 4)
          throw new Error("Runner health checks are already pending");
        const agent = parsed.type === "probe" ? parsed.profile.agent : parsed.agent;
        if (!((yield* issueVmItemAgentsSteps(q, runnerId))?.has(agent) ?? true))
          throw new AgentNotUsedError(agent, runner.name);
        const account = yield* accountSteps(q, runner, agent, parsed.type === "probe");
        if (!account) throw new NoSignedInAccountError(agent, runner.name);
        const commandId = randomUUID();
        const expiresAt = at + 120_000;
        yield* work.enqueueSteps(q, {
          id: commandId,
          runnerId,
          workspaceId: runner.workspaceId,
          issuedAt: at,
          expiresAt,
          ...parsed,
          account,
        });
        yield* auditWorkspaceAccessSteps(q, {
          workspaceId: runner.workspaceId,
          userId: principal.userId,
          action: `runner.${parsed.type}`,
          subject: runnerId,
          now: at,
        });
        return { commandId, expiresAt };
      });
    },
    async refresh() {
      const at = now();
      const runners = await store.run((q) => seenMemberRunnersSteps(q, at - RECENTLY_SEEN_MS));
      const errors: unknown[] = [];
      for (const runner of runners) {
        try {
          await store.transaction(function* (q) {
            if (yield* runnerLaneHelperWaitingSteps(q, runner.id, at)) return;
            const ready = yield* issueVmReadyAgentsSteps(q, runner.id);
            const last = yield* historySteps(q, runner.id, at);
            const states = new Map(
              (yield* runnerAgentCheckStatesSteps(q, runner.id)).map((state) => [
                state.agent,
                state,
              ]),
            );
            let pending = yield* pendingHealthChecksSteps(q, runner.id, at);
            for (const agent of ownAgents(q)) {
              if (pending >= 4) return;
              if (!checkDue(last(agent), states.get(agent), at, ready !== null)) continue;
              if (yield* queueCheckSteps(q, runner, agent, at, ready)) pending += 1;
            }
          });
        } catch (error) {
          journalCaught(error, "runner-health.refresh.immediate", null);
          errors.push(error);
        }
      }
      if (errors.length) throw errors[0];
    },
    afterSignIn(runnerId: string, agent: string) {
      return store.transaction(function* (q) {
        const at = now();
        const runner = yield* getRunnerSteps(q, runnerId);
        if (
          !runner ||
          runner.status !== "active" ||
          !workspaceMemberUsable(
            yield* workspaceMemberSteps(q, runner.workspaceId, runner.ownerUserId),
          ) ||
          (yield* historySteps(q, runnerId, at))(agent)?.inFlight ||
          (yield* pendingHealthChecksSteps(q, runnerId, at)) >= 4
        )
          return false;
        const ready = yield* issueVmReadyAgentsSteps(q, runnerId);
        return yield* queueCheckSteps(q, runner, agent, at, ready);
      });
    },
    async signedIn(
      runnerId: string,
      agent: string,
      signal: AbortSignal,
      pollMs = 1_000,
    ): Promise<boolean> {
      if (!ownAgent(store, agent)) return false;
      const since = now();
      await api.afterSignIn(runnerId, agent);
      for (let polls = 0; polls * pollMs <= 130_000; polls += 1) {
        signal.throwIfAborted();
        const entry = await store.run(function* (q) {
          return (yield* historySteps(q, runnerId, now()))(agent);
        });
        if (entry?.result && entry.result.receivedAt >= since) return entry.result.authenticated;
        if (!entry?.inFlight) return false;
        await Bun.sleep(pollMs);
      }
      return false;
    },
    async submit(runnerId: string, input: RunnerHealthResult) {
      const result = RunnerHealthResultSchema.parse(input);
      let woke = false;
      const submitted = await store.transaction(function* (q) {
        const runner = yield* identitySteps(q, runnerId);
        const assigned = yield* commandSteps(q, result.commandId, runnerId);
        const at = now();
        if (
          assigned.workspaceId !== runner.workspaceId ||
          assigned.issuedAt > at ||
          assigned.expiresAt <= at
        )
          throw new Error("Runner health command has expired");
        if (
          !runnerAccountEchoed(assigned, result) ||
          (assigned.type === "probe" && result.login !== undefined) ||
          (assigned.type === "login_check" &&
            (!result.login || result.login.agent !== assigned.agent)) ||
          (result.login?.authenticated &&
            (result.authRequired ||
              result.cancelled ||
              result.timedOut ||
              !result.agentExited ||
              result.errorMessage !== undefined ||
              result.stopReason !== "end_turn")) ||
          (result.login && result.login.authenticated === (result.login.method === "none"))
        )
          throw new Error("Runner health result contradicts its command");
        const runtimeFailed = runtimeUnavailable(
          result,
          assigned.type === "probe" ? assigned.profile.agent : assigned.agent,
        );
        const value = JSON.stringify(
          runtimeFailed ? { ...result, errorMessage: RUNTIME_UNAVAILABLE } : result,
        );
        const previous = yield* healthResultJsonSteps(q, result.commandId);
        if (previous !== null) {
          if (previous !== value) throw new Error("Runner health result changed");
          return { duplicate: true };
        }
        yield* insertHealthResultSteps(q, result.commandId, runnerId, value, at);
        const owner =
          assigned.type === "login_check" ? yield* commandAccountSteps(q, assigned.id) : null;
        // Why: Concurrent replies must compare quota under the same lock even if both auth readings are stale.
        if (owner) yield* lockAgentAccountSteps(q, owner.accountId);
        function* observe(
          state: "ok" | "auth_required" | "exhausted" | "low" | "runner_fault",
          kind: "auth" | "quota" | "runner",
          resetsAt: number | null = null,
        ) {
          if (!owner) return true;
          const base = {
            bindingId: owner.bindingId,
            source: "login_check" as const,
            sourceId: assigned.id,
            observedAt: assigned.issuedAt,
            now: at,
          };
          const observation =
            state === "ok"
              ? { ...base, state, clears: [kind] }
              : state === "exhausted"
                ? { ...base, state, resetsAt }
                : { ...base, state };
          const outcome = (yield* q.transaction((tx) =>
            recordAccountObservationSteps(tx, observation),
          ))[kind];
          return outcome === "applied";
        }
        if (assigned.type === "login_check" && result.login) {
          const health =
            owner && (runtimeFailed || result.login.authenticated)
              ? yield* bindingAccountHealthSteps(q, owner.bindingId, null)
              : [];
          const runnerHealth = health.find((row) => row.kind === "runner");
          if (runtimeFailed) {
            if (
              !health.some((row) => row.kind === "auth" && row.observedAt > assigned.issuedAt) &&
              !(runnerHealth?.state === "runner_fault" && runnerHealth.source !== "login_check")
            )
              yield* observe("runner_fault", "runner");
          } else if (yield* observe(result.login.authenticated ? "ok" : "auth_required", "auth")) {
            if (result.login.authenticated) {
              if (runnerHealth?.source === "login_check" && runnerHealth.state === "runner_fault")
                yield* observe("ok", "runner");
              woke = yield* wakeRunnerSlotWaitsSteps(q, runnerId, at);
            }
          }
        }
        if (assigned.type === "login_check" && result.login?.authenticated && result.agentLimits) {
          const spent = result.agentLimits.filter((limit) => limit.usedPercent >= 100);
          const until = spent.length
            ? Math.max(...spent.map((limit) => limit.resetsAt ?? at + 15 * 60_000))
            : null;
          const resetsAt = spent.every((limit) => limit.resetsAt !== null) ? until : null;
          const low = result.agentLimits.some((limit) => limit.usedPercent >= 80);
          if (
            yield* observe(spent.length > 0 ? "exhausted" : low ? "low" : "ok", "quota", resetsAt)
          ) {
            yield* recordRunnerAgentUsageSteps(q, {
              runnerId,
              agent: assigned.agent,
              limits: result.agentLimits,
              observedAt: assigned.issuedAt,
            });
            woke = true;
          }
        }
        yield* touchRunnerSeenSteps(q, runnerId, at);
        return { duplicate: false };
      });
      if (woke) emitJobReady(store);
      if (!submitted.duplicate)
        await options.onResult?.(runnerId).catch((error: unknown) => {
          journalCaught(error, "runner-health.submit.onResult", null);
        });
      return submitted;
    },
    async read(runnerId: string, commandId: string) {
      const resultJson = await store.run(function* (q) {
        yield* identitySteps(q, runnerId);
        if ((yield* commandSteps(q, commandId, runnerId)).expiresAt <= now())
          throw new Error("Runner health command has expired");
        return yield* healthResultJsonSteps(q, commandId, runnerId);
      });
      return resultJson ? RunnerHealthResultSchema.parse(JSON.parse(resultJson)) : null;
    },
    async list(principal: WorkspacePrincipal, runnerId: string) {
      return store.run(function* (q) {
        yield* visibleSteps(q, principal, runnerId);
        const checks = [];
        for (const row of yield* healthCheckHistorySteps(q, runnerId, HEALTH_COMMAND_KINDS, 12))
          checks.push({
            command: yield* commandSteps(q, row.id, runnerId),
            expiresAt: row.expiresAt,
            receivedAt: row.receivedAt,
            result: row.resultJson
              ? RunnerHealthResultSchema.parse(JSON.parse(row.resultJson))
              : null,
          });
        const lastSeenAt = yield* runnerLastSeenSteps(q, runnerId);
        return { lastSeenAt, checks };
      });
    },
    async browser(request: Request, principal: WorkspacePrincipal): Promise<Response | null> {
      const match = /^\/api\/runners\/([0-7][0-9A-HJKMNP-TV-Z]{25})\/health$/.exec(
        new URL(request.url).pathname,
      );
      if (!match) return null;
      try {
        if (request.method === "GET")
          return send(runnerHealthContract, 200, await api.list(principal, match[1]!));
        if (request.method !== "POST") return jsonResponse({ error: "Use GET or POST." }, 405);
        return jsonResponse(
          await api.request(
            principal,
            match[1]!,
            requestSchema.parse(await readBoundedJson(request, 131_072)),
          ),
        );
      } catch (caughtError1) {
        if (caughtError1 instanceof ContractResponseError) throw caughtError1;
        if (
          caughtError1 instanceof NoSignedInAccountError ||
          caughtError1 instanceof AgentNotUsedError
        )
          return jsonResponse({ error: caughtError1.message }, 409);
        journalCaught(caughtError1, "runner-health.browser.json", null);
        const body = { error: "Runner health request is unavailable." };
        return request.method === "GET"
          ? send(runnerHealthContract, 403, body)
          : jsonResponse(body, 403);
      }
    },
    async fetch(request: Request, runnerId: string): Promise<Response | null> {
      if (new URL(request.url).pathname !== "/v1/health") return null;
      if (request.method !== "POST") return jsonResponse({ error: "Use POST." }, 405);
      try {
        return jsonResponse(
          await api.submit(
            runnerId,
            RunnerHealthResultSchema.parse(
              await readBoundedJson(request, RUNNER_RESULT_BODY_LIMIT),
            ),
          ),
        );
      } catch (caughtError2) {
        journalCaught(caughtError2, "runner-health.fetch.json", null);
        return jsonResponse(
          { error: "Runner health result was rejected." },
          runnerFailureStatus(caughtError2),
        );
      }
    },
  };
  return api;
}

export type RunnerHealth = ReturnType<typeof createRunnerHealth>;
export { HTTP_CONTRACTS, runnerHealthContract } from "./http-contracts";
