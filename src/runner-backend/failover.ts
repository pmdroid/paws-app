import { createHash } from "node:crypto";
import type { FallbackHistory, FallbackOutcome } from "../db";
import { RecoveryBudgetExhausted, USAGE_LIMIT_RETRY_MS, type RecoveryStop } from "../core";
import { redactAgentText } from "../runner-protocol";
import { journalCaught } from "../journal";
import {
  DEFAULT_RUN_TIMEOUT_MS,
  turnNeeds,
  type RunAgentOptions,
  type RunAgentResult,
} from "../acp";

export class RetryableRunnerError extends Error {
  override readonly name = "RetryableRunnerError";
  constructor(
    readonly runnerId: string,
    message: string,
    readonly transcriptPath?: string,
    readonly publishedEffects = false,
    readonly usageLimit?: { resetsAt: number | null; recheckAt?: number },
    readonly restarted = false,
    readonly handedOver = false,
    readonly bindingId?: string,
    readonly runnerFault = false,
  ) {
    super(message);
  }
}

export class RunnerTurnTimedOut extends RetryableRunnerError {
  constructor(runnerId: string, transcriptPath: string, publishedEffects: boolean) {
    super(runnerId, "Remote run timed out", transcriptPath, publishedEffects, undefined, true);
  }
}

export const USAGE_LIMIT_RESUME_SLACK_MS = 60_000;

export class UsageLimitPause extends Error {
  override readonly name = "UsageLimitPause";
  constructor(
    readonly agent: string,
    readonly resumeAt: number,
    readonly resetsAt: number | null,
    readonly runnerId: string | null,
    readonly readyRunners?: () => Promise<readonly string[]>,
    readonly quotaOnly = false,
  ) {
    super(
      `${agent} reached its usage limit${resetsAt === null ? "" : ` until ${new Date(resetsAt).toISOString()}`}`,
    );
  }
}

export type UsageLimit = { runnerId: string; resetsAt: number | null; resumeAt: number };

export type FailoverAttempt = (
  input: RunAgentOptions,
  excluded: readonly string[],
  limit: UsageLimit | undefined,
  placed: (place: string) => void,
  recovery?: { error: RetryableRunnerError; basePrompt: string },
) => Promise<RunAgentResult>;

export type UsageLimitWait = {
  now(): number;
  pause(limit: UsageLimitPause, profileChanged?: () => Promise<boolean>): Promise<void>;
};

export type FailoverLedger = {
  load(policyKey: string): Promise<FallbackHistory>;
  record(entry: {
    policyKey: string;
    outcome: FallbackOutcome;
    runnerId: string;
    excludedKey: string;
    failure?: { where: string; reason: string; category: string | null };
  }): Promise<void>;
  finish(): Promise<void>;
};

export const MAX_RECOVERIES = 2;

export function failureCategory(error: Error): string {
  return `${error.name}: ${redactAgentText(error.message).replace(/[\w-]*\d[\w-]*/g, "#")}`;
}

export function failoverCallId(input: RunAgentOptions): string {
  const purpose = input.prepareOnly ? "prepare" : "work";
  if (turnNeeds(input).workspace === "branch")
    return `${input.stage?.name ?? input.role}:${purpose}:${input.runId}`;
  const review = createHash("sha256")
    .update(
      JSON.stringify([
        input.prompt,
        input.reviewCommand ?? null,
        input.mainSha ?? null,
        input.resume?.replayPrompt ?? null,
      ]),
    )
    .digest("hex")
    .slice(0, 40);
  return `${input.stage?.name ?? "reviewer"}:${purpose}:${review}`;
}

