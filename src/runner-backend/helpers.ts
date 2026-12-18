import { journal as writeJournal, journalCaught } from "../journal";
import { appendFileSync, mkdirSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { runDir, type RunAgentOptions, type RunAgentResult, type AcpEvent } from "../acp";
import { RunnerHelperBusyError, type RunnerHelpers } from "../runner-helpers";
import {
  isInRunnerScope,
  type PlacementAccount,
  type PlacementCandidate,
  type RunnerPlacement,
} from "../runner-placement";
import { ZodError } from "zod";
import {
  RunnerCommandRejectedError,
  RunnerSetupRequired,
  RunnerSlotsBusyError,
  RunnerUnavailableError,
  RunnerUpgradeWait,
  systemClock,
  UserFacingError,
} from "../core";
import {
  earliestRunnerCooldownSteps,
  getRunnerSteps,
  itemStartedRunnerWorkSteps,
  linearSessionClientIdSteps,
  recentRunnersSteps,
  runnerHelperAvailabilitySteps,
  runnerOwnerSteps,
  sessionActiveRuns,
  undeliveredHelperStreakSteps,
  workspaceSessionIdsSteps,
  type Db,
} from "../db";
import { type RunnerCommand, type RunnerHelperResult } from "../runner-protocol";
import { usageLimitWait } from "./usage-limit-wait";
import { isBusyRefusal } from "./model-wait";

import {
  RetryableRunnerError,
  runWithFailover,
  USAGE_LIMIT_RESUME_SLACK_MS,
  UsageLimitPause,
} from "./failover";

type HelperCommand = Extract<RunnerCommand, { type: "helper" }>;
class HelperProfileUnavailable extends Error {}

const HELD_JOURNAL_INTERVAL_MS = 5 * 60_000;
export const HELPER_LANE_BUSY =
  "Queued: the runner's helper lane is busy. Paws retries when it frees.";

export function noRunnerError(agent: string, details: readonly string[]): UserFacingError {
  const named = details.length ? `: ${details.join("; ")}.` : ".";
  const message = `No paired runner can run ${agent} for this issue right now${named} Check runner availability and usage limits, then retry.`;
  return new UserFacingError(message, { cause: new RunnerUnavailableError(message) });
}

export function commandRejected(kind: string, error: ZodError): RunnerCommandRejectedError {
  const issues = error.issues
    .map((issue) => `${issue.path.join(".") || "command"}: ${issue.message}`)
    .join("; ");
  return new RunnerCommandRejectedError(
    `Paws built a ${kind} command the runner protocol refuses: ${issues}`,
    { cause: error },
  );
}

export function createRemoteSessionAgentRunner(options: {
  store: Db;
  helpers: RunnerHelpers;
  now?: () => number;
  mono?: () => number;
  pollIntervalMs?: number;
  placement?: RunnerPlacement;
  journal?: (line: string) => void;
}) {
  const { store } = options;
  const now = options.now ?? Date.now;
  const mono = options.mono ?? systemClock.mono;
  const heldJournaled = new Map<string, number>();
  const noteHeld = (runnerId: string) => {
    const last = heldJournaled.get(runnerId);
    if (last !== undefined && now() - last < HELD_JOURNAL_INTERVAL_MS) return;
    heldJournaled.set(runnerId, now());
    (options.journal ?? writeJournal)(
      `runner ${runnerId}: holding back helper requests while its helper lane is taken`,
    );
  };
  const waiters = new Map<string, number>();
  const earliestCooldown = async (runnerIds: readonly string[], agent: string) =>
    runnerIds.length === 0
      ? null
      : store.run((q) => earliestRunnerCooldownSteps(q, { agent, now: now(), runnerIds }));
  const sessionRun = async (sessionId: string) => {
    const rows = await sessionActiveRuns(store, sessionId);
    return rows.length === 1 ? rows[0]! : null;
  };
  return {
    forSession(
      sessionId: string,
      purpose: HelperCommand["purpose"],
      onLaneWait?: (waiting: boolean) => Promise<void>,
      itemId?: string,
      requiredRunnerId?: string,
    ) {
      const attempt = async (
        input: RunAgentOptions,
        excluded: readonly string[],
        laneWait: (waiting: boolean) => Promise<void>,
        canFallBack = false,
      ): Promise<RunAgentResult> => {
        input.signal?.throwIfAborted();
        if (
          input.role !== "implementer" ||
          !input.profile ||
          !input.readOnly ||
          input.prepareOnly ||
          input.prepareInputFiles ||
          input.inputFiles?.length ||
          input.askTeam ||
          input.publishArtifact
        )
          throw new Error(
            "Remote session helper requires a read-only prompt without tools or files",
          );
        const profile = { ...input.profile, model: input.profile.model ?? null };
        const waitUntil = now() + (input.timeoutMs ?? 60_000);
        let command: HelperCommand | undefined;
        let placed: PlacementAccount | undefined;
        const cooling: string[] = [];
        const checks: { runnerId: string; until: number }[] = [];
        const reasons = new Map<string, Set<string>>();
        const note = (runnerId: string, reason: string) =>
          reasons.set(runnerId, (reasons.get(runnerId) ?? new Set()).add(reason));
        const held = new Set<string>();
        const upgrading = new Map<string, string>();
        let slotBusy = false;
        const request = {
          sessionId,
          itemId,
          ...(purpose === "finding_groups" ? { findingGroups: true } : {}),
          helperPurpose: purpose,
          profile,
          role: input.role,
          purpose: "helper" as const,
          excludeRunnerIds: excluded,
          signal: input.signal,
        };
        while (!command) {
          cooling.length = 0;
          checks.length = 0;
          reasons.clear();
          slotBusy = false;
          held.clear();
          upgrading.clear();
          const open =
            purpose === "classify" || purpose === "select_repository"
              ? await store.run((q) => options.helpers.openSteps(q, sessionId))
              : null;
          if (
            open?.purpose === purpose &&
            open.prompt === input.prompt &&
            (!requiredRunnerId || open.runnerId === requiredRunnerId)
          ) {
            command = open;
            placed = open.account ? { ...open.account, named: true } : undefined;
            break;
          }
          if (open) {
            held.add(open.runnerId);
            slotBusy = true;
          }
          let runners: readonly PlacementCandidate[] = [];
          const full: string[] = [];
          if (!open)
            runners = options.placement
              ? await options.placement.candidates({
                  ...request,
                  onRejected: (refusal) => {
                    const { runnerId, code, until } = refusal;
                    if (
                      (requiredRunnerId && runnerId !== requiredRunnerId) ||
                      !isInRunnerScope(refusal.eligibilityReason)
                    )
                      return;
                    if (refusal.eligibilityReason === "upgrading") {
                      upgrading.set(runnerId, refusal.detail);
                      return;
                    }
                    note(runnerId, refusal.detail.replaceAll("-", " "));
                    if (code === "upgrading" || isBusyRefusal(refusal)) {
                      slotBusy = true;
                      full.push(runnerId);
                      return;
                    }
                    if (code === "quota_cooldown") cooling.push(runnerId);
                    if (until !== undefined && until > now()) checks.push({ runnerId, until });
                  },
                })
              : await store.run((q) => recentRunnersSteps(q, now() - 60_000));
          const missed = new Set<string>();
          for (const runner of runners)
            if (await store.run((q) => undeliveredHelperStreakSteps(q, runner.id, now(), 1)))
              missed.add(runner.id);
          runners = [
            ...runners.filter((runner) => !missed.has(runner.id)),
            ...runners.filter((runner) => missed.has(runner.id)),
          ];
          for (const runnerId of full)
            if (
              (
                await store.run((q) =>
                  runnerHelperAvailabilitySteps(q, runnerId, now(), purpose !== "finding_groups"),
                )
              ).held
            )
              held.add(runnerId);
          for (const runner of runners) {
            if (
              (requiredRunnerId !== undefined && runner.id !== requiredRunnerId) ||
              excluded.includes(runner.id) ||
              (runner.account && excluded.includes(runner.account.bindingId))
            )
              continue;
            if (purpose === "finding_groups") {
              const owner = await store.run((q) => runnerOwnerSteps(q, runner.id));
              const clientId = await store.run((q) => linearSessionClientIdSteps(q, sessionId));
              if (
                !owner ||
                !clientId ||
                !(
                  await store.run((q) =>
                    workspaceSessionIdsSteps(q, owner.workspaceId, owner.userId, clientId),
                  )
                ).includes(sessionId)
              )
                continue;
            }
            try {
              placed = runner.account;
              command = await store.transaction(function* (q) {
                const { command: dispatched } = yield* options.helpers.dispatchSteps(q, {
                  runnerId: runner.id,
                  sessionId,
                  purpose,
                  profile,
                  prompt: input.prompt,
                  ...(runner.account?.named
                    ? {
                        account: {
                          accountId: runner.account.accountId,
                          bindingId: runner.account.bindingId,
                        },
                      }
                    : {}),
                });
                if (options.placement)
                  yield* options.placement.startedSteps(q, {
                    commandId: dispatched.id,
                    runnerId: runner.id,
                    sessionId,
                    itemId,
                    profile,
                    ...(runner.account ? { account: runner.account } : {}),
                    role: input.role,
                    purpose: "helper",
                    startedAt: now(),
                  });
                return dispatched;
              });
              break;
            } catch (caughtError1) {
              if (caughtError1 instanceof ZodError) throw commandRejected(purpose, caughtError1);
              const busy = caughtError1 instanceof RunnerHelperBusyError ? caughtError1 : null;
              if (busy) slotBusy = true;
              if (busy?.heldRunnerId) held.add(busy.heldRunnerId);
              else journalCaught(caughtError1, "helpers.forSession.immediate", null);
              // A dispatch that fails for any other reason is a cause the message must name.
              note(
                runner.id,
                busy
                  ? "helper lane busy"
                  : caughtError1 instanceof Error
                    ? caughtError1.message
                    : String(caughtError1),
              );
            }
          }
          if (command) break;
          if (purpose !== "finding_groups") for (const runnerId of held) noteHeld(runnerId);
          const waiting = slotBusy || upgrading.size > 0;
          if (slotBusy && now() >= waitUntil) throw new RunnerSlotsBusyError(HELPER_LANE_BUSY);
          if (waiting && now() >= waitUntil) {
            const names = async (runnerId: string) =>
              (await store.run((q) => getRunnerSteps(q, runnerId)))?.name ?? runnerId;
            const upgrades: { runner: string; detail: string }[] = [];
            for (const [runnerId, detail] of upgrading)
              upgrades.push({ runner: await names(runnerId), detail });
            const others: string[] = [];
            for (const [runnerId, why] of reasons)
              others.push(`${await names(runnerId)}: ${[...why].join(", ")}`);
            throw new RunnerUpgradeWait(upgrades, others);
          }
          if (waiting) await laneWait(true);
          if (!waiting) {
            if (canFallBack) throw new HelperProfileUnavailable();
            const runnerCooldown = await earliestCooldown(cooling, profile.agent);
            const cooldown = [...(runnerCooldown ? [runnerCooldown] : []), ...checks].sort(
              (a, b) => a.until - b.until,
            )[0];
            if (cooldown)
              throw new UsageLimitPause(
                profile.agent,
                cooldown.until + USAGE_LIMIT_RESUME_SLACK_MS,
                cooldown.until,
                cooldown.runnerId,
                async () =>
                  (await options.placement!.candidates(request)).map((runner) => runner.id),
              );
            const named = new Map<string, Set<string>>();
            for (const [runnerId, why] of reasons) {
              const name = (await store.run((q) => getRunnerSteps(q, runnerId)))?.name ?? runnerId;
              named.set(name, new Set([...(named.get(name) ?? []), ...why]));
            }
            if (
              itemId &&
              options.placement?.setupNeed &&
              !(await store.run((q) => itemStartedRunnerWorkSteps(q, itemId)))
            ) {
              const need = await options.placement.setupNeed(request);
              if (need) throw new RunnerSetupRequired(need);
            }
            throw noRunnerError(
              profile.agent,
              [...named].map(([runner, why]) => `${runner}: ${[...why].join(", ")}`),
            );
          }
          await delay(options.pollIntervalMs ?? 250, undefined, { signal: input.signal });
        }
        let accounted = false;
        let picked = false;
        const deadline = Math.min(command.expiresAt, now() + (input.timeoutMs ?? 60_000));
        waiters.set(command.id, (waiters.get(command.id) ?? 0) + 1);
        try {
          while (now() < deadline) {
            input.signal?.throwIfAborted();
            let result: RunnerHelperResult | null;
            try {
              result = await options.helpers.result(command.id);
            } catch (error) {
              if (now() < deadline) throw error;
              break;
            }
            if (!result && !picked) {
              picked = await options.helpers.acknowledged(command.id);
              await laneWait(!picked);
            }
            if (result) {
              await laneWait(false);
              const disposition = await store.transaction(function* (q) {
                return (
                  options.placement &&
                  (yield* options.placement.finishedSteps(q, {
                    commandId: command!.id,
                    runnerId: command!.runnerId,
                    profile: command!.profile,
                    result,
                    finishedAt: now(),
                  }))
                );
              });
              accounted = true;
              if (
                disposition?.retryable &&
                result.agentExited &&
                !result.cancelled &&
                !result.timedOut
              )
                throw new RetryableRunnerError(
                  command.runnerId,
                  result.authRequired
                    ? "The runner agent requires sign-in."
                    : "The runner agent exhausted its observed quota.",
                  undefined,
                  false,
                  placed?.named && !result.authRequired ? disposition.usageLimit : undefined,
                  false,
                  false,
                  placed?.named ? placed.bindingId : undefined,
                );
              if (purpose === "finding_groups") {
                if (
                  result.errorMessage ||
                  result.stopReason !== "end_turn" ||
                  result.timedOut ||
                  result.cancelled ||
                  result.authRequired ||
                  !result.agentExited
                )
                  throw new Error(
                    result.errorMessage ?? "Finding grouping helper did not complete.",
                  );
                await input.onEvent?.({
                  type: "session_update",
                  sessionId: result.sessionId ?? command.id,
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: result.text },
                  },
                });
                const { usage: _usage, ...run } = result;
                return { ...run, transcriptPath: "" };
              }
              const transcriptRunId = command.purpose === "classify" ? input.runId : command.id;
              const transcript = `${runDir(input.pawsRoot, transcriptRunId)}/acp.jsonl`;
              mkdirSync(runDir(input.pawsRoot, transcriptRunId), { recursive: true, mode: 0o700 });
              const events: AcpEvent[] = [
                {
                  type: "session_update",
                  sessionId: result.sessionId ?? command.id,
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: result.text },
                  },
                },
                { type: "prompt_complete", stopReason: result.stopReason },
              ];
              for (const event of events) {
                input.signal?.throwIfAborted();
                await options.helpers.current(command.id);
                appendFileSync(
                  transcript,
                  `${JSON.stringify({ t: new Date(now()).toISOString(), event })}\n`,
                  { mode: 0o600 },
                );
                await input.onEvent?.(event);
              }
              input.signal?.throwIfAborted();
              await options.helpers.current(command.id);
              const { usage: _usage, ...run } = result;
              return { ...run, transcriptPath: transcript };
            }
            await delay(options.pollIntervalMs ?? 250, undefined, { signal: input.signal });
          }
          if (purpose !== "finding_groups" && !(await options.helpers.acknowledged(command.id)))
            throw new RunnerSlotsBusyError(HELPER_LANE_BUSY);
          throw new Error("Remote session helper timed out");
        } finally {
          const others = (waiters.get(command.id) ?? 1) - 1;
          if (others > 0) waiters.set(command.id, others);
          else waiters.delete(command.id);
          // A locally aborted or expired helper is not evidence of a lost runner heartbeat.
          // Cleanup failures must not replace the original timeout, fence or cancellation error.
          try {
            if (!accounted && others === 0)
              await store.transaction(function* (q) {
                return (
                  options.placement &&
                  (yield* options.placement.finishedSteps(q, {
                    commandId: command.id,
                    runnerId: command.runnerId,
                    profile: command.profile,
                    failure: input.signal?.aborted
                      ? input.signal.reason instanceof Error &&
                        input.signal.reason.name === "TimeoutError"
                        ? "timeout"
                        : "cancelled"
                      : now() >= deadline
                        ? "timeout"
                        : "error",
                    finishedAt: now(),
                  }))
                );
              });
          } catch (error) {
            journalCaught(error, "helpers.forSession.accountingCleanup", null);
          }
          try {
            if (others === 0) await options.helpers.finish(command.id);
          } catch (error) {
            journalCaught(error, "helpers.forSession.finishCleanup", null);
          }
        }
      };
      return async (input: RunAgentOptions) => {
        let waiting = false;
        const laneWait = async (next: boolean) => {
          if (!onLaneWait || waiting === next) return;
          waiting = next;
          await onLaneWait(next).catch((error: unknown) =>
            journalCaught(error, "helpers.forSession.laneWait", null),
          );
        };
        const { fallbackProfile, ...primary } = input;
        const run = (profile: RunAgentOptions["profile"], canFallBack: boolean) =>
          runWithFailover(
            { ...primary, profile, timeoutMs: input.timeoutMs ?? 60_000 },
            (retried, excluded) => attempt(retried, excluded, laneWait, canFallBack),
            async () => {},
            usageLimitWait(
              { store, now, mono, interval: options.pollIntervalMs ?? 250 },
              () => sessionRun(sessionId),
              input,
            ),
          );
        try {
          if (purpose === "finding_groups") return await attempt(input, [], laneWait);
          return await run(input.profile, fallbackProfile !== undefined);
        } catch (error) {
          if (!(error instanceof HelperProfileUnavailable) || !fallbackProfile) throw error;
          input.signal?.throwIfAborted();
          (options.journal ?? writeJournal)(
            `helper ${purpose} item=${input.itemId}: no eligible runner for ${input.profile?.agent}/${input.profile?.model ?? "default"}; using ${fallbackProfile.agent}/${fallbackProfile.model ?? "default"}`,
          );
          return await run(fallbackProfile, false);
        } finally {
          await laneWait(false);
        }
      };
    },
  };
}
