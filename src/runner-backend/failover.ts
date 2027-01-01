import type { FallbackHistory, FallbackOutcome } from "../db";
import { RecoveryBudgetExhausted, USAGE_LIMIT_RETRY_MS, type RecoveryStop } from "../core";
import { USAGE_LIMIT_RESUME_SLACK_MS, UsageLimitPause, type UsageLimit } from "../executions";
import { redactAgentText } from "../runner-protocol";
import { journalCaught } from "../journal";
import { DEFAULT_RUN_TIMEOUT_MS, type RunAgentOptions, type RunAgentResult } from "../acp";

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
  ) {
    super(message);
  }
}

export class RunnerTurnTimedOut extends RetryableRunnerError {
  constructor(runnerId: string, transcriptPath: string, publishedEffects: boolean) {
    super(runnerId, "Remote run timed out", transcriptPath, publishedEffects, undefined, true);
  }
}

export type FailoverAttempt = (
  input: RunAgentOptions,
  excluded: readonly string[],
  limit: UsageLimit | undefined,
  placed: (place: string) => void,
  recovery?: { error: RetryableRunnerError; basePrompt: string },
) => Promise<RunAgentResult>;

/* Invariant: The session was handed over, and no runner that may take it is free yet. */
export class HandoverWait extends Error {
  override readonly name = "HandoverWait";
  constructor(cause: unknown) {
    super("The session waits for another runner.", { cause });
  }
}

/* Invariant: What the turns before a pause left behind. The job of the item saves it, so any control plane goes on. */
export type FailoverState = {
  policyKey: string;
  recoveries: number;
  leftMs: number;
  pendingUsage?: string;
  limit?: UsageLimit;
  added?: string;
  note?: string;
  stopped?: Pick<
    RetryableRunnerError,
    "runnerId" | "message" | "publishedEffects" | "restarted" | "handedOver"
  > &
    Partial<Pick<RetryableRunnerError, "transcriptPath" | "usageLimit" | "bindingId">>;
};

