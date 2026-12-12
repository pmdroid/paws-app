import { setTimeout as delay } from "node:timers/promises";
import { ZodError } from "zod";
import {
  getWorkItemSteps,
  insertRunnerExecutionUsageSteps,
  runPlacementCommandSteps,
  type Db,
  type Q,
  type Steps,
} from "../db";
import { journalCaught } from "../journal";
import {
  RUNNER_HELPER_REPOSITORIES,
  type RunnerCodingAgent,
  type RunnerHelperResult,
} from "../runner-protocol";
import {
  eligibleRunnersSteps,
  itemOwnerScopeSteps,
  resolveRunnerAccountSteps,
  type PlacementAccount,
  type RunnerPlacement,
} from "../runner-placement";
import { HelperFencedError, RunnerHelperBusyError, type RunnerHelpers } from "../runner-helpers";
import { commandRejected } from "./helpers";

export type ConsultRequest = {
  itemId: string;
  runId: string;
  agent: RunnerCodingAgent;
  model?: string | null;
  prompt: string;
  repositories: readonly string[];
  signal?: AbortSignal;
};

export type ConsultRefusal =
  | "agent_unavailable"
  | "not_started"
  | "expired"
  | "cancelled"
  | "failed";
export type ConsultOutcome = { answer: string } | { refused: ConsultRefusal };

type Candidate = { runnerId: string; account?: PlacementAccount };