export async function runWithFailover(
  input: RunAgentOptions,
  attempt: FailoverAttempt,
  settle: (error: RetryableRunnerError) => Promise<void>,
  usageLimits?: UsageLimitWait,
  ledger?: FailoverLedger,
): Promise<RunAgentResult> {
  const excluded: string[] = [];
  let prompt = input.prompt;
  let basePrompt = prompt;
  let recovery: Parameters<FailoverAttempt>[4];
  let deadline = performance.now() + (input.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS);
  let limit: UsageLimit | undefined;
  const recoveryLimit = input.turnRecoveries ?? MAX_RECOVERIES;
  let recoveries = 0;
  let pendingUsage: string | undefined;
  let place: string | undefined;
  let previous: { category: string; where: string } | undefined;
  const stops: RecoveryStop[] = [];
  const spend = (cause: Error, repeated = false) => {
    if (repeated || ++recoveries > recoveryLimit)
      throw new RecoveryBudgetExhausted(stops.length, [...stops], repeated, cause);
  };
  let profile = input.profile;
  const profileKey = (value: RunAgentOptions["profile"]) =>
    JSON.stringify(value ? [value.agent, value.provider, value.model, value.effort] : null);
  let configuredProfileKey = profileKey(profile);
  const profileChanged = async () =>
    input.resolveProfile !== undefined &&
    profileKey(await input.resolveProfile()) !== configuredProfileKey;
  const resume = async () => {
    if (!ledger) return;
    const history = await ledger.load(configuredProfileKey);
    excluded.push(...history.excluded);
    if (stops.length === 0 && history.stops) {
      stops.push(...history.stops.map(({ where, reason }) => ({ where, reason })));
      const last = history.stops.at(-1);
      if (last?.category) previous = { where: last.where, category: last.category };
    }
    recoveries = Math.max(recoveries, history.recoveries);
    pendingUsage ??= history.pendingUsage;
    const penultimate = history.stops?.at(-2);
    const latest = history.stops?.at(-1);
    const repeated =
      !!latest?.category &&
      penultimate?.category === latest.category &&
      penultimate.where !== latest.where;
    if (repeated || recoveries > recoveryLimit)
      throw new RecoveryBudgetExhausted(
        stops.length,
        [...stops],
        repeated,
        new Error("The recovery budget was spent before Paws restarted"),
      );
  };
  await resume();
  for (;;) {
    input.signal?.throwIfAborted();
    try {
      const remaining = Math.floor(deadline - performance.now());
      if (remaining <= 0) throw new Error("Remote runner request timed out during failover");
      const result = await attempt(
        { ...input, profile, prompt, timeoutMs: remaining },
        excluded,
        limit,
        (selected) => {
          if (pendingUsage !== undefined && pendingUsage !== selected)
            spend(new Error("The previous account reached its usage limit"));
          pendingUsage = undefined;
          place = selected;
        },
        recovery,
      );
      await ledger?.finish();
      return result;
    } catch (error) {
      if (error instanceof UsageLimitPause && usageLimits) {
        if (error.resumeAt <= usageLimits.now()) spend(error);
        const waitingAt = performance.now();
        await usageLimits.pause(error, profileChanged);
        if (!pendingUsage && usageLimits.now() < error.resumeAt) spend(error);
        if (input.resolveProfile) {
          const latest = await input.resolveProfile();
          const latestKey = profileKey(latest);
          if (latestKey !== configuredProfileKey) {
            profile = latest;
            configuredProfileKey = latestKey;
            excluded.length = 0;
            await resume();
          }
        }
        input.signal?.throwIfAborted();
        deadline += performance.now() - waitingAt;
        limit = undefined;
        journalCaught(
          error,
          "failover.runWithFailover.pause",
          input.itemId,
          "waiting for usage reset",
        );
        continue;
      }
      if (!(error instanceof RetryableRunnerError)) throw error;
      input.signal?.throwIfAborted();
      const usageLimit = usageLimits ? error.usageLimit : undefined;
      const excludedKey =
        usageLimit || error.runnerFault
          ? ""
          : error.handedOver
            ? error.runnerId
            : error.restarted
              ? ""
              : (error.bindingId ?? error.runnerId);
      const category =
        usageLimit || error.handedOver || error.runnerFault
          ? null
          : failureCategory(error).slice(0, 1000);
      const where = error.bindingId ? `${error.runnerId} / ${error.bindingId}` : error.runnerId;
      const reason = redactAgentText(error.message).slice(0, 1000);
      if (!error.runnerFault)
        await ledger?.record({
          policyKey: configuredProfileKey,
          outcome: usageLimit ? "usage_limit" : error.handedOver ? "handed_over" : "failed",
          runnerId: error.runnerId,
          excludedKey,
          failure: { where, reason, category },
        });
      await settle(error);
      input.signal?.throwIfAborted();
      stops.push({ where, reason });
      const repeated =
        category !== null && previous?.category === category && previous.where !== where;
      previous = category === null ? undefined : { category, where };
      if (!usageLimit && !error.runnerFault) spend(error, repeated);
      if (error instanceof RunnerTurnTimedOut)
        deadline = performance.now() + (input.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS);
      else if (performance.now() >= deadline) throw error;
      if (usageLimit) {
        limit = {
          runnerId: error.runnerId,
          resetsAt: usageLimit.resetsAt,
          resumeAt:
            usageLimit.resetsAt === null
              ? (usageLimit.recheckAt ?? usageLimits!.now() + USAGE_LIMIT_RETRY_MS)
              : usageLimit.resetsAt + USAGE_LIMIT_RESUME_SLACK_MS,
        };
        pendingUsage = place ?? error.runnerId;
        if (recoveries >= recoveryLimit) {
          const waitingAt = performance.now();
          const pause = new UsageLimitPause(
            profile?.agent ?? "agent",
            limit.resumeAt,
            limit.resetsAt,
            limit.runnerId,
          );
          await usageLimits!.pause(pause, profileChanged);
          input.signal?.throwIfAborted();
          deadline += performance.now() - waitingAt;
          limit = undefined;
        }
      } else if (error.handedOver) {
        if (!excluded.includes(excludedKey)) excluded.push(excludedKey);
      } else {
        if (excludedKey && !excluded.includes(excludedKey)) excluded.push(excludedKey);
      }
      let approved = "";
      if (error.publishedEffects) {
        if (!input.askTeam)
          throw new Error(
            "The interrupted runner published an artifact or asked a question. Review the existing result before continuing.",
            { cause: error },
          );
        const waitingAt = performance.now();
        const answer = await input.askTeam.ask(
          {
            question:
              "The runner stopped after publishing an artifact or asking a question. Review the existing result and reply with instructions to continue.",
          },
          {
            itemId: input.itemId,
            runId: input.runId,
            role: input.role,
            signal: input.signal ?? new AbortController().signal,
          },
        );
        input.signal?.throwIfAborted();
        deadline += performance.now() - waitingAt;
        approved = answer.answer;
      }
      journalCaught(
        error,
        "failover.runWithFailover.floor",
        input.itemId,
        "retrying runner failure",
      );
      await input.beforeRecovery?.();
      if (approved) basePrompt = `${basePrompt}\n\nContinuation instructions:\n${approved}`;
      recovery = { error, basePrompt };
      if (usageLimit) {
        prompt = [
          basePrompt,
          "The agent stopped at its usage limit. Continue the same task from where it stopped.",
        ]
          .filter(Boolean)
          .join("\n\n");
        continue;
      }
      prompt = [
        basePrompt,
        // Why: A handed-over session may be restored on the new runner, so it is not always fresh.
        error.handedOver ? "" : "Continue in a fresh agent session.",
        error.message,
      ]
        .filter(Boolean)
        .join("\n\n");
    }
  }
}