/* Invariant: A pause that is not over when `pause` looks ends this call, and the next look comes back with `resumed`. */
export type UsageLimitWait = {
  now(): number;
  pause(
    wait: UsageLimitPause | HandoverWait,
    profileChanged?: () => Promise<boolean>,
    state?: FailoverState,
  ): Promise<void>;
  resumed?: { state: FailoverState; resumeAt: number | null };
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

export function profileKey(value: RunAgentOptions["profile"]): string {
  return JSON.stringify(value ? [value.agent, value.provider, value.model, value.effort] : null);
}

export function failureCategory(error: Error): string {
  return `${error.name}: ${redactAgentText(error.message).replace(/[\w-]*\d[\w-]*/g, "#")}`;
}

export function failoverCallId(input: RunAgentOptions): string {
  const purpose = input.prepareOnly ? "prepare" : "work";
  return `${input.stage?.name ?? input.role}:${purpose}:${input.runId}`;
}

export async function runWithFailover(
  input: RunAgentOptions,
  attempt: FailoverAttempt,
  settle: (error: RetryableRunnerError) => Promise<void>,
  usageLimits?: UsageLimitWait,
  ledger?: FailoverLedger,
): Promise<RunAgentResult> {
  const excluded: string[] = [];
  const resumed = usageLimits?.resumed;
  const saved = resumed?.state;
  let { added = "", note = "", limit } = saved ?? {};
  let stopped = saved?.stopped && savedStop(saved.stopped);
  let deadline = performance.now() + (saved?.leftMs ?? input.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS);
  const recoveryLimit = input.turnRecoveries ?? MAX_RECOVERIES;
  let recoveries = saved?.recoveries ?? 0;
  let pendingUsage = saved?.pendingUsage;
  let place: string | undefined;
  let previous: { category: string; where: string } | undefined;
  const stops: RecoveryStop[] = [];
  const spend = (cause: Error, repeated = false) => {
    if (repeated || ++recoveries > recoveryLimit)
      throw new RecoveryBudgetExhausted(stops.length, [...stops], repeated, cause);
  };
  let profile = input.profile;
  let configuredProfileKey = saved?.policyKey ?? profileKey(profile);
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
  const pause = async (wait: UsageLimitPause | HandoverWait) => {
    const waitingAt = performance.now();
    await usageLimits!.pause(wait, profileChanged, {
      ...{ policyKey: configuredProfileKey, recoveries, added, note },
      leftMs: Math.max(0, deadline - waitingAt),
      ...(pendingUsage === undefined ? {} : { pendingUsage }),
      ...(limit ? { limit } : {}),
      ...(stopped ? { stopped: stopToSave(stopped) } : {}),
    });
    deadline += performance.now() - waitingAt;
  };
  const goOn = async (resumeAt: number | null, cause: () => Error) => {
    if (resumeAt !== null) {
      if (!pendingUsage && usageLimits!.now() < resumeAt) spend(cause());
      limit = undefined;
    }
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
  };
  await resume();
  if (resumed)
    await goOn(
      resumed.resumeAt,
      () => new Error("The work went on before the usage limit reset, and no account was free"),
    );
  for (;;) {
    input.signal?.throwIfAborted();
    try {
      const remaining = Math.floor(deadline - performance.now());
      if (remaining <= 0) throw new Error("Remote runner request timed out during failover");
      const result = await attempt(
        {
          ...{ ...input, profile, timeoutMs: remaining },
          prompt: [input.prompt + added, note].filter(Boolean).join("\n\n"),
        },
        excluded,
        limit,
        (selected) => {
          if (pendingUsage !== undefined && pendingUsage !== selected)
            spend(new Error("The previous account reached its usage limit"));
          pendingUsage = undefined;
          place = selected;
        },
        stopped && { error: stopped, basePrompt: input.prompt + added },
      );
      await ledger?.finish();
      return result;
    } catch (error) {
      if (usageLimits && (error instanceof UsageLimitPause || error instanceof HandoverWait)) {
        const resumeAt = error instanceof UsageLimitPause ? error.resumeAt : null;
        if (resumeAt !== null && resumeAt <= usageLimits.now()) spend(error);
        await pause(error);
        await goOn(resumeAt, () => error);
        journalCaught(
          error,
          "failover.runWithFailover.pause",
          input.itemId,
          resumeAt === null ? "waiting for an eligible runner" : "waiting for usage reset",
        );
        continue;
      }
      if (!(error instanceof RetryableRunnerError)) throw error;
      input.signal?.throwIfAborted();
      const usageLimit = usageLimits ? error.usageLimit : undefined;
      const excludedKey = usageLimit
        ? ""
        : error.handedOver
          ? error.runnerId
          : error.restarted
            ? ""
            : (error.bindingId ?? error.runnerId);
      const category =
        usageLimit || error.handedOver ? null : failureCategory(error).slice(0, 1000);
      const where = error.bindingId ? `${error.runnerId} / ${error.bindingId}` : error.runnerId;
      const reason = redactAgentText(error.message).slice(0, 1000);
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
      if (!usageLimit) spend(error, repeated);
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
      if (approved) added += `\n\nContinuation instructions:\n${approved}`;
      stopped = error;
      if (usageLimit) {
        note =
          "The agent stopped at its usage limit. Continue the same task from where it stopped.";
        if (recoveries >= recoveryLimit) {
          const { resumeAt, resetsAt, runnerId } = limit!;
          const spent = new UsageLimitPause(
            ...([profile?.agent ?? "agent", resumeAt, resetsAt, runnerId] as const),
          );
          await pause(spent);
          await goOn(resumeAt, () => spent);
        }
        continue;
      }
      note = [
        // Why: A handed-over session may be restored on the new runner, so it is not always fresh.
        error.handedOver ? "" : "Continue in a fresh agent session.",
        error.message,
      ]
        .filter(Boolean)
        .join("\n\n");
    }
  }
}

function stopToSave(error: RetryableRunnerError): NonNullable<FailoverState["stopped"]> {
  const { runnerId, message, publishedEffects, restarted, handedOver } = error;
  const { transcriptPath, usageLimit, bindingId } = error;
  return {
    ...{ runnerId, message, publishedEffects, restarted, handedOver },
    ...(transcriptPath === undefined ? {} : { transcriptPath }),
    ...(usageLimit ? { usageLimit } : {}),
    ...(bindingId === undefined ? {} : { bindingId }),
  };
}

function savedStop(saved: NonNullable<FailoverState["stopped"]>): RetryableRunnerError {
  return new RetryableRunnerError(
    ...([saved.runnerId, saved.message, saved.transcriptPath, saved.publishedEffects] as const),
    ...([saved.usageLimit, saved.restarted, saved.handedOver, saved.bindingId] as const),
  );
}