export function createConsultations(options: {
  store: Db;
  helpers: RunnerHelpers;
  placement: Pick<RunnerPlacement, "finishedSteps">;
  defaultCommit: (repository: string) => Promise<string | null>;
  now?: () => number;
  pollIntervalMs?: number;
}) {
  const { store, helpers } = options;
  const now = options.now ?? Date.now;
  const poll = options.pollIntervalMs ?? 250;

  function* liveSessionSteps(q: Q, request: ConsultRequest) {
    const item = yield* getWorkItemSteps(q, request.itemId);
    return item &&
      item.sessionKey &&
      !item.cancelRequested &&
      item.currentRunId === request.runId &&
      !["cancelled", "completed", "merged", "failed", "manual"].includes(item.state)
      ? item.sessionKey
      : null;
  }

  function* candidatesSteps(q: Q, request: ConsultRequest): Steps<Candidate[] | null> {
    if (!(yield* liveSessionSteps(q, request))) return null;
    const scope = yield* itemOwnerScopeSteps(q, request.itemId);
    if (!scope) return [];
    const at = now();
    const holder = (yield* runPlacementCommandSteps(q, request.runId))?.runnerId;
    const found: Candidate[] = [];
    for (const runner of yield* eligibleRunnersSteps(q, {
      ...scope,
      agent: request.agent,
      purpose: "helper",
      now: at,
    })) {
      if (!runner.eligible || runner.reason !== "own" || runner.isolation === "issue_vm") continue;
      const fit = yield* resolveRunnerAccountSteps(q, runner, scope.workspaceId, {
        agent: request.agent,
        model: request.model ?? null,
        purpose: "helper",
        role: "implementer",
        at,
        itemId: request.itemId,
      });
      if (!("reason" in fit)) found.push({ runnerId: runner.id, account: fit.account });
    }
    return found.sort((a, b) => Number(b.runnerId === holder) - Number(a.runnerId === holder));
  }

  const deadlineReached = (signal?: AbortSignal) =>
    (signal?.reason as { name?: unknown } | undefined)?.name === "TimeoutError";

  async function dispatch(request: ConsultRequest, repositories: string[]) {
    const profile = { agent: request.agent, model: request.model ?? null };
    for (;;) {
      if (request.signal?.aborted)
        return deadlineReached(request.signal) ? "not_started" : "cancelled";
      const candidates = await store.run((q) => candidatesSteps(q, request));
      if (!candidates) return "cancelled";
      let busy = false;
      for (const candidate of candidates) {
        try {
          return await store.transaction(function* (q) {
            const sessionId = yield* liveSessionSteps(q, request);
            const scope = yield* itemOwnerScopeSteps(q, request.itemId);
            if (!sessionId || !scope) throw new HelperFencedError("The planning session ended");
            const { command } = yield* helpers.dispatchSteps(q, {
              runnerId: candidate.runnerId,
              sessionId,
              purpose: "consult",
              profile,
              prompt: request.prompt,
              ...(repositories.length ? { repositories } : {}),
              ...(candidate.account
                ? {
                    account: {
                      accountId: candidate.account.accountId,
                      bindingId: candidate.account.bindingId,
                    },
                  }
                : {}),
            });
            yield* insertRunnerExecutionUsageSteps(q, {
              commandId: command.id,
              runnerId: command.runnerId,
              ownerUserId: scope.ownerUserId,
              itemId: request.itemId,
              runId: request.runId,
              agent: profile.agent,
              model: profile.model,
              role: "implementer",
              purpose: "helper",
              startedAt: now(),
              placementReason: null,
            });
            return command;
          });
        } catch (error) {
          if (error instanceof ZodError) throw commandRejected("consult", error);
          if (error instanceof HelperFencedError) return "cancelled";
          if (error instanceof RunnerHelperBusyError) busy = true;
          else journalCaught(error, "runner-backend.consult.dispatch", request.itemId);
        }
      }
      if (!busy) return "agent_unavailable";
      await delay(poll, undefined, { signal: request.signal }).catch(() => undefined);
    }
  }

  return {
    async consult(request: ConsultRequest): Promise<ConsultOutcome> {
      const repositories = [...new Set(request.repositories)].slice(0, RUNNER_HELPER_REPOSITORIES);
      const command = await dispatch(request, repositories);
      if (typeof command === "string") return { refused: command };
      const unhandle = helpers.handle(command.id, undefined, async (name) => {
        const commit = repositories.includes(name) ? await options.defaultCommit(name) : null;
        return commit ? { commit } : null;
      });
      let settled: RunnerHelperResult | "cancelled" | "timeout" | "error" = "error";
      const ending = async (): Promise<{ refused: ConsultRefusal }> => {
        settled =
          deadlineReached(request.signal) || now() >= command.expiresAt ? "timeout" : "cancelled";
        if (settled === "cancelled") return { refused: "cancelled" };
        return { refused: (await helpers.acknowledged(command.id)) ? "expired" : "not_started" };
      };
      try {
        for (;;) {
          if (request.signal?.aborted || now() >= command.expiresAt) return await ending();
          if (!(await store.run((q) => liveSessionSteps(q, request)))) return await ending();
          let result: RunnerHelperResult | null;
          try {
            result = await helpers.result(command.id);
          } catch (error) {
            if (!(error instanceof HelperFencedError)) throw error;
            return await ending();
          }
          if (result) {
            settled = result;
            const text = result.text.trim();
            if (result.cancelled) return { refused: "cancelled" };
            if (result.timedOut) return { refused: "expired" };
            if (result.authRequired) return { refused: "agent_unavailable" };
            if (result.errorMessage || result.stopReason !== "end_turn" || !text)
              return { refused: "failed" };
            return { answer: text };
          }
          await delay(poll, undefined, { signal: request.signal }).catch(() => undefined);
        }
      } finally {
        unhandle();
        const outcome = settled;
        await store
          .transaction((q) =>
            options.placement.finishedSteps(q, {
              commandId: command.id,
              runnerId: command.runnerId,
              profile: command.profile,
              ...(typeof outcome === "string" ? { failure: outcome } : { result: outcome }),
              finishedAt: now(),
            }),
          )
          .catch((error: unknown) => journalCaught(error, "runner-backend.consult.settle", null));
        await helpers
          .finish(command.id)
          .catch((error: unknown) => journalCaught(error, "runner-backend.consult.finish", null));
      }
    },
  };
}
