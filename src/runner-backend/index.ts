import { recoveryPrompt, type FailoverContext } from "./recovery-note";
import { PLANNING_PLACES, clearPlacementRace, recordPlacementRace } from "../scheduler";
import { journal, journalCaught, startPhaseClock } from "../journal";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  existsSync,
  writeFileSync,
  openSync,
  closeSync,
  fstatSync,
  constants,
} from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { relative, sep } from "node:path";
import {
  unansweredRunnerQuestionsSteps,
  setRunnerWorkConsumedSequenceSteps,
  askedQuestionRowSteps,
  questionRowByIdSteps,
  anyActiveRunnerSteps,
  endLostRunnerWorkSteps,
  awaitLostPublicationSteps,
  getRunSteps,
  releaseTestPermit,
  takeTestPermitSteps,
  runnerTestCapacitySteps,
  markRunSteps,
  applyWorkItemEventSteps,
  finishRunnerWorkSteps,
  deleteRunnerWorkGrantsSteps,
  recordRunHangSteps,
  itemStartedRunnerWorkSteps,
  attachableRunnerWorkCommandSteps,
  reopenPublishedRunnerWorkSteps,
  runnerTurnWaitSteps,
  onlineMemberRunnersSteps,
  runnerHostVersionSteps,
  runnerLastSeenSteps,
  runnerNameSteps,
  runnerOnlineSteps,
  runnerWorkGenerationSteps,
  runnerWorkLivenessSteps,
  runnerWorkAssignmentSteps,
  runnerWorkUnreachableSteps,
  runWaitsOnQuestionSteps,
  setRunnerWorkCursorSteps,
  usageLimitResetSteps,
  getTaskModeSteps,
  getTaskSteps,
  runnerPlanningSessionsSteps,
  closeFallbackAttemptsSteps,
  fallbackHistorySteps,
  getPublishedHeadSteps,
  getWorkItemSteps,
  missingModelOptions,
  runnerRejectionsLine,
  reachTimeLimit,
  refundLostTurnAsync,
  listHooks,
  startAgentWait,
  endAgentWait,
  pinnedSlotsReservedSteps,
  releasePinnedSlotSteps,
  clearCiWaitSteps,
  recordFallbackAttemptSteps,
  runnerCommandAcknowledgedBySteps,
  runnerHasCapacitySteps,
  runnerLaneHelperWaitingSteps,
  runnerOccupancySteps,
  runnerSlotsHeldBetweenCommandsSteps,
  latestItemIssueVmSteps,
  saveCheckpoint,
  saveCheckpointSteps,
  runnerLeaseCutoff,
  runnerEventsAfterSteps,
  clearRunnerSessionMoveSteps,
  noteRunnerSessionMoveSteps,
  recordItemCandidateSteps,
  getItemCandidateSteps,
  releaseRunnerReservation,
  releaseRunnerReservationSteps,
  reserveRunnerSlotSteps,
  renewRunnerReservationSteps,
  lockRunnerReservationSteps,
  RUNNER_RESERVATION_MS,
  runnerReservationHolder,
  unassignedRunnerReservationsSteps,
  type Db,
  type Q,
  type Steps,
  RUNNER_FULL,
  createRunWaker,
  whileJobSlotReleased,
  itemPhaseOperation,
} from "../db";
import {
  ArtifactRejectedError,
  assertDescendsFromAny,
  DEFAULT_RUN_TIMEOUT_MS,
  candidateRef,
  git,
  mirrorPath,
  recoverAcpConversation,
  snapshotAgentInputs,
  snapshotImplementationSkills,
  runDir,
  type AcpEvent,
  type AcpEventOrigin,
  type RunAgentOptions,
  type RunAgentResult,
} from "../acp";
import { answerPolicyRequest } from "./closeout-policy";
import {
  RunnerTeardownPending,
  RunnerWorkFencedError,
  STOP_CHECKPOINT_WINDOW_MS,
  type RunnerWork,
} from "../runner-work";
import type { RunnerResults } from "../runner-results";
import type { RunnerHealth } from "../runner-health";
import type { RunnerArtifactStore } from "../runner-artifacts";
import {
  HOST_TOOL_LIMITS,
  MINIMUM_RUNNER_VERSION,
  REVIEW_BRIEF_LIMIT,
  REVIEW_EXPLANATION_LIMIT,
  REVIEW_LOCATION_LIMIT,
  RUNNER_LEASE_GRACE_MS,
  redactedJson,
  runnerReleaseAtLeast,
  withSignedOutAuth,
  type HostToolDefinitions,
  type RunnerCommand,
  type RunnerEvent,
  type RunnerResult,
} from "../runner-protocol";

import type { RunnerTranscripts } from "../runner-transcripts";
import type { RunnerInputStore } from "../runner-inputs";
import { CandidateMismatch, fastForwardToBranchTip, restartCandidateFrom } from "./candidate";
import { agentName, usageLimitWait } from "./usage-limit-wait";
import { createRemoteCancellation } from "./cancel";
import { createRemoteHandover } from "./handover";
import { conversationTurns } from "./conversation";
import { ZodError } from "zod";
import { commandRejected, HELPER_LANE_BUSY, noRunnerError } from "./helpers";
import type { RunnerHelpers } from "../runner-helpers";
import { createRemoteCheckpoint, recordRunnerCheckpoint } from "./checkpoint";
import {
  CheckpointLookupFailed,
  ensureStartOnRemote,
  ensureStoredStartOnGitHub,
  lostCommitsNote,
  storedCheckpointStart,
  RemoteStartUnverified,
  type GitHubCommits,
} from "./start-commit";
import {
  planSessionRestoreSteps,
  runnerGoneReason,
  sessionMoveNotice,
  type SessionRestorePlan,
} from "./session-restore";
import {
  RetryableRunnerError,
  RunnerTurnTimedOut,
  failoverCallId,
  runWithFailover,
  USAGE_LIMIT_RESUME_SLACK_MS,
  UsageLimitPause,
  type FailoverAttempt,
  type FailoverLedger,
  type UsageLimit,
} from "./failover";
import {
  accountLimits,
  busyRunners,
  EXCLUDED_AFTER_FAILURE,
  modelMissWait,
  waitsOutRefusals,
} from "./model-wait";
import {
  AgentHungError,
  RemoteRunTimedOut,
  HANG_ASK_AFTER,
  checkpointRef,
  checkpointStart,
  isReadOnlyTaskMode,
  isResponseTaskMode,
  PawsShutdown,
  RunnerCapacityWait,
  RunnerModelUnavailable,
  StaleQuestionOwner,
  assertQuestionOwner,
  RunnerSetupRequired,
  RunnerUnavailableError,
  RunnerRepositoryRefused,
  RunnerSlotsBusyError,
  RunnerUpgradeWait,
  SavedWorkNotOnBranch,
  SavedWorkRewritten,
  WORKSPACE_HOOK_LIMIT,
  systemClock,
  type WorkspaceHook,
  ulid,
} from "../core";
import {
  BINDING_REASON_TEXT,
  isInRunnerScope,
  sessionHolderSteps,
  handedOverFromSteps,
  runRunnerSteps,
  PlacementRaceError,
  quotaOnlyRefusal,
  RUNNER_ONLINE_MS,
  SESSION_GRACE_MS,
  SKILLS_UNREADABLE,
  type PlacementAccount,
  type PlacementDisposition,
  type PlacementRefusal,
  type RunnerPlacement,
} from "../runner-placement";

/** The runner did not finish preparing the agent in time. It is temporary, so the item retries. */
export class RemotePreparationTimeout extends Error {
  override readonly name = "TimeoutError";
  constructor() {
    super("Remote agent preparation timed out");
  }
}

const FENCED = Symbol("fenced");
const ALREADY_PLACING: Omit<PlacementRefusal, "runnerId"> = {
  code: "no_free_capacity",
  detail: "the run is already being placed",
};

const PREPARATION_TIMEOUT_MS = 120_000;
const PREPARATION_QUEUE_MS = 15 * 60_000;

const DEFAULT_POLL_INTERVAL_MS = 250;
/** Above the longest silent tool call seen; a run this quiet must be confirmed by its runner. */
const DEFAULT_SILENT_RUN_MS = 20 * 60_000;
/** A confirmation older than this no longer counts: runners heartbeat every 15 seconds. */
const RUN_CONFIRMATION_MS = 60_000;
/** A run this quiet is hung even when its runner still confirms it: the agent is stopped. */
const DEFAULT_HUNG_RUN_MS = 45 * 60_000;
const RUN_LOST_THOUGHT = "The runner lost this run after it restarted; continuing from the branch.";
const RUN_HUNG_THOUGHT = (minutes: number) =>
  `The agent sent nothing for ${minutes} minutes, so Paws stopped it; continuing from the branch.`;
const RUN_LOST_MESSAGE = "The runner no longer runs this command.";
const BELOW_MINIMUM_THOUGHT = `Runner below minimum version ${MINIMUM_RUNNER_VERSION.join(".")}: it did not finish this run within its limit, so Paws released it; continuing from the branch.`;
export const restoredCheckpointNote = (sha: string) =>
  `This checkout holds the work saved at the last checkpoint (${sha.slice(0, 8)}) of the turn before this one, as uncommitted changes. Read git status and git diff, keep that work, and continue from it.`;

async function earlierSession(
  store: Db,
  itemId: string,
  runnerId: string,
  agent: string,
  bindingId: string | undefined,
): Promise<string | undefined> {
  const holder = await store.run((q) => sessionHolderSteps(q, itemId));
  return holder?.runnerId === runnerId &&
    holder.agent === agent &&
    (bindingId === undefined || holder.bindingId === bindingId)
    ? holder.sessionId
    : undefined;
}

function reviewContext(
  review: NonNullable<RunAgentOptions["reviewCommand"]>,
): NonNullable<Extract<RunnerCommand, { type: "review" }>["reviewCommand"]> {
  const brief = review.brief?.trim().slice(0, REVIEW_BRIEF_LIMIT);
  const earlier = (review.earlier ?? [])
    .filter((entry) => /^[a-f0-9]{7,64}$/.test(entry.head) && entry.location.trim())
    .slice(0, 50)
    .map((entry) => ({
      ...entry,
      location: entry.location.slice(0, REVIEW_LOCATION_LIMIT),
      explanation: entry.explanation.slice(0, REVIEW_EXPLANATION_LIMIT),
    }));
  return {
    base: review.base,
    ...(brief ? { brief } : {}),
    ...(earlier.length > 0 ? { earlier } : {}),
  };
}

type WorkPlacement = Parameters<RunnerPlacement["candidates"]>[0] & {
  checks?: boolean;
  testNeed?: RunAgentOptions["testNeed"];
};
type WorkCommand = Extract<RunnerCommand, { type: "run" | "checks" | "review" | "task" }>;

function commandAccount(account: PlacementAccount | undefined) {
  return account?.named
    ? { account: { accountId: account.accountId, bindingId: account.bindingId } }
    : {};
}

function failedBinding(
  account: PlacementAccount | undefined,
  result: { authRequired?: boolean },
): string | undefined {
  return account?.named && result.authRequired ? account.bindingId : undefined;
}

function snapshotCommit(workspace: string, repository: { owner: string; repo: string }) {
  const fd = openSync(`${workspace}.repository.json`, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = fstatSync(fd);
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.uid !== process.getuid?.() ||
      (info.mode & 0o077) !== 0 ||
      info.size > 65536
    )
      throw new Error("Repository snapshot metadata is unsafe");
    const saved = JSON.parse(readFileSync(fd, "utf8")) as {
      owner?: unknown;
      repo?: unknown;
      commit?: unknown;
    };
    if (
      saved.owner !== repository.owner ||
      saved.repo !== repository.repo ||
      typeof saved.commit !== "string" ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(saved.commit)
    )
      throw new Error("Repository snapshot binding changed");
    return saved.commit;
  } finally {
    closeSync(fd);
  }
}

export function createRemoteAgentRunner(options: {
  store: Db;
  failoverContext?: () => FailoverContext;
  work: RunnerWork;
  results: RunnerResults;
  health: RunnerHealth;
  artifacts?: RunnerArtifactStore;
  transcripts?: Pick<RunnerTranscripts, "download">;
  inputs?: Pick<RunnerInputStore, "stage" | "stagePrompt">;
  fetchCandidate(input: {
    itemId: string;
    mirror: string;
    ref: string;
    baseSha: string;
    candidateSha: string;
    branch: string;
    remoteUrl: string;
    networkGit: (args: string[]) => Promise<string>;
    signal: AbortSignal;
  }): Promise<void>;
  checkpointBot?: (
    repository: string,
  ) => Promise<NonNullable<Extract<RunnerCommand, { type: "run" }>["checkpointBot"]>>;
  storedCandidates?: (repository: { owner: string; repo: string }) => GitHubCommits;
  storedCheckpoint?: (
    itemId: string,
    workspaceId: string,
    sha: string,
  ) => Promise<StoredCheckpoint | null>;
  now?: () => number;
  mono?: () => number;
  pollIntervalMs?: number;
  /** How long a run may go without a runner event before Paws asks whether the runner has it. */
  silentRunMs?: number;
  /** How long a run may go without a runner event before Paws stops it, confirmed or not. */
  hungRunMs?: number;
  placement?: RunnerPlacement;
  instanceId: string;
  agentRead?: {
    open(input: {
      commandId: string;
      itemId: string;
      runId: string;
      repository: string | null;
    }): Promise<boolean>;
    tokens(commandId: string): readonly string[];
    close(commandId: string): Promise<void>;
  };
}) {
  const { store, work, results, health } = options;
  const now = options.now ?? Date.now;
  const mono = options.mono ?? systemClock.mono;
  const interval = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const waker = createRunWaker(store, interval);
  const runCheckMs = options.pollIntervalMs ?? waker.backstopMs;
  const silentRunMs = options.silentRunMs ?? DEFAULT_SILENT_RUN_MS;
  const hungRunMs = Math.max(silentRunMs, options.hungRunMs ?? DEFAULT_HUNG_RUN_MS);
  const { instanceId } = options;
  const reserved = async (runId: string) =>
    (await runnerReservationHolder(store, runId, now(), instanceId)) !== null;
  const readers = new Set<string>();
  /** Items told that their runner lost a run, so a run lost again on a retry says it once. */
  const toldLost = new Set<string>();
  function usageLimitReset(agent: string, sessionId: string | null) {
    return store.run((q) => usageLimitResetSteps(q, agent, sessionId, now()));
  }
  async function runnerName(runnerId: string) {
    return (await store.run((q) => runnerNameSteps(q, runnerId))) ?? runnerId;
  }
  /** Workspace hooks for the run's agent, signed into the command with everything else. */
  async function runHooks(agent: string): Promise<{ hooks?: WorkspaceHook[] }> {
    const hooks = (await listHooks(store)).filter((hook) =>
      (hook.agents as readonly string[]).includes(agent),
    );
    return hooks.length ? { hooks: hooks.slice(0, WORKSPACE_HOOK_LIMIT) } : {};
  }
  async function select(
    itemId: string,
    placement: WorkPlacement,
    limit?: UsageLimit,
    rejected: PlacementRefusal[] = [],
  ) {
    const offered: string[] = [];
    const untils: number[] = [];
    const selected = await place(itemId, placement, rejected, offered, untils);
    if (selected) {
      toldUnfit.delete(itemId);
      return { ...selected, offered };
    }
    const details: string[] = [];
    const upgrades: { runner: string; detail: string }[] = [];
    const others: string[] = [];
    for (const runnerId of new Set(rejected.map((refusal) => refusal.runnerId))) {
      const reasons = rejected.filter((refusal) => refusal.runnerId === runnerId);
      const line = `${await runnerName(runnerId)}: ${reasons.map(({ detail }) => detail).join(", ")}`;
      details.push(line);
      const upgrade = reasons.find(({ eligibilityReason }) => eligibilityReason === "upgrading");
      if (upgrade) upgrades.push({ runner: await runnerName(runnerId), detail: upgrade.detail });
      else others.push(line);
    }
    if (!details.length) details.push("no paired runners in the task workspace");
    console.warn("Runner placement failed", {
      itemId,
      role: placement.role,
      purpose: placement.purpose,
      rejected: details,
    });
    // No runner the delegator may use, as opposed to usable runners that are busy: a first start
    // holds the task until the delegator sets a runner up. Later runs wait as before.
    const busy = [
      ...new Set([
        ...busyRunners(rejected),
        ...rejected
          .filter(({ detail }) => detail.startsWith(`${TEST_UNFIT} `))
          .map(({ runnerId }) => runnerId),
      ]),
    ];
    const agent = placement.profile?.agent;
    const model = placement.profile?.model;
    const alternatives = offered.length ? null : missingModelOptions(rejected);
    if (agent && model && alternatives)
      throw new RunnerModelUnavailable(placement.role, agent, model, alternatives, details);
    const placementReasons = [runnerRejectionsLine(details)];
    if (agent && !offered.length && rejected.some(({ code }) => code === "not_signed_in")) {
      const vm = await store.run((q) => latestItemIssueVmSteps(q, itemId));
      if (
        vm?.runnerId &&
        vm.state === "awake" &&
        rejected.some(({ runnerId, code }) => runnerId === vm.runnerId && code === "not_signed_in")
      )
        throw noRunnerError(agent, [`${await runnerName(vm.runnerId)}: agent not signed in`]);
    }
    if (
      !busy.length &&
      (offered.length
        ? !limit && waitsOutRefusals(rejected)
        : rejected.some(({ code }) => code === "upgrading"))
    )
      throw !offered.length && upgrades.length
        ? new RunnerUpgradeWait(upgrades, others)
        : new RunnerCapacityWait([], undefined, placementReasons);
    if (!busy.length && !offered.length && rejected.some(({ code }) => code === "runner_fault"))
      throw new RunnerCapacityWait([], undefined, placementReasons, false, [], undefined, true);
    const refused =
      offered.length === 0 && placement.role === "implementer" && placement.purpose !== "helper"
        ? ((await options.placement?.repositoryRefusals?.(placement)) ?? null)
        : null;
    if (refused) throw new RunnerRepositoryRefused(refused.repository, refused.refusals);
    if (offered.length === 0 && options.placement?.setupNeed && !(await startedWork(itemId))) {
      const need = await options.placement.setupNeed(placement);
      if (need) throw new RunnerSetupRequired(need);
    }
    const accountCheck = untils.filter((until) => until > now()).sort((a, b) => a - b)[0];
    const resetsAt = agent
      ? (accountCheck ??
        (await usageLimitReset(
          agent,
          (await store.run((q) => getWorkItemSteps(q, itemId)))?.sessionKey ?? null,
        )))
      : null;
    const heldForSession =
      !placement.pinnedRunnerId &&
      placement.session !== undefined &&
      offered.length === 1 &&
      offered[0] === placement.session.runnerId;
    const modelProbeRunners = rejected
      .filter(({ code }) => code === "model_not_offered")
      .map(({ runnerId }) => runnerId);
    const modelWait = Boolean(busy.length === 0 && agent && model && modelProbeRunners.length);
    if (
      (resetsAt === null || heldForSession || busy.length > 0) &&
      (busy.length > 0 ||
        (offered.length === 0 && (await store.run((q) => anyActiveRunnerSteps(q)))))
    )
      throw new RunnerCapacityWait(
        busy,
        resetsAt === null
          ? heldForSession
            ? SESSION_GRACE_MS
            : undefined
          : Math.min(heldForSession ? SESSION_GRACE_MS : Infinity, Math.max(0, resetsAt - now())),
        placementReasons,
        modelWait,
        accountLimits(rejected),
        agent && modelProbeRunners.length ? { agent, runnerIds: modelProbeRunners } : undefined,
      );
    const readyRunners = options.placement
      ? async () => {
          const runId = (await store.run((q) => getWorkItemSteps(q, itemId)))?.currentRunId;
          const candidates = await options.placement!.candidates({
            ...placement,
            reserved: await unassigned(runId ?? undefined),
          });
          if (!runId || (await reserved(runId))) return [];
          const pending = await unassigned(runId);
          const ready: string[] = [];
          for (const runner of candidates) {
            const free = await store.run(function* (q) {
              const held =
                (yield* runnerSlotsHeldBetweenCommandsSteps(q, runner.id, now(), runId)) +
                (yield* pinnedSlotsReservedSteps(q, runner.id, itemId, now()));
              return yield* runnerHasCapacitySteps(
                q,
                runner.id,
                now(),
                runId,
                (pending.get(runner.id) ?? 0) + held,
              );
            });
            if (free) ready.push(runner.id);
          }
          return ready;
        }
      : undefined;
    if (agent && limit && limit.resumeAt > now())
      throw new UsageLimitPause(
        agent,
        limit.resumeAt,
        limit.resetsAt,
        limit.runnerId,
        readyRunners,
      );
    if (placement.checks) throw new RunnerCapacityWait(busy, undefined, placementReasons);
    if (!agent || resetsAt === null)
      throw new RunnerUnavailableError(
        `No available paired runner can access this Linear task repository${agent ? ` with agent ${agent}` : ""} (${details.join("; ")})`,
      );
    throw new UsageLimitPause(
      agent,
      resetsAt + USAGE_LIMIT_RESUME_SLACK_MS,
      resetsAt,
      null,
      readyRunners,
      quotaOnlyRefusal(rejected.map(({ code }) => code)),
    );
  }
  /**
   * Places a handed-over run. With no eligible runner the run waits where it is, keeping its
   * turn, says why once, and is placed as soon as a runner fits or the run stops.
   */
  async function selectAfterHandover(
    itemId: string,
    placement: WorkPlacement,
    limit: UsageLimit | undefined,
    move: HandoverMove,
    onEvent: RunAgentOptions["onEvent"],
    runId: string | null,
  ) {
    for (;;) {
      const rejected: PlacementRefusal[] = [];
      try {
        return await select(itemId, placement, limit, rejected);
      } catch (error) {
        if (error instanceof UsageLimitPause || placement.signal?.aborted) throw error;
        journalCaught(
          error,
          "runner-backend.selectAfterHandover",
          itemId,
          "waiting for an eligible runner",
        );
        if (!move.waiting) {
          move.waiting = true;
          const why = handoverWaitReason(move, rejected, error, placement.profile?.agent);
          // The runner card shows the reason Linear gets on the session's row.
          if (move.from && runId) {
            const note = {
              runId,
              runnerId: move.from,
              status: "waiting" as const,
              reason: why,
              now: now(),
            };
            await store.run(function* (q) {
              if (yield* getRunSteps(q, runId)) yield* noteRunnerSessionMoveSteps(q, note);
            });
          }
          await onEvent?.({ type: "progress", text: await handoverWaitNotice(store, move, why) });
        }
      }
      await delay(interval * 20, undefined, { signal: placement.signal });
    }
  }
  /**
   * A placement that went stale before assignment, usually a runner restarting, is not a run
   * failure. Nothing was assigned, so the item waits for a runner like an offline one and is
   * placed again with the runner-wait backoff, on the same runner once it is back or another.
   */
  async function placementRace(itemId: string, runnerId: string, error: PlacementRaceError) {
    const name = await runnerName(runnerId);
    journal(
      `item ${itemId} placement on runner ${runnerId} raced: ${error.message}; placing again`,
    );
    recordPlacementRace(store, itemId, runnerId, error.message);
    return new RunnerCapacityWait([], undefined, [`${name}: ${error.message}`]);
  }
  async function modelMissing(
    itemId: string,
    runnerId: string,
    model: string,
    placement: Parameters<RunnerPlacement["candidates"]>[0],
  ) {
    const name = await runnerName(runnerId);
    journal(`item ${itemId} runner ${runnerId} no longer offers model ${model}; placing again`);
    const rejected: PlacementRefusal[] = [];
    const offered = options.placement
      ? await options.placement.candidates({
          ...placement,
          onRejected: (refusal) => {
            if (isInRunnerScope(refusal.eligibilityReason)) rejected.push(refusal);
          },
        })
      : [];
    const alternatives = offered.length ? null : missingModelOptions(rejected);
    const agent = placement.profile?.agent;
    if (agent && placement.profile?.model && alternatives)
      return new RunnerModelUnavailable(
        placement.role,
        agent,
        placement.profile.model,
        alternatives,
        [`${name}: ${agent} doesn't offer ${model}`],
      );
    return modelMissWait(
      rejected,
      offered.map((runner) => runner.id),
      `${name}: the agent no longer offers ${model}`,
    );
  }
  /** Whether any runner has already run work, not just preparation, for the item. */
  function startedWork(itemId: string) {
    return store.run((q) => itemStartedRunnerWorkSteps(q, itemId));
  }
  /** Reservations per runner whose run has no runner_work row there yet. */
  function unassigned(excludeRunId = "") {
    return store.run((q) => unassignedSteps(q, excludeRunId));
  }
  function unassignedSteps(q: Q, excludeRunId = "") {
    return unassignedRunnerReservationsSteps(q, now(), null, excludeRunId);
  }
  const toldUnfit = new Map<string, string>();
  const TEST_UNFIT = "test capacity";
  async function testFit(
    itemId: string,
    placement: WorkPlacement,
    held: ReadonlyMap<string, number>,
    version: number,
  ): Promise<{ placement: WorkPlacement; unfit: PlacementRefusal[] } | null> {
    const need = await placement.testNeed!().catch((error: unknown) => {
      journalCaught(error, "runner-backend.place.testNeed", itemId);
      return null;
    });
    if (!need || !options.placement) return null;
    const { pinnedRunnerId: _pinned, ...unpinned } = placement;
    const probe = await options.placement.candidates({
      ...unpinned,
      session: undefined,
      skipAdmission: true,
      reserved: held,
    });
    if (!probe.length) return null;
    const sized = await Promise.all(
      probe.map(async (runner) => ({
        id: runner.id,
        capacity: await store.run((q) => runnerTestCapacitySteps(q, runner.id)),
      })),
    );
    const fits = (capacity: { cpus: number; memoryGb: number }) =>
      need.cpus <= capacity.cpus && need.memoryGb <= capacity.memoryGb;
    const signature = `${need.checks.join(", ")} ${need.cpus}/${need.memoryGb} v${version}`;
    if (!sized.some(({ capacity }) => fits(capacity))) {
      if (toldUnfit.get(itemId) !== signature) {
        toldUnfit.delete(itemId);
        if (toldUnfit.size >= 256) toldUnfit.delete(toldUnfit.keys().next().value!);
        toldUnfit.set(itemId, signature);
        const [largest] = sized
          .map(({ capacity }) => capacity)
          .sort((x, y) => y.cpus - x.cpus || y.memoryGb - x.memoryGb);
        journal(
          `item ${itemId} Closeout check ${need.checks.join(", ")} needs ${need.cpus} CPUs / ${need.memoryGb} GB but the largest runner test capacity is ${largest!.cpus} CPUs / ${largest!.memoryGb} GB; running the checks where they are`,
        );
      }
      return null;
    }
    toldUnfit.delete(itemId);
    const unfit = sized
      .filter(({ capacity }) => !fits(capacity))
      .map(({ id, capacity }) => ({
        runnerId: id,
        code: "other" as const,
        detail: `${TEST_UNFIT} ${capacity.cpus} CPUs / ${capacity.memoryGb} GB is below ${need.cpus} CPUs / ${need.memoryGb} GB`,
      }));
    const pinned = placement.pinnedRunnerId;
    if (pinned ? fits(await store.run((q) => runnerTestCapacitySteps(q, pinned))) : !unfit.length)
      return null;
    return { placement: { ...unpinned, skipAdmission: true }, unfit };
  }
  async function place(
    itemId: string,
    placement: WorkPlacement,
    rejected: PlacementRefusal[],
    offered: string[] = [],
    untils: number[] = [],
  ) {
    const item = await store.run((q) => getWorkItemSteps(q, itemId));
    if (!item?.currentRunId) throw new Error("Remote task has no current run");
    const moved = placement.testNeed
      ? await testFit(itemId, placement, await unassigned(item.currentRunId), item.version)
      : null;
    if (moved) placement = moved.placement;
    let candidates: readonly { id: string; workspaceId: string; account?: PlacementAccount }[] =
      options.placement
        ? await options.placement.candidates({
            ...placement,
            reserved: await unassigned(item.currentRunId),
            onRejected: (refusal) => {
              if (!isInRunnerScope(refusal.eligibilityReason)) return;
              rejected.push(refusal);
              if (refusal.until !== undefined) untils.push(refusal.until);
            },
          })
        : await store.run((q) => onlineMemberRunnersSteps(q, now() - 60_000));
    if (moved) {
      rejected.push(...moved.unfit);
      candidates = candidates.filter(
        (runner) => !moved.unfit.some((unfit) => unfit.runnerId === runner.id),
      );
    }
    const pinnedOnline = Boolean(
      placement.purpose !== "prepare" &&
      placement.pinnedRunnerId &&
      placement.pinnedRunnerId !== placement.handedOverFrom &&
      (await store.run((q) =>
        runnerOnlineSteps(q, placement.pinnedRunnerId!, now() - RUNNER_ONLINE_MS),
      )),
    );
    if (
      pinnedOnline &&
      !(options.placement && placement.role === "reviewer") &&
      (!options.placement || candidates.some((runner) => runner.id === placement.pinnedRunnerId))
    )
      candidates = candidates.filter((runner) => runner.id === placement.pinnedRunnerId);
    else if (placement.preferRunnerId)
      candidates = [
        ...candidates.filter((runner) => runner.id === placement.preferRunnerId),
        ...candidates.filter((runner) => runner.id !== placement.preferRunnerId),
      ];
    placement.signal?.throwIfAborted();
    offered.push(...new Set(candidates.map((runner) => runner.id)));
    for (const runner of candidates) {
      const refuse = (refusal: Omit<PlacementRefusal, "runnerId">) =>
        rejected.push({ runnerId: runner.id, ...refusal });
      if (runner.id === placement.handedOverFrom) {
        refuse({ code: "other", detail: "handed the session over" });
        continue;
      }
      if (
        (placement.excludeRunnerIds?.includes(runner.id) && !pinnedOnline) ||
        (runner.account && placement.excludeRunnerIds?.includes(runner.account.bindingId))
      ) {
        refuse({ code: "other", detail: EXCLUDED_AFTER_FAILURE });
        continue;
      }
      if (await reserved(item.currentRunId)) {
        refuse(ALREADY_PLACING);
        continue;
      }
      function* full(q: Q): Steps<Omit<PlacementRefusal, "runnerId"> | null> {
        const runId = item!.currentRunId!;
        if ((yield* getTaskSteps(q, itemId))?.planScope === "project") {
          const sessions = (yield* runnerPlanningSessionsSteps(q, now(), runId)).get(runner.id);
          return (sessions ?? 0) < PLANNING_PLACES
            ? null
            : { code: "no_free_capacity", detail: `${RUNNER_FULL} (planning ${sessions})` };
        }
        const { capacity, occupied } = yield* runnerOccupancySteps(q, runner.id, now(), runId);
        const pending = (yield* unassignedSteps(q, runId)).get(runner.id) ?? 0;
        const between = yield* runnerSlotsHeldBetweenCommandsSteps(q, runner.id, now(), runId);
        const holders = yield* runnerSlotsHeldBetweenCommandsSteps(q, runner.id, now());
        const pinned = yield* pinnedSlotsReservedSteps(q, runner.id, itemId, now());
        const holdsOwnSlot = holders > between && occupied + pending < capacity;
        return holdsOwnSlot || occupied + pending + between + pinned < capacity
          ? null
          : {
              code: "no_free_capacity",
              detail: `${RUNNER_FULL} (work ${occupied}, unassigned ${pending}, between commands ${between}, pinned ${pinned} of ${capacity})`,
            };
      }
      const filled = await store.run(full);
      if (filled) {
        refuse(filled);
        continue;
      }
      try {
        const taken = await store.transaction(function* (q) {
          yield* work.identitySteps(q, runner.id, true);
          const filledNow = yield* full(q);
          if (filledNow) return filledNow;
          if (
            !(yield* q.transaction((inner) =>
              reserveRunnerSlotSteps(inner, {
                runId: item.currentRunId!,
                runnerId: runner.id,
                instanceId,
                now: now(),
              }),
            ))
          )
            return ALREADY_PLACING;
          const mode = yield* getTaskModeSteps(q, itemId);
          if (isResponseTaskMode(mode))
            yield* work.scopeTaskSteps(
              q,
              item.currentRunId!,
              runner.workspaceId,
              (yield* work.identitySteps(q, runner.id)).userId,
              true,
            );
          else yield* work.scopeSteps(q, item.currentRunId!, runner.workspaceId, true);
          yield* releasePinnedSlotSteps(q, itemId);
          yield* clearCiWaitSteps(q, itemId, mono(), now());
          return null;
        });
        if (taken) {
          refuse(taken);
          continue;
        }
        return { ...runner, runId: item.currentRunId, testMoved: Boolean(moved) };
      } catch (error) {
        journalCaught(error, "runner-backend.place.getTaskMode", itemId);
        refuse({
          code: "other",
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return null;
  }
  /**
   * The open work a runner kept for the item. A Closeout review or check run passes its prompt,
   * which names the heads it covers: it attaches only to the same command, and cancels other open
   * work no attempt here is reading so it can be placed again.
   */
  async function attachedWork(
    itemId: string,
    type: WorkCommand["type"],
    closeoutPrompt?: string,
    readPrompt?: string,
    checksMatch?: (command: Extract<WorkCommand, { type: "checks" }>) => boolean,
  ) {
    const runId = (await store.run((q) => getWorkItemSteps(q, itemId)))?.currentRunId;
    if (!runId) return undefined;
    const row = await store.run((q) => attachableRunnerWorkCommandSteps(q, runId, now()));
    if (!row) return undefined;
    const command = JSON.parse(
      Buffer.from((JSON.parse(row.envelope) as { payload: string }).payload, "base64url").toString(
        "utf8",
      ),
    ) as WorkCommand;
    const sameCloseout =
      command.type === "checks"
        ? checksMatch?.(command) === true
        : command.prompt === closeoutPrompt ||
          (command.type === "run" &&
            command.githubRead === true &&
            readPrompt !== undefined &&
            command.prompt === `${closeoutPrompt}\n\n${readPrompt}`);
    const stale =
      (closeoutPrompt !== undefined || checksMatch !== undefined) &&
      (command.type !== type || !sameCloseout);
    if (!stale && command.type !== type) return undefined;
    const acquired = await store.transaction(function* (q) {
      const issuedAt = now();
      if (
        !(yield* reserveRunnerSlotSteps(q, {
          runId,
          runnerId: row.runnerId,
          instanceId,
          now: issuedAt,
        }))
      )
        throw new RunnerCapacityWait([row.runnerId]);
      const current = yield* attachableRunnerWorkCommandSteps(q, runId, now());
      const same =
        current?.generation === row.generation &&
        Bun.deepEquals(current.ended, row.ended) &&
        (row.ended === null ||
          (!stale && (yield* reopenPublishedRunnerWorkSteps(q, runId, row.generation, row.ended))));
      if (same && !stale) return true;
      if (same && !row.published)
        yield* work.enqueueSteps(q, {
          id: randomUUID(),
          runnerId: row.runnerId,
          workspaceId: row.workspaceId,
          issuedAt,
          expiresAt: issuedAt + 60_000,
          type: "cancel",
          runId,
          generation: row.generation,
        });
      yield* releaseRunnerReservationSteps(q, runId, instanceId);
      return false;
    });
    if (!acquired) return undefined;
    const wait = await store.run((q) => runnerTurnWaitSteps(q, runId));
    return {
      selected: {
        id: row.runnerId,
        workspaceId: row.workspaceId,
        runId,
        ...(command.type !== "checks" && command.account
          ? { account: { ...command.account, named: true } }
          : {}),
      },
      assigned: command,
      // A response task without a repository has no commit.
      baseSha: command.repository?.baseSha,
      mainSha: command.type === "task" ? undefined : command.repository.mainSha,
      deadline:
        wait?.generation === row.generation
          ? wait.deadline
          : command.expiresAt - STOP_CHECKPOINT_WINDOW_MS,
      cursor: row.cursor,
    };
  }
  const checkpointBeforeStop = createRemoteCheckpoint(options);
  const cancelItem = createRemoteCancellation({ ...options, checkpoint: checkpointBeforeStop });
  const handOverItem = createRemoteHandover(options);
  return {
    store,
    cancelItem,
    handOverItem,
    runInProgress: (runId: string) => readers.has(runId),
    forItem(itemId: string, onDispatch?: (q: Q, runId: string, runnerName: string) => Steps<void>) {
      const startPhase = (input: RunAgentOptions, runId: string) =>
        itemPhaseOperation(store, {
          itemId,
          operationId: ulid(),
          source: `start:${input.checksCommand ? "checks" : input.role}:${runId}`,
          code: "placement",
          runId,
          now,
        });
      const attempt = async (
        input: RunAgentOptions,
        excluded: readonly string[],
        limit: UsageLimit | undefined,
        chargePlacement: Parameters<FailoverAttempt>[3],
        move: HandoverMove,
        interruption: { retried: boolean; unidentified: string[] },
        recovery: Parameters<FailoverAttempt>[4],
      ): Promise<RunAgentResult> => {
        const clock = startPhaseClock({ ids: { item: itemId, run: input.runId }, now });
        input.signal?.throwIfAborted();
        const isChecks = input.checksCommand !== undefined;
        if (!input.profile && !isChecks) throw new Error("Remote agent profile is required");
        const runId = (await store.run((q) => getWorkItemSteps(q, itemId)))?.currentRunId;
        const mode = await store.run((q) => getTaskModeSteps(q, itemId));
        const responseTask = isResponseTaskMode(mode);
        // A Closeout review or check run: work that continues no session and runs while verifying.
        const closeoutWork =
          !responseTask && (isChecks || input.role === "reviewer" || input.checkpoint === false);
        // Only a real implementer run tracks a `runner_session_move` row; Closeout checks,
        // reviews, preflight probes, and other synthetic run IDs have no `run` row.
        const sessionMoveRunId =
          !closeoutWork &&
          !input.prepareOnly &&
          input.role === "implementer" &&
          runId !== null &&
          runId !== undefined &&
          input.runId === runId
            ? runId
            : null;
        if (!move.from && sessionMoveRunId) {
          const left = await store.run((q) => handedOverFromSteps(q, itemId, runId));
          if (left) Object.assign(move, left);
        }
        // The control plane keeps no worktree for the item: its head is a ref in the bare mirror.
        const itemCandidate = (repository: { owner: string; repo: string }) => ({
          mirror: mirrorPath(input.pawsRoot, repository.owner, repository.repo),
          ref: candidateRef(input.itemId),
        });
        const storedCandidates = options.storedCandidates;
        const candidateHead = async (repository: { owner: string; repo: string }) => {
          if (storedCandidates) {
            const recorded = await store.run((q) => getItemCandidateSteps(q, itemId));
            if (!recorded) throw new Error(`Item ${itemId} has no recorded candidate commit`);
            return recorded.sha;
          }
          const { mirror, ref } = itemCandidate(repository);
          return (
            await git(["--git-dir", mirror, "rev-parse", "--verify", `${ref}^{commit}`])
          ).trim();
        };
        if (
          responseTask &&
          (input.role !== "implementer" ||
            (!input.prepareOnly && Boolean(input.readOnly) !== isReadOnlyTaskMode(mode)))
        )
          throw new Error("Remote response task role or access changed");
        if (responseTask && !options.transcripts)
          throw new Error("Remote response task transcript is unavailable");
        if (!responseTask && !input.prepareOnly && input.readOnly && input.role !== "reviewer")
          throw new Error("Read-only remote work requires the reviewer role");
        if (isChecks && (responseTask || input.prepareOnly || input.role !== "implementer"))
          throw new Error("A checks command runs only as implementer work");
        if (
          input.reviewCommand &&
          (responseTask || input.prepareOnly || input.role !== "reviewer" || !input.readOnly)
        )
          throw new Error("A review command runs only as read-only reviewer work");
        if (
          input.reviewCommand &&
          (!input.profile ||
            input.profile.agent === "grok" ||
            input.profile.agent === "opencode" ||
            !input.profile.model)
        )
          throw new Error(
            "The reviewer profile needs a Claude or Codex model to run the agent's review command",
          );
        const suppliedInputs = isChecks
          ? []
          : snapshotAgentInputs(input.worktreePath, input.inputFiles);
        const profile = input.profile
          ? { ...input.profile, model: input.profile.model ?? null }
          : undefined;
        const continuesSession =
          !isChecks &&
          !responseTask &&
          !input.prepareOnly &&
          input.role === "implementer" &&
          input.checkpoint !== false;
        const holder = continuesSession
          ? await store.run((q) => sessionHolderSteps(q, itemId))
          : undefined;
        const sessionRunnerId =
          profile && holder?.agent === profile.agent ? holder.runnerId : undefined;
        const session =
          profile && holder?.agent === profile.agent && holder.bindingId !== null
            ? { runnerId: holder.runnerId, bindingId: holder.bindingId }
            : undefined;
        const { pinnedRunnerId, preferRunnerId } =
          !input.prepareOnly && runId
            ? await store.run((q) =>
                runRunnerSteps(q, {
                  itemId,
                  runId,
                  continuesSession,
                  ...(sessionRunnerId ? { sessionRunnerId } : {}),
                  agentChanged:
                    profile !== undefined && holder !== undefined && holder.agent !== profile.agent,
                }),
              )
            : {};
        const placementRequest: WorkPlacement = {
          itemId,
          checks: isChecks,
          ...(isChecks && input.testNeed ? { testNeed: input.testNeed } : {}),
          ...(profile ? { profile } : {}),
          role: input.role,
          purpose: input.prepareOnly ? "prepare" : "work",
          excludeRunnerIds: move.exclude ? [...excluded, ...move.exclude] : excluded,
          ...(pinnedRunnerId ? { pinnedRunnerId } : {}),
          ...(preferRunnerId ? { preferRunnerId } : {}),
          ...(move.from ? { handedOverFrom: move.from } : {}),
          ...(session ? { session } : {}),
          // A moved run prefers a runner that can continue its saved agent session.
          ...(profile &&
          pinnedRunnerId &&
          runId &&
          !isChecks &&
          !responseTask &&
          input.role === "implementer" &&
          input.checkpoint !== false
            ? {
                restore: function* (q: Q, runnerId: string, account?: PlacementAccount) {
                  const plan = yield* planSessionRestoreSteps(q, {
                    runId,
                    agent: profile.agent,
                    targetRunnerId: runnerId,
                    ...(account ? { targetAccount: account } : {}),
                  });
                  return plan.eligible
                    ? { sameVersion: plan.restoreSession.agentVersion === plan.targetVersion }
                    : null;
                },
              }
            : {}),
          signal: input.signal,
        };
        // Work a runner kept through a Paws restart is read from where it stopped. A response
        // task binds its Linear session again below, before any event is read.
        const attached = input.prepareOnly
          ? undefined
          : await attachedWork(
              itemId,
              isChecks
                ? "checks"
                : responseTask
                  ? "task"
                  : input.role === "reviewer"
                    ? "review"
                    : "run",
              closeoutWork && !isChecks ? input.prompt : undefined,
              input.githubRead?.prompt,
              isChecks
                ? (open) =>
                    open.rulecheckMode === input.checksCommand!.rulecheckMode &&
                    Bun.deepEquals(open.testRetries, input.checksCommand!.testRetries) &&
                    Bun.deepEquals(open.fromCi ?? [], input.fromCi ?? []) &&
                    Bun.deepEquals(open.carried ?? [], input.carried ?? []) &&
                    Bun.deepEquals(open.closeoutFocus ?? null, input.closeoutFocus ?? null) &&
                    Bun.deepEquals(open.closeoutRoute ?? null, input.closeoutRoute ?? null) &&
                    Bun.deepEquals(
                      open.pullRequestDraft ?? null,
                      input.pullRequestDraft
                        ? { title: input.pullRequestDraft.title, body: input.pullRequestDraft.body }
                        : null,
                    )
                : undefined,
            );
        const starting =
          attached || input.prepareOnly || !runId ? undefined : startPhase(input, runId);
        let phaseWrites: Promise<void> = Promise.resolve();
        const queuePhase = (write: () => Promise<void>) => {
          phaseWrites = phaseWrites
            .then(write)
            .catch((error: unknown) => journalCaught(error, "runner-backend.startPhase", itemId));
        };
        const phaseStep = (write: () => Promise<void>) => {
          queuePhase(write);
          return phaseWrites;
        };
        if (starting) await phaseStep(() => starting.begin());
        const chosen = await (
          attached
            ? Promise.resolve(undefined)
            : move.from
              ? selectAfterHandover(
                  itemId,
                  placementRequest,
                  limit,
                  move,
                  input.onEvent,
                  sessionMoveRunId,
                )
              : select(itemId, placementRequest, limit).catch((error: unknown) => {
                  if (!input.prepareOnly || !interruption.unidentified.length) throw error;
                  throw new Error(interruption.unidentified.join("; "), { cause: error });
                })
        ).catch(async (error: unknown) => {
          if (starting) await phaseStep(starting.end);
          throw error;
        });
        const selected = attached?.selected ?? chosen!;
        const runPhase = (source: string, code: string) =>
          itemPhaseOperation(store, {
            itemId,
            operationId: ulid(),
            source: `${source}:${selected.runId}`,
            code,
            runId: selected.runId,
            now,
          });
        const restoring = runPhase("restore", "session_new");
        const turning = closeoutWork ? undefined : runPhase("turn", "agent_working");
        if (!attached) {
          queuePhase(restoring.clear);
          if (turning) queuePhase(turning.clear);
        }
        let turnStarted = false;
        const restored = (code: string, reason?: string) =>
          phaseStep(async () =>
            restoring.begin({ runnerName: await runnerName(selected.id), reason }, code),
          );
        const nextStart: Record<string, string> = {
          placement: "start_commit",
          start_commit: "prompt",
          prompt: "issue",
        };
        const phase = (marker: string) => {
          if (attached || input.prepareOnly) return;
          clock(marker);
          if (!starting) return;
          const next = nextStart[marker];
          if (next === "issue")
            queuePhase(async () => {
              const runner = await runnerName(selected.id);
              await starting.advance(next, { runnerName: runner });
            });
          else if (next) queuePhase(() => starting.advance(next));
          else if (marker === "issue") queuePhase(starting.end);
        };
        phase("placement");
        const controller = new AbortController();
        const abort = () => controller.abort(input.signal?.reason);
        input.signal?.addEventListener("abort", abort, { once: true });
        if (input.signal?.aborted) abort();
        const signal = controller.signal;
        let command: WorkCommand | undefined = attached?.assigned;
        let question: Promise<void> | undefined;
        let questionText: string | undefined;
        let questionAnswer: string | undefined;
        let questionError: unknown;
        let questionSession: string | null = null;
        let timedOut = false;
        let publishedEffects = false;
        let asked = false;
        let transcriptBytes = 0;
        let previousTranscript = Buffer.alloc(0);
        const transcript = `${runDir(input.pawsRoot, input.runId)}/acp.jsonl`;
        let readCommand: string | undefined;
        const readFailures = new Set<string>();
        const scrub = <T>(value: T): T =>
          readCommand && options.agentRead
            ? (JSON.parse(redactedJson(value, options.agentRead.tokens(readCommand))) as T)
            : value;
        const reattached = attached?.assigned;
        const ownershipLost = new RunnerCapacityWait([selected.id]);
        let claimLost = false;
        let retrying = false;
        const lose = () => {
          claimLost = true;
          controller.abort(ownershipLost);
          return ownershipLost;
        };
        function* assertOwner(q: Q) {
          if (
            claimLost ||
            !(yield* lockRunnerReservationSteps(q, selected.runId, instanceId, now()))
          )
            throw lose();
        }
        const owned = <T>(body: (q: Q) => Steps<T>) =>
          store.transaction(function* (q) {
            yield* assertOwner(q);
            return yield* body(q);
          });
        const ownedStore = { ...store, run: owned, transaction: owned };
        const check = () => store.transaction(assertOwner);
        const renew = async () => {
          try {
            if (
              !(await store.run((q) =>
                renewRunnerReservationSteps(q, selected.runId, instanceId, now()),
              ))
            )
              lose();
          } catch (error) {
            journalCaught(error, "runner-backend.renew", itemId);
            lose();
          }
        };
        let renewing: Promise<void> | undefined;
        const timer = setInterval(() => {
          if (claimLost) return;
          renewing ??= renew().finally(() => {
            renewing = undefined;
          });
        }, RUNNER_RESERVATION_MS / 4).unref();
        const releaseClaim = async () => {
          try {
            if (readCommand) await options.agentRead?.close(readCommand);
          } finally {
            clearInterval(timer);
            await renewing;
            await releaseRunnerReservation(store, selected.runId, instanceId);
          }
          if (claimLost) throw ownershipLost;
        };
        const recordCandidate = (sha: string, branch: string) =>
          owned((q) => recordItemCandidateSteps(q, { itemId, sha, branch, recordedAt: now() }));
        const answerOwned = (value: Parameters<typeof results.answer>[0]) =>
          results.answer(value, ownedStore);
        const emit = async (raw: AcpEvent, origin?: AcpEventOrigin) => {
          await check();
          const event = scrub(raw);
          const line = `${JSON.stringify({ t: new Date(now()).toISOString(), event })}\n`;
          transcriptBytes += Buffer.byteLength(line);
          if (transcriptBytes > 16_777_216) throw new Error("Remote transcript exceeds limit");
          appendFileSync(transcript, line, { mode: 0o600 });
          if (event.type === "session_update" && event.update.sessionUpdate === "tool_call") {
            phase("first_tool_call");
            if (turning && !turnStarted) {
              turnStarted = true;
              queuePhase(async () => {
                await restoring.end();
                await turning.begin({ runnerName: await runnerName(selected.id) });
              });
            }
          }
          await input.onEvent?.(event, origin);
        };
        try {
          await check();
          if (chosen && move.from && sessionMoveRunId) {
            const from = move.from;
            await owned((q) => clearRunnerSessionMoveSteps(q, sessionMoveRunId, from));
          }
          const sessionBusy =
            session !== undefined &&
            chosen?.offered.includes(session.runnerId) === true &&
            !(await store.run((q) =>
              runnerHasCapacitySteps(q, session.runnerId, now(), selected.runId),
            ));
          if (reattached?.type === "run" && reattached.githubRead && options.agentRead) {
            readCommand = reattached.id;
            await options.agentRead.open({
              commandId: reattached.id,
              itemId,
              runId: reattached.runId,
              repository: `${reattached.repository.owner}/${reattached.repository.repo}`,
            });
          }
          chargePlacement(selected.account?.accountId ?? selected.id);
          const taskScope = responseTask
            ? await work.scopeTask(
                selected.runId,
                selected.workspaceId,
                (await work.identity(selected.id)).userId,
                true,
              )
            : undefined;
          mkdirSync(runDir(input.pawsRoot, input.runId), { recursive: true, mode: 0o700 });
          signal.throwIfAborted();
          if (options.transcripts && existsSync(transcript))
            previousTranscript = readFileSync(transcript);
          if (input.prepareOnly) {
            const probeProfile = profile!;
            const id = Bun.randomUUIDv7();
            const issuedAt = now();
            try {
              await owned(function* (q) {
                yield* work.enqueueSteps(q, {
                  id,
                  runnerId: selected.id,
                  workspaceId: selected.workspaceId,
                  issuedAt,
                  expiresAt: issuedAt + PREPARATION_QUEUE_MS,
                  type: "probe",
                  profile: probeProfile,
                  ...commandAccount(selected.account),
                });
                if (options.placement)
                  yield* options.placement.startedSteps(q, {
                    commandId: id,
                    runnerId: selected.id,
                    itemId,
                    runId: selected.runId,
                    profile: probeProfile,
                    ...(selected.account ? { account: selected.account } : {}),
                    role: input.role,
                    purpose: "prepare",
                    startedAt: issuedAt,
                  });
              });
            } catch (error) {
              if (error instanceof PlacementRaceError)
                throw await placementRace(itemId, selected.id, error);
              throw error;
            }
            let deadline = issuedAt + PREPARATION_TIMEOUT_MS;
            let checked = issuedAt;
            for (;;) {
              const at = now();
              if (
                await store.run(function* (q) {
                  return (
                    !(yield* runnerCommandAcknowledgedBySteps(q, id, at)) &&
                    (yield* runnerLaneHelperWaitingSteps(q, selected.id, at))
                  );
                })
              )
                deadline += at - checked;
              checked = at;
              if (at >= deadline) throw new RemotePreparationTimeout();
              if (at >= issuedAt + PREPARATION_QUEUE_MS)
                throw new RunnerSlotsBusyError(HELPER_LANE_BUSY);
              signal.throwIfAborted();
              if (taskScope)
                await work.scopeTask(
                  selected.runId,
                  selected.workspaceId,
                  (await work.identity(selected.id)).userId,
                  true,
                );
              else await work.scope(selected.runId, selected.workspaceId, true);
              const result = await health.read(selected.id, id);
              if (result) {
                const disposition = await owned(function* (q) {
                  return (
                    options.placement &&
                    (yield* options.placement.finishedSteps(q, {
                      commandId: id,
                      runnerId: selected.id,
                      profile: probeProfile,
                      result,
                      finishedAt: now(),
                    }))
                  );
                });
                if (disposition?.modelMissing)
                  throw await modelMissing(
                    itemId,
                    selected.id,
                    disposition.modelMissing,
                    placementRequest,
                  );
                if (
                  disposition?.retryable &&
                  result.agentExited &&
                  !result.cancelled &&
                  !result.timedOut
                )
                  throw new RetryableRunnerError(
                    selected.id,
                    result.authRequired
                      ? "The runner agent requires sign-in."
                      : "The runner agent exhausted its observed quota.",
                    undefined,
                    false,
                    disposition.usageLimit,
                    false,
                    false,
                    failedBinding(selected.account, result),
                  );
                if (
                  !result.identity &&
                  result.agentExited &&
                  !result.cancelled &&
                  !result.timedOut
                ) {
                  interruption.unidentified.push(
                    `${await runnerName(selected.id)} (${probeProfile.agent}, ${probeProfile.model ?? "default model"}) reported no session model: ${result.errorMessage ?? result.stopReason}`,
                  );
                  const missed = interruption.unidentified.join("; ");
                  if (interruption.unidentified.length > 1) throw new Error(missed);
                  throw new RetryableRunnerError(selected.id, missed);
                }
                const { usage: _usage, ...run } = result;
                return {
                  ...run,
                  role: input.role,
                  transcriptPath: transcript,
                  ...(input.reviewFallback && run.identity
                    ? { identity: { ...run.identity, fallback: true } }
                    : {}),
                };
              }
              await delay(interval, undefined, { signal });
            }
          }
          const importStoredCheckpoint = async (
            github: GitHubCommits,
            branch: string,
            repository: { owner: string; repo: string },
          ): Promise<{ sha: string; branch: string } | undefined> => {
            const recorded = await candidateHead(repository);
            let head = recorded;
            const tip = branch ? await github.ref(`refs/heads/${branch}`, signal) : null;
            if (tip && tip !== head && (await github.contains(tip, head, signal))) {
              await recordCandidate(tip, branch);
              head = tip;
            }
            const saved = (await store.run((q) => getWorkItemSteps(q, itemId)))?.checkpoint;
            const wip = saved?.wipCommit;
            if (!saved || !wip || wip === head || (await github.contains(head, wip, signal)))
              return;
            const hidden = branch
              ? await github.ref(checkpointRef(branch), signal).catch((error: unknown) => {
                  throw new CheckpointLookupFailed(branch, { cause: error });
                })
              : null;
            if (hidden === wip) return { sha: wip, branch };
            const stored = branch
              ? await options.storedCheckpoint?.(itemId, selected.workspaceId, wip)
              : null;
            if (
              stored &&
              stored.candidateSha === wip &&
              stored.baseSha === head &&
              stored.repository === `${repository.owner}/${repository.repo}`
            ) {
              await check();
              const stillOwned = async () => {
                signal.throwIfAborted();
                await check();
              };
              if (await stored.publish(checkpointRef(branch), hidden, stillOwned)) {
                journal(
                  `item ${itemId}: restored checkpoint ${wip.slice(0, 7)} from its stored bundle over ${hidden ? `unrecorded ${hidden.slice(0, 7)}` : "a missing ref"}; later changes may be lost`,
                );
                return { sha: wip, branch };
              }
              journal(
                `item ${itemId}: the stored bundle of checkpoint ${wip.slice(0, 7)} failed verification; it is not restored`,
              );
            }
            if (!tip)
              throw new Error(
                `Paws could not restore the saved work at ${wip.slice(0, 7)} from ${branch}: GitHub does not hold it`,
              );
            if (await github.contains(tip, wip, signal)) {
              await recordCandidate(wip, branch);
              return undefined;
            }
            const published = await store.run((q) => getPublishedHeadSteps(q, itemId));
            const answered = typeof saved.restartFrom === "object" && saved.restartFrom.tip === tip;
            if (tip !== recorded && tip !== published && !answered)
              throw new SavedWorkNotOnBranch(branch, wip, tip);
            const { wipCommit: _, restartFrom: __, ...rest } = saved;
            await saveCheckpoint(ownedStore, itemId, rest);
            await recordCandidate(tip, branch);
            journal(
              `item ${itemId}: saved work ${wip.slice(0, 7)} was replaced by ${answered ? "the branch tip" : "Paws's push of"} ${tip.slice(0, 7)}; continuing from ${tip.slice(0, 7)}`,
            );
            return undefined;
          };
          /**
           * Brings a WIP commit a runner published after the item's candidate into it, so a
           * restarted turn starts from the work a stopped or lost one saved.
           */
          const importCheckpoint = async (
            networkGit: (args: string[]) => Promise<string>,
          ): Promise<{ sha: string; branch: string } | undefined> => {
            const scoped = await work.scope(selected.runId, selected.workspaceId, true);
            if (!scoped.repository) return;
            if (storedCandidates)
              return importStoredCheckpoint(
                storedCandidates(scoped.repository),
                scoped.item.branchName,
                scoped.repository,
              );
            const { mirror, ref } = itemCandidate(scoped.repository);
            const saved = (await store.run((q) => getWorkItemSteps(q, itemId)))?.checkpoint;
            const branch = scoped.item.branchName;
            if (saved?.restartFrom && branch) {
              const { restartFrom: from, checkpointMain: _, lostCommits: __, ...rest } = saved;
              const { start, base } = await restartCandidateFrom({
                mirror,
                ref,
                branch,
                remoteUrl: scoped.repository.remoteUrl,
                from,
                ...(saved.baseSha ? { base: saved.baseSha } : {}),
                networkGit,
                signal,
              }).catch(async (error: unknown) => {
                if (!(error instanceof CandidateMismatch)) throw error;
                await saveCheckpoint(ownedStore, itemId, rest);
                throw new SavedWorkRewritten(branch, saved.wipCommit ?? error.tip, error.tip);
              });
              await saveCheckpoint(ownedStore, itemId, {
                ...rest,
                phase: "running",
                baseSha: base,
                wipCommit: start,
              });
              return;
            }
            if (scoped.item.branchName)
              await fastForwardToBranchTip({
                mirror,
                ref,
                branch: scoped.item.branchName,
                remoteUrl: scoped.repository.remoteUrl,
                networkGit,
                signal,
              });
            const wip = (await store.run((q) => getWorkItemSteps(q, itemId)))?.checkpoint
              ?.wipCommit;
            const head = await candidateHead(scoped.repository);
            if (!wip || wip === head) return;
            const known = await git([
              "--git-dir",
              mirror,
              "merge-base",
              "--is-ancestor",
              wip,
              head,
            ]).then(
              () => true,
              () => false,
            );
            if (known) return;
            // A commit Paws already holds is its own history; only a runner's checkpoint is new.
            const local = await git([
              "--git-dir",
              mirror,
              "cat-file",
              "-e",
              `${wip}^{commit}`,
            ]).then(
              () => true,
              () => false,
            );
            const hidden =
              scoped.item.branchName &&
              (await hiddenCheckpoint(
                mirror,
                scoped.item.branchName,
                scoped.repository.remoteUrl,
                networkGit,
              )) === wip;
            if (hidden) return { sha: wip, branch: scoped.item.branchName };
            if (local) return;
            // The turn must start from the saved work; a checkout without it would lose it.
            try {
              await check();
              await options.fetchCandidate({
                itemId,
                mirror,
                ref,
                baseSha: head,
                candidateSha: wip,
                branch: scoped.item.branchName,
                remoteUrl: scoped.repository.remoteUrl,
                networkGit,
                signal,
              });
            } catch (error) {
              if (error instanceof CandidateMismatch && scoped.item.branchName)
                throw new SavedWorkRewritten(scoped.item.branchName, wip, error.tip);
              throw new Error(
                `Paws could not restore the saved work at ${wip.slice(0, 7)} from ${scoped.item.branchName}: ${error instanceof Error ? error.message : String(error)}`,
                { cause: error },
              );
            }
          };
          /** Pushes a head GitHub lacks, else falls back; returns the handoff for lost commits. */
          const remoteStart = async (
            scoped: {
              item: { branchName: string };
              repository?: { owner: string; repo: string; remoteUrl: string };
            },
            networkGit: (args: string[]) => Promise<string>,
          ) => {
            const checkpoint = (await store.run((q) => getWorkItemSteps(q, itemId)))?.checkpoint;
            // A handoff saved by an earlier fallback still goes out until a runner receives it.
            const pending = checkpoint?.lostCommits;
            if (!scoped.repository || !scoped.item.branchName) return pending;
            // A first run starts from the mirror's commit, which came from GitHub.
            if (
              !checkpoint?.baseSha ||
              (await candidateHead(scoped.repository)) === checkpoint.baseSha
            )
              return pending;
            let lostCommits: string | undefined;
            let repeated = false;
            const persistFallback = async (fallback: {
              head: string;
              start: string;
              lost: string[];
            }) => {
              const note = lostCommitsNote(fallback.start, fallback.lost);
              // A stop after this save but before the reset repeats the same fallback.
              repeated = pending?.includes(note) === true;
              lostCommits = repeated ? pending : pending ? `${pending}\n${note}` : note;
              await saveCheckpoint(ownedStore, itemId, {
                ...checkpoint,
                wipCommit: fallback.start,
                lostCommits,
              });
            };
            const branch = scoped.item.branchName;
            const startInput = {
              branch,
              ...(checkpoint?.wipCommit ? { wipCommit: checkpoint.wipCommit } : {}),
              ...(checkpoint?.baseSha ? { baseSha: checkpoint.baseSha } : {}),
              persistFallback,
              signal,
            };
            const start = await (
              storedCandidates
                ? ensureStoredStartOnGitHub({
                    ...startInput,
                    head: await candidateHead(scoped.repository),
                    github: storedCandidates(scoped.repository),
                    moveCandidate: (sha) => recordCandidate(sha, branch),
                  })
                : ensureStartOnRemote({
                    ...startInput,
                    ...itemCandidate(scoped.repository),
                    remoteUrl: scoped.repository.remoteUrl,
                    networkGit,
                  })
            ).catch((error: unknown) => {
              // No runner gets a commit GitHub may lack; the item retries later.
              if (error instanceof RemoteStartUnverified)
                journal(`item ${itemId}: ${error.message}`);
              throw error;
            });
            if (start.status === "remote") return pending;
            if (start.status === "pushed") {
              journal(`item ${itemId} pushed ${start.head} to GitHub before the run`);
              return pending;
            }
            journal(
              `item ${itemId} starts from ${start.start} because ${start.head} is not on GitHub and its push failed: ${start.error}`,
            );
            if (!repeated)
              await emit({
                type: "progress",
                text: `Commit ${start.head.slice(0, 8)} never reached GitHub, so this run continues from ${start.start.slice(0, 8)} and the agent redoes the rest.\n`,
              });
            return lostCommits;
          };
          const lane = async (rejoined: boolean) =>
            input.testLane?.({
              runId: selected.runId,
              runnerId: selected.id,
              runner: await runnerName(selected.id),
              ...(rejoined ? { attached: true } : {}),
              hold: check,
            });
          if (attached) await lane(true);
          const placed =
            attached ??
            (await (async () => {
              await lane(false);
              const scoped =
                taskScope ?? (await work.scope(selected.runId, selected.workspaceId, true));
              // A runner's saved WIP comes first; then the head it gives must be on GitHub.
              let restoreCheckpoint =
                !taskScope && input.role === "implementer" && input.networkGit
                  ? await importCheckpoint(input.networkGit)
                  : undefined;
              const lostNote =
                !taskScope && input.role === "implementer" && input.networkGit
                  ? await remoteStart(scoped, input.networkGit)
                  : undefined;
              if (!taskScope && scoped.repository && scoped.item.branchName) {
                const candidate = {
                  itemId,
                  sha: await candidateHead(scoped.repository),
                  branch: scoped.item.branchName,
                  recordedAt: now(),
                };
                await owned((q) => recordItemCandidateSteps(q, candidate));
              }
              phase("start_commit");
              // A run that leaves its pinned runner may continue its saved agent session there.
              let restorePlan: SessionRestorePlan | undefined =
                !isChecks &&
                !taskScope &&
                profile &&
                input.role === "implementer" &&
                input.checkpoint !== false &&
                pinnedRunnerId &&
                pinnedRunnerId !== selected.id
                  ? await store.run((q) =>
                      planSessionRestoreSteps(q, {
                        runId: selected.runId,
                        agent: profile.agent,
                        targetRunnerId: selected.id,
                        ...(selected.account ? { targetAccount: selected.account } : {}),
                      }),
                    )
                  : undefined;
              const mirror = taskScope ? undefined : itemCandidate(scoped.repository!).mirror;
              const head = taskScope ? undefined : await candidateHead(scoped.repository!);
              const github =
                !taskScope && storedCandidates ? storedCandidates(scoped.repository!) : undefined;
              const descends = (ancestor: string, tip: string) =>
                github
                  ? github.contains(tip, ancestor, signal).catch((caughtError) => {
                      journalCaught(caughtError, "runner-backend.forItem.contains", itemId);
                      return false;
                    })
                  : git(["--git-dir", mirror!, "merge-base", "--is-ancestor", ancestor, tip]).then(
                      () => true,
                      () => false,
                    );
              // A session snapshot is conversation state, never authority for an unverified start.
              if (restorePlan?.eligible && head && !(await descends(restorePlan.commitSha, head)))
                restorePlan = { eligible: false, failure: "no_snapshot" };
              const baseSha = taskScope
                ? taskScope.repository
                  ? snapshotCommit(input.worktreePath, taskScope.repository)
                  : undefined
                : head;
              if (!taskScope && !scoped.item.checkpoint && input.role === "implementer")
                await owned((q) =>
                  saveCheckpointSteps(q, itemId, { phase: "running", baseSha, wipCommit: baseSha }),
                );
              const checkpointBase = (await store.run((q) => getWorkItemSteps(q, itemId)))
                ?.checkpoint?.baseSha;
              const upstreamMain = taskScope
                ? undefined
                : github
                  ? ((await github.ref("refs/heads/main", signal).catch((caughtError1) => {
                      journalCaught(caughtError1, "runner-backend.forItem.mainRef", itemId);
                      return null;
                    })) ?? undefined)
                  : await git([
                      "--git-dir",
                      mirror!,
                      "rev-parse",
                      "--verify",
                      "--quiet",
                      "refs/paws/upstream-main^{commit}",
                    ]).then(
                      (sha) => sha.trim() || undefined,
                      (caughtError1) => {
                        journalCaught(caughtError1, "runner-backend.forItem.git", itemId);
                        return undefined;
                      },
                    );
              const fetchedMain =
                upstreamMain && checkpointBase && (await descends(upstreamMain, checkpointBase))
                  ? undefined
                  : upstreamMain;
              const mainCandidate = input.mainSha ?? fetchedMain ?? checkpointBase;
              let mainSha =
                !taskScope && baseSha && mainCandidate && mainCandidate !== baseSha
                  ? mainCandidate
                  : undefined;
              if (
                restoreCheckpoint &&
                (await store.run((q) => getWorkItemSteps(q, itemId)))?.checkpoint?.wipCommit !==
                  restoreCheckpoint.sha
              ) {
                journal(
                  `item ${itemId} starts from ${head ?? "no head"} instead of its checkpoint ${restoreCheckpoint.sha}`,
                );
                restoreCheckpoint = undefined;
              }
              if (restoreCheckpoint && head) {
                const saved = restoreCheckpoint.sha;
                const savedOn = (await store.run((q) => getWorkItemSteps(q, itemId)))?.checkpoint
                  ?.checkpointMain;
                const savedMain = savedOn?.sha === saved ? savedOn.main : undefined;
                const savedBranch = restoreCheckpoint.branch;
                const startsOn = async (bases: string[]) => {
                  if (github) {
                    const start = await storedCheckpointStart(github, saved, bases, signal).catch(
                      (error: unknown) => {
                        signal.throwIfAborted();
                        throw new CheckpointLookupFailed(savedBranch, { cause: error });
                      },
                    );
                    return start !== null;
                  }
                  return checkpointStart(
                    (args) => git(["--git-dir", mirror!, ...args]),
                    saved,
                    bases,
                  ).then(
                    () => true,
                    (error: unknown) => {
                      journalCaught(error, "runner-backend.forItem.checkpointStart", itemId);
                      return false;
                    },
                  );
                };
                if (!(await startsOn(mainSha ? [head, mainSha] : [head]))) {
                  if (savedMain && savedMain !== mainSha && (await startsOn([savedMain])))
                    mainSha = savedMain;
                  else {
                    journal(
                      `item ${itemId} starts from ${head} instead of its checkpoint ${saved}: it is on neither ${restoreCheckpoint.branch} at ${head.slice(0, 7)} nor main`,
                    );
                    await emit({
                      type: "progress",
                      text: `The saved work at ${saved.slice(0, 8)} is on neither ${restoreCheckpoint.branch} at ${head.slice(0, 8)} nor main, so this run continues from ${head.slice(0, 8)} and the agent redoes the rest.\n`,
                    });
                    restoreCheckpoint = undefined;
                  }
                }
              }
              // A runner command does not carry the caller's session, so a resume replays.
              const localSessionId =
                !isChecks &&
                profile &&
                !excluded.includes(selected.id) &&
                (!pinnedRunnerId || pinnedRunnerId === selected.id) &&
                !taskScope &&
                input.role === "implementer" &&
                input.checkpoint !== false
                  ? await earlierSession(
                      store,
                      itemId,
                      selected.id,
                      profile.agent,
                      selected.account?.bindingId,
                    )
                  : undefined;
              const resumeSessionId =
                localSessionId ??
                (restorePlan?.eligible ? restorePlan.restoreSession.sessionId : undefined);
              const commandId = Bun.randomUUIDv7();
              const githubRead =
                !isChecks &&
                !taskScope &&
                input.role === "implementer" &&
                input.readOnly !== true &&
                input.githubRead !== undefined &&
                options.agentRead !== undefined &&
                (await options.agentRead.open({
                  commandId,
                  itemId,
                  runId: selected.runId,
                  repository: scoped.repository
                    ? `${scoped.repository.owner}/${scoped.repository.repo}`
                    : null,
                }));
              if (githubRead) readCommand = commandId;
              const promptInputs = isChecks
                ? undefined
                : await (async () => {
                    const originalPrompt = input.resume?.replayPrompt ?? input.prompt;
                    const replayed = recovery
                      ? await recoveryPrompt({
                          store,
                          itemId,
                          runId: selected.runId,
                          base: checkpointBase ?? baseSha,
                          wip: restoreCheckpoint?.sha ?? baseSha,
                          continued: !!localSessionId,
                          context: options.failoverContext?.() ?? "note",
                          prompt: originalPrompt,
                          recovery,
                        })
                      : originalPrompt;
                    const prompt = [
                      lostNote,
                      restoreCheckpoint ? restoredCheckpointNote(restoreCheckpoint.sha) : undefined,
                      replayed,
                      githubRead ? input.githubRead!.prompt : undefined,
                    ]
                      .filter(Boolean)
                      .join("\n\n");
                    const prepared = input.prepareInputFiles
                      ? await input.prepareInputFiles({
                          workspace: input.worktreePath,
                          prompt,
                          signal,
                        })
                      : { prompt, inputFiles: [] };
                    const files = snapshotAgentInputs(input.worktreePath, [
                      ...suppliedInputs,
                      ...prepared.inputFiles,
                    ]);
                    const skillBundle =
                      !taskScope && input.role === "implementer"
                        ? await snapshotImplementationSkills({
                            pawsRoot: input.pawsRoot,
                            worktree: storedCandidates
                              ? input.worktreePath
                              : itemCandidate(scoped.repository!).mirror,
                            repository: `${scoped.repository!.owner}/${scoped.repository!.repo}`,
                            signal,
                          })
                        : undefined;
                    const skillsInputId = skillBundle ? files.length : undefined;
                    if (skillBundle)
                      files.push({
                        path: `${input.worktreePath}/.paws-skills-${randomUUID()}.json`,
                        mimeType: "application/vnd.paws.skills+json",
                        bytes: skillBundle,
                      });
                    if (files.length && !options.inputs)
                      throw new Error("Remote agent input transfer is unavailable");
                    if (prepared.prompt.length > 65_536 && !options.inputs)
                      throw new Error("Remote conversation context transfer is unavailable");
                    const inputFiles = files.length
                      ? await options.inputs!.stage(
                          commandId,
                          files.map((file) => ({
                            ...file,
                            path: relative(input.worktreePath, file.path).split(sep).join("/"),
                          })),
                          selected.runId,
                        )
                      : undefined;
                    const promptContext =
                      prepared.prompt.length > 65_536
                        ? await options.inputs!.stagePrompt(
                            commandId,
                            prepared.prompt,
                            selected.runId,
                          )
                        : undefined;
                    return { prepared, skillsInputId, inputFiles, promptContext };
                  })();
              const prepared = promptInputs?.prepared ?? { prompt: "", inputFiles: [] };
              const skillsInputId = promptInputs?.skillsInputId;
              const inputFiles = promptInputs?.inputFiles;
              const promptContext = promptInputs?.promptContext;
              phase("prompt");
              const generation =
                ((await store.run((q) => runnerWorkGenerationSteps(q, selected.runId))) ?? 0) + 1;
              const issuedAt = now();
              const deadline = issuedAt + (input.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS);
              const checkpointBot =
                !isChecks && !taskScope && input.role === "implementer"
                  ? await options.checkpointBot?.(
                      `${scoped.repository!.owner}/${scoped.repository!.repo}`,
                    )
                  : undefined;
              if (
                input.commitPolicy &&
                checkpointBot &&
                (input.commitPolicy.bot.appId !== checkpointBot.appId ||
                  input.commitPolicy.bot.id !== checkpointBot.id ||
                  input.commitPolicy.bot.login !== checkpointBot.login)
              )
                throw new Error("Run attribution App bot authority changed");
              const boundRepository = taskScope?.repository ?? scoped.repository;
              // The command schema refuses a trailing slash, so a folder entry goes as its path.
              const checkoutExclusions = input.checkoutExclusions?.map((entry) =>
                entry.replace(/\/$/, ""),
              );
              const runtimeList =
                input.runtimes && (!taskScope || taskScope.repository)
                  ? await input.runtimes().catch((error: unknown) => {
                      journalCaught(error, "runner-backend.forItem.runtimes", itemId);
                      return {
                        runtimes: [],
                        notices: [
                          `Paws could not read the repository's runtime list: ${error instanceof Error ? error.message : String(error)}.`,
                        ],
                      };
                    })
                  : undefined;
              const hooks =
                isChecks || taskScope || input.role === "reviewer" || !profile
                  ? undefined
                  : await runHooks(profile.agent);
              signal.throwIfAborted();
              const runtimes = runtimeList?.runtimes.length ? runtimeList.runtimes : undefined;
              const runtimeNotices = runtimeList?.notices ?? [];
              if (options.placement) {
                const admitted = (
                  await options.placement.candidates({
                    ...placementRequest,
                    ...("testMoved" in selected && selected.testMoved
                      ? { pinnedRunnerId: undefined, skipAdmission: true }
                      : {}),
                    // Session grace chooses the initial runner. Recheck the selected runner's
                    // authority without starting a new grace wait during preparation.
                    session: undefined,
                    reserved: await unassigned(selected.runId),
                  })
                ).some(
                  (runner) =>
                    runner.id === selected.id &&
                    runner.workspaceId === selected.workspaceId &&
                    runner.account?.bindingId === selected.account?.bindingId,
                );
                if (!admitted)
                  throw await placementRace(
                    itemId,
                    selected.id,
                    new PlacementRaceError(
                      "Selected runner is no longer available after preparation",
                    ),
                  );
              }
              signal.throwIfAborted();
              let assigned: WorkCommand;
              if (isChecks)
                assigned = {
                  id: commandId,
                  runnerId: selected.id,
                  workspaceId: selected.workspaceId,
                  issuedAt,
                  expiresAt: deadline + STOP_CHECKPOINT_WINDOW_MS,
                  type: "checks",
                  runId: selected.runId,
                  itemId,
                  generation,
                  repository: {
                    ...scoped.repository!,
                    baseSha: baseSha!,
                    checkoutExclusions,
                    ...(mainSha ? { mainSha } : {}),
                  },
                  ...(runtimes ? { runtimes } : {}),
                  closeoutRulesFirst: true,
                  ...input.checksCommand!,
                  ...(input.fromCi?.length ? { fromCi: [...input.fromCi] } : {}),
                  ...(input.carried?.length ? { carried: [...input.carried] } : {}),
                  ...(input.closeoutFocus
                    ? {
                        closeoutFocus: {
                          scope: input.closeoutFocus.scope,
                          head: input.closeoutFocus.head,
                          policyDigest: input.closeoutFocus.policyDigest,
                          passed: [...input.closeoutFocus.passed],
                          ...(input.closeoutFocus.since
                            ? { since: [...input.closeoutFocus.since] }
                            : {}),
                        },
                      }
                    : {}),
                  ...(input.closeoutRoute
                    ? { closeoutRoute: routeFields(input.closeoutRoute) }
                    : {}),
                  ...(input.pullRequestDraft
                    ? {
                        pullRequestDraft: {
                          title: input.pullRequestDraft.title,
                          body: input.pullRequestDraft.body,
                        },
                      }
                    : {}),
                };
              else {
                const agentCommand: Extract<WorkCommand, { type: "run" | "review" | "task" }> = {
                  id: commandId,
                  runnerId: selected.id,
                  workspaceId: selected.workspaceId,
                  issuedAt,
                  expiresAt: deadline + STOP_CHECKPOINT_WINDOW_MS,
                  runId: selected.runId,
                  itemId,
                  generation,
                  profile: profile!,
                  ...commandAccount(selected.account),
                  prompt: promptContext
                    ? "Use the complete supplied conversation context."
                    : prepared.prompt,
                  inputFiles,
                  promptContext,
                  ...(runtimes ? { runtimes } : {}),
                  ...(taskScope
                    ? {
                        type: "task" as const,
                        sessionId: taskScope.sessionId,
                        sessionGeneration: taskScope.sessionGeneration,
                        taskModeGeneration: taskScope.taskModeGeneration,
                        purpose: taskScope.purpose,
                        ...(taskScope.purpose === "plan" && taskScope.publishArtifacts
                          ? { publishArtifacts: true as const }
                          : {}),
                        ...(taskScope.offerTools && input.hostTools?.definitions.length
                          ? { tools: [...input.hostTools.definitions] as HostToolDefinitions }
                          : {}),
                        ...(taskScope.repository
                          ? {
                              repository: {
                                ...taskScope.repository,
                                baseSha: baseSha!,
                                checkoutExclusions,
                              },
                            }
                          : {}),
                      }
                    : {
                        type: input.role === "reviewer" ? ("review" as const) : ("run" as const),
                        ...(input.role === "reviewer" && input.reviewFallback
                          ? { fallback: true as const }
                          : {}),
                        ...(input.role === "reviewer" && input.reviewCommand
                          ? {
                              reviewCommand: reviewContext(input.reviewCommand),
                            }
                          : {}),
                        ...(skillsInputId !== undefined ? { skillsInputId } : {}),
                        ...(hooks ?? {}),
                        repository: {
                          ...scoped.repository!,
                          baseSha: baseSha!,
                          checkoutExclusions,
                          ...(mainSha ? { mainSha } : {}),
                        },
                        ...(input.role !== "reviewer" && input.checkpoint === false
                          ? { checkpoint: false as const }
                          : {}),
                        ...(input.role !== "reviewer" && input.fromCi?.length
                          ? { fromCi: [...input.fromCi] }
                          : {}),
                        ...(input.role !== "reviewer" && input.carried?.length
                          ? { carried: [...input.carried] }
                          : {}),
                        ...(input.role !== "reviewer" && input.closeoutRulesFirst
                          ? { closeoutRulesFirst: true as const }
                          : {}),
                        ...(input.role !== "reviewer" && input.closeoutStopLimits
                          ? { closeoutStopLimits: input.closeoutStopLimits }
                          : {}),
                        ...(input.role === "implementer" &&
                        !input.readOnly &&
                        input.closeoutCheckResults === "notify"
                          ? { closeoutCheckResults: "notify" as const }
                          : {}),
                        ...(input.role !== "reviewer" && input.closeoutFocus
                          ? {
                              closeoutFocus: {
                                scope: input.closeoutFocus.scope,
                                head: input.closeoutFocus.head,
                                policyDigest: input.closeoutFocus.policyDigest,
                                passed: [...input.closeoutFocus.passed],
                                ...(input.closeoutFocus.since
                                  ? { since: [...input.closeoutFocus.since] }
                                  : {}),
                              },
                            }
                          : {}),
                        ...(input.role !== "reviewer" && input.closeoutRoute
                          ? { closeoutRoute: routeFields(input.closeoutRoute) }
                          : {}),
                        ...(input.role !== "reviewer" && input.pullRequestDraft
                          ? {
                              pullRequestDraft: {
                                title: input.pullRequestDraft.title,
                                body: input.pullRequestDraft.body,
                              },
                            }
                          : {}),
                        ...(input.role !== "reviewer" && input.suggestedFindings?.length
                          ? { suggestedFindings: input.suggestedFindings.slice(0, 50) }
                          : {}),
                        ...(input.role !== "reviewer" && input.reviewFindings?.length
                          ? {
                              reviewFindings: input.reviewFindings.slice(0, 20).map((group) => ({
                                reviewId: group.reviewId,
                                lines: group.lines.slice(0, 21).map((line) => line.slice(0, 4000)),
                              })),
                            }
                          : {}),
                        ...(githubRead ? { githubRead: true as const } : {}),
                        ...(input.role !== "reviewer" && input.ciRerun && input.readOnly !== true
                          ? { ciRerun: true as const }
                          : {}),
                        ...(input.role !== "reviewer" && input.remember && input.readOnly !== true
                          ? { remember: true as const }
                          : {}),
                        ...(input.role !== "reviewer" && input.recall && input.readOnly !== true
                          ? { recall: true as const }
                          : {}),
                        ...(input.role !== "reviewer" && input.hostTools?.definitions.length
                          ? {
                              tools: [...input.hostTools.definitions] as HostToolDefinitions,
                            }
                          : {}),
                        ...(input.role !== "reviewer" &&
                        input.addRepositories &&
                        input.readOnly !== true
                          ? { addRepositories: true }
                          : {}),
                        ...(input.role !== "reviewer" && input.askTeam && input.readOnly !== true
                          ? { questionEndsTurn: true as const }
                          : {}),
                        ...(resumeSessionId ? { resumeSessionId } : {}),
                        ...(restoreCheckpoint ? { restoreCheckpoint } : {}),
                        ...(restorePlan?.eligible
                          ? { restoreSession: restorePlan.restoreSession }
                          : {}),
                        ...(checkpointBot ? { checkpointBot } : {}),
                        ...(input.commitPolicy
                          ? {
                              commitPolicy: input.commitPolicy,
                              checkpointBot: input.commitPolicy.bot,
                            }
                          : {}),
                      }),
                };
                assigned = agentCommand;
              }
              try {
                await store.transaction(function* (q) {
                  yield* work.identitySteps(q, selected.id, true);
                  yield* assertOwner(q);
                  signal.throwIfAborted();
                  const { id, runId: selectedRunId } = selected;
                  const at = now();
                  if (!isChecks && (yield* getTaskSteps(q, itemId))?.planScope === "project") {
                    const sessions =
                      (yield* runnerPlanningSessionsSteps(q, at, selectedRunId)).get(id) ?? 0;
                    if (sessions >= PLANNING_PLACES)
                      throw new RetryableRunnerError(
                        id,
                        "Runner reached its planning session limit before assignment",
                        undefined,
                        false,
                        undefined,
                        true,
                      );
                  } else {
                    const others = (yield* unassignedSteps(q, selectedRunId)).get(id) ?? 0;
                    const held = isChecks
                      ? yield* runnerSlotsHeldBetweenCommandsSteps(q, id, at, selectedRunId)
                      : 0;
                    if (!(yield* runnerHasCapacitySteps(q, id, at, selectedRunId, others + held))) {
                      if (isChecks) throw new RunnerCapacityWait([id]);
                      throw new RetryableRunnerError(
                        id,
                        "Runner became busy before assignment",
                        undefined,
                        false,
                        undefined,
                        true,
                      );
                    }
                  }
                  yield* work.assignSteps(
                    q,
                    assigned,
                    input.role === "implementer",
                    function* (tx) {
                      if (options.placement)
                        yield* options.placement.startedSteps(tx, {
                          commandId: assigned.id,
                          runnerId: selected.id,
                          itemId,
                          runId: selected.runId,
                          ...(profile ? { profile } : {}),
                          ...(selected.account ? { account: selected.account } : {}),
                          role: input.role,
                          purpose: "work",
                          startedAt: issuedAt,
                        });
                    },
                    deadline,
                  );
                  if (onDispatch && input.role === "implementer" && !isChecks)
                    yield* onDispatch(
                      q,
                      selected.runId,
                      (yield* runnerNameSteps(q, selected.id)) ?? selected.id,
                    );
                });
              } catch (error) {
                if (error instanceof PlacementRaceError)
                  throw await placementRace(itemId, selected.id, error);
                if (error instanceof RunnerTeardownPending)
                  throw new RunnerCapacityWait(error.runnerIds);
                if (error instanceof ZodError) throw commandRejected(assigned.type, error);
                throw error;
              }
              command = assigned;
              clearPlacementRace(store, itemId);
              phase("issue");
              for (const notice of runtimeNotices)
                await emit({ type: "progress", text: `${notice}\n` });
              // One start line names the runner, the repository and the runtimes it installs.
              const where = `${await runnerName(selected.id)}${
                boundRepository ? ` in ${boundRepository.owner}/${boundRepository.repo}` : ""
              }${runtimes ? `, ${runtimes.map((runtime) => `${runtime.tool} ${runtime.version}`).join(", ")}` : ""}`;
              // One notice per move. A restore waits for the runner to say whether it loaded.
              const restoreNotice =
                restorePlan && pinnedRunnerId && profile
                  ? {
                      from: pinnedRunnerId,
                      to: selected.id,
                      ...(pinnedRunnerId === move.from
                        ? {}
                        : {
                            gone: await runnerGoneReason(
                              store,
                              pinnedRunnerId,
                              now() - RUNNER_ONLINE_MS,
                            ),
                          }),
                      agent: profile.agent,
                    }
                  : undefined;
              if (restoreNotice) {
                // An eligible restore waits for the runner's session_restore event.
                if (restorePlan && !restorePlan.eligible) {
                  journal(
                    `session-restore item=${itemId} from=${restoreNotice.from} to=${restoreNotice.to} outcome=${restorePlan.failure}`,
                  );
                  await restored("session_new", restorePlan.failure);
                  await emit({
                    type: "progress",
                    text: await sessionMoveNotice({
                      store,
                      ...restoreNotice,
                      outcome: { restored: false, failure: restorePlan.failure },
                    }),
                  });
                }
              } else if (pinnedRunnerId && pinnedRunnerId !== selected.id)
                await emit({
                  type: "progress",
                  text: `Starting a new session on ${where}; ${await runnerName(pinnedRunnerId)} is unavailable.\n`,
                });
              else if (
                session &&
                profile &&
                (!pinnedRunnerId || session.runnerId === pinnedRunnerId)
              )
                await emit({
                  type: "progress",
                  text: resumeSessionId
                    ? `Continuing the agent's session on ${where}.\n`
                    : selected.id === session.runnerId &&
                        selected.account &&
                        selected.account.bindingId !== session.bindingId
                      ? `Starting a new session on ${where} with another ${agentName(profile.agent)} account; the earlier session stays with its own account.\n`
                      : selected.id === session.runnerId
                        ? `Starting a new session on ${where}; this runner version can't resume the earlier session.\n`
                        : `Starting a new session on ${where}; ${await runnerName(session.runnerId)} is ${sessionBusy ? "busy" : "unavailable"}.\n`,
                });
              else if (input.role === "implementer")
                await emit({ type: "progress", text: `Starting on ${where}.\n` });
              return {
                assigned,
                baseSha,
                mainSha,
                deadline,
                restore:
                  restoreNotice && restorePlan?.eligible
                    ? { notice: restoreNotice, plan: restorePlan }
                    : undefined,
              };
            })());
          const { assigned, baseSha, mainSha, deadline } = placed;
          let restore = "restore" in placed ? placed.restore : undefined;
          const scoped = taskScope ?? (await work.scope(selected.runId, selected.workspaceId));
          let cursor = attached?.cursor ?? 0;
          const replayTo = input.closeoutProgress ? cursor : 0;
          let replayed = 0;
          let complete: RunnerResult | null = null;
          let disposition: PlacementDisposition | undefined;
          let heardAt = now();
          let savedAt = heardAt;
          const liveness = () =>
            store.run((q) => runnerWorkLivenessSteps(q, assigned.runId, assigned.generation));
          const heartbeatLost = async () =>
            ((await store.run((q) => runnerLastSeenSteps(q, selected.id))) ?? 0) <=
            now() - 60_000 - RUNNER_LEASE_GRACE_MS;
          const unreachableWithAuthority = () =>
            store.run((q) =>
              runnerWorkUnreachableSteps(
                q,
                assigned.runId,
                assigned.generation,
                runnerLeaseCutoff(now()),
                now() - RUN_CONFIRMATION_MS,
              ),
            );
          const lostRun = async (how: string, thought = RUN_LOST_THOUGHT) => {
            journal(
              `item ${itemId} run ${assigned.runId} generation ${assigned.generation} lost on runner ${selected.id}: ${how}`,
            );
            if (assigned.type === "run") {
              const refunded = await refundLostTurnAsync(
                ownedStore,
                itemId,
                mono(),
                now(),
                now() - savedAt,
              );
              if (refunded > 0)
                journal(
                  `item ${itemId} does not count the ${Math.round(refunded / 60_000)} minutes run ${assigned.runId} spent after its last checkpoint`,
                );
            }
            if (!toldLost.has(itemId)) {
              toldLost.add(itemId);
              await emit({ type: "progress", text: `${thought}\n` });
            }
            return new RetryableRunnerError(
              selected.id,
              RUN_LOST_MESSAGE,
              transcript,
              publishedEffects,
              undefined,
              true,
            );
          };
          let recovering = false;
          const awaitingPublication = async () =>
            (recovering = await owned(function* (q) {
              const { runId: lostRunId, generation } = assigned;
              if (yield* awaitLostPublicationSteps(q, lostRunId, generation, now())) return true;
              const open = yield* runnerWorkAssignmentSteps(q, lostRunId);
              if (open?.generation === generation && open.lostAt != null && open.endedAt === null)
                yield* endLostRunnerWorkSteps(q, lostRunId, generation, now(), false);
              return false;
            }));
          const pause = () =>
            whileJobSlotReleased(() =>
              watch.wait(
                recovering ? runCheckMs : Math.min(runCheckMs, Math.max(0, deadline - now())),
                signal,
              ),
            );
          const releasedBelowMinimum = async () => {
            const version = await store.run((q) => runnerHostVersionSteps(q, selected.id));
            if (
              !options.placement ||
              version === null ||
              runnerReleaseAtLeast(version, MINIMUM_RUNNER_VERSION)
            )
              return null;
            const at = now();
            const released = await owned(function* (q) {
              if (yield* endLostRunnerWorkSteps(q, assigned.runId, assigned.generation, at)) {
                recovering = true;
                return null;
              }
              return (
                options.placement &&
                (yield* options.placement.finishedSteps(q, {
                  commandId: assigned.id,
                  runnerId: selected.id,
                  profile,
                  failure: "heartbeat_lost",
                  finishedAt: at,
                }))
              );
            });
            return released?.retryable
              ? await lostRun("runner below minimum version", BELOW_MINIMUM_THOUGHT)
              : null;
          };
          const unlessFenced = async <T>(read: () => Promise<T>): Promise<T | typeof FENCED> => {
            try {
              return await read();
            } catch (error) {
              if (!(error instanceof RunnerWorkFencedError) || !options.placement) throw error;
              const fenced = await work.currentAsync(assigned.runId, assigned.generation).then(
                () => false,
                (caught: unknown) => caught instanceof RunnerWorkFencedError,
              );
              if (!fenced) throw error;
              return FENCED;
            }
          };
          using watch = waker.watch(assigned.runId);
          // One pass always runs once the deadline is reached, so a result stored before it is read.
          for (let pastDeadline = false; ;) {
            if (now() >= deadline && !recovering && (await liveness())?.lostAt != null)
              await awaitingPublication();
            pastDeadline = now() >= deadline && !recovering;
            await check();
            signal.throwIfAborted();
            try {
              await work.currentAsync(assigned.runId, assigned.generation);
            } catch (error) {
              if (!(error instanceof RunnerWorkFencedError) || !options.placement) throw error;
              signal.throwIfAborted();
              if (await awaitingPublication()) {
                await pause();
                continue;
              }
              const released = now() >= deadline ? await releasedBelowMinimum() : null;
              if (released) throw released;
              if (recovering) {
                await pause();
                continue;
              }
              // The runner's heartbeat no longer names this work, so it is gone, not just quiet.
              if ((await liveness())?.lostAt != null) {
                const recovered = await owned(function* (q) {
                  return (
                    options.placement &&
                    (yield* options.placement.finishedSteps(q, {
                      commandId: assigned.id,
                      runnerId: selected.id,
                      profile,
                      failure: "heartbeat_lost",
                      finishedAt: now(),
                    }))
                  );
                });
                if (!recovered?.retryable || isChecks) throw error;
                throw await lostRun("the runner no longer reports the command");
              }
              const interrupted = await owned(function* (q) {
                return (
                  options.placement &&
                  (yield* options.placement.finishedSteps(q, {
                    commandId: assigned.id,
                    runnerId: selected.id,
                    profile,
                    failure: "heartbeat_lost",
                    finishedAt: now(),
                  }))
                );
              });
              if (!interrupted?.retryable) throw error;
              if (isChecks) throw error;
              if (await heartbeatLost())
                throw new RetryableRunnerError(
                  selected.id,
                  "The runner stopped sending heartbeats.",
                  transcript,
                  publishedEffects,
                );
              throw new RetryableRunnerError(
                selected.id,
                "The runner restarted or lost its lease during the run.",
                transcript,
                publishedEffects,
                undefined,
                true,
              );
            }
            if (questionError) throw questionError;
            let consumedPage: Awaited<ReturnType<typeof results.events>> | typeof FENCED = [];
            while (replayed < replayTo) {
              consumedPage = await unlessFenced(() =>
                results.events(assigned.runId, assigned.generation, replayed),
              );
              if (consumedPage === FENCED) break;
              const consumed = consumedPage.filter((event) => event.sequence <= replayTo);
              if (consumed.length === 0) replayed = replayTo;
              for (const row of consumed) {
                if (row.event.type === "closeout") {
                  await check();
                  await input.closeoutProgress!.record(scrub(row.event.progress));
                }
                replayed = row.sequence;
              }
            }
            if (consumedPage === FENCED) continue;
            const read = await unlessFenced(() =>
              results.read(assigned.runId, assigned.generation, assigned.id),
            );
            if (read === FENCED) continue;
            complete = read && input.role === "reviewer" ? withSignedOutAuth(read) : read;
            if (complete && !disposition)
              disposition = await owned(function* (q) {
                return (
                  options.placement &&
                  (yield* options.placement.finishedSteps(q, {
                    commandId: assigned.id,
                    runnerId: selected.id,
                    profile,
                    result: complete!,
                    finishedAt: now(),
                  }))
                );
              });
            if (complete && disposition?.modelMissing) {
              await cancelItem(itemId, signal, ownedStore);
              throw await modelMissing(
                itemId,
                selected.id,
                disposition.modelMissing,
                placementRequest,
              );
            }
            if (complete && disposition?.retryable && input.role === "reviewer")
              throw new RetryableRunnerError(
                selected.id,
                disposition.usageLimit
                  ? "The reviewer agent reached its usage limit."
                  : "The reviewer runner requires a fresh eligible agent.",
                transcript,
                publishedEffects,
                disposition.usageLimit,
                false,
                false,
                failedBinding(selected.account, complete),
              );
            const pendingEvents = await unlessFenced(() =>
              results.events(assigned.runId, assigned.generation, cursor),
            );
            if (pendingEvents === FENCED) continue;
            for (const row of pendingEvents) {
              await check();
              const event = scrub(row.event);
              const origin = {
                runId: assigned.runId,
                generation: assigned.generation,
                sequence: row.sequence,
              };
              if (event.type === "activity") {
                if (event.update.sessionUpdate === "agent_message_chunk" && taskScope)
                  await emit(
                    {
                      type: "progress",
                      text: event.update.content.text,
                      messageChunk: true,
                    },
                    origin,
                  );
                else if (event.update.sessionUpdate === "agent_message_chunk")
                  await emit(
                    {
                      type: "session_update",
                      sessionId: assigned.id,
                      update: {
                        ...event.update,
                        sessionUpdate:
                          input.role === "reviewer" ? "agent_thought_chunk" : "agent_message_chunk",
                      },
                    },
                    origin,
                  );
                else
                  await emit(
                    {
                      type: "session_update",
                      sessionId: assigned.id,
                      update: event.update,
                    },
                    origin,
                  );
              }
              if (event.type === "permission")
                await emit({ type: "permission", ...event.permission }, origin);
              if (event.type === "session_restore" && restore) {
                const { notice, plan } = restore;
                restore = undefined;
                journal(
                  `session-restore item=${itemId} from=${notice.from} to=${notice.to} outcome=${event.restored ? "restored" : (event.reason ?? "load")}`,
                );
                await (event.restored
                  ? restored("session_restore")
                  : restored("session_new", event.reason ?? "load"));
                await emit(
                  {
                    type: "progress",
                    text: await sessionMoveNotice({
                      store,
                      ...notice,
                      outcome: event.restored
                        ? { restored: true, turn: plan.turn }
                        : {
                            restored: false,
                            failure: event.reason ?? "load",
                            versions: {
                              saved: plan.restoreSession.agentVersion,
                              savedOn: plan.sourceRunnerId,
                              target: plan.targetVersion,
                            },
                          },
                    }),
                  },
                  origin,
                );
              }
              if (event.type === "hook_failed") await emit(event, origin);
              if (event.type === "github_read_failed") {
                const key = `${assigned.runId} ${event.reason}`;
                if (!readFailures.has(key)) {
                  readFailures.add(key);
                  journal(
                    `agent-read item=${itemId} run=${assigned.runId} not delivered: ${event.reason}`,
                  );
                  await emit(event, origin);
                }
              }
              const waitRun = { itemId, runId: assigned.runId, generation: assigned.generation };
              if (event.type === "agent_wait_started")
                await startAgentWait(ownedStore, waitRun, mono(), now());
              if (event.type === "agent_wait_ended")
                await endAgentWait(ownedStore, waitRun, mono(), now(), event.waitedMs);
              if (event.type === "checkpoint" && event.sha && event.dropped === undefined)
                savedAt = now();
              if (event.type === "checkpoint" && assigned.type === "run")
                await recordRunnerCheckpoint(ownedStore, {
                  itemId,
                  runId: assigned.runId,
                  baseSha: baseSha!,
                  ...(assigned.repository.mainSha ? { mainSha: assigned.repository.mainSha } : {}),
                  event,
                  now: now(),
                });
              if (event.type === "handover" && !event.handedOver) {
                const runner = await runnerName(selected.id);
                await emit(
                  {
                    type: "progress",
                    text:
                      event.reason === "timeout"
                        ? `${runner} found no safe point to hand this session over within 2 minutes, so it keeps running there.\n`
                        : `${runner} stopped this session for a move but couldn't ${HANDOVER_FAILURE_STEP[event.reason ?? "publication"]}, so it stays there and goes on with its next turn.\n`,
                  },
                  origin,
                );
              }
              // Runners from before the start line named the runtimes still report the install.
              if (
                event.type === "progress" &&
                !(event.notice && /^Installed runtimes /.test(event.text))
              ) {
                if (input.postUpdate && !event.notice)
                  await input.postUpdate.post(event.text, origin).catch((caughtError3) => {
                    journalCaught(caughtError3, "runner-backend.forItem.post", itemId);
                    return undefined;
                  });
                else await emit({ type: "progress", text: event.text }, origin);
              }
              if (event.type === "reply")
                await input.reply?.post(event.text, origin).catch((caughtError3) => {
                  journalCaught(caughtError3, "runner-backend.forItem.reply", itemId);
                  return undefined;
                });
              // A replay after a restart keeps the stored answer instead of publishing again.
              const answered =
                (event.type === "artifact" ||
                  event.type === "closeout_policy" ||
                  event.type === "ci_rerun" ||
                  event.type === "remember" ||
                  event.type === "recall" ||
                  event.type === "tool") &&
                (await results.answered(assigned.runId, assigned.generation, row.sequence)) !==
                  null;
              if (answered && event.type === "artifact" && event.dropped === undefined)
                publishedEffects = true;
              if (event.type === "closeout_policy" && !answered) {
                const policy = input.closeoutPolicy
                  ? await input.closeoutPolicy().catch((error: unknown) => {
                      journalCaught(error, "runner-backend.forItem.closeoutPolicy", itemId);
                      return {
                        ok: false as const,
                        message: error instanceof Error ? error.message : String(error),
                      };
                    })
                  : {
                      ok: false as const,
                      message: "Paws has no trusted Closeout policy for this run",
                    };
                signal.throwIfAborted();
                await answerOwned({
                  runId: assigned.runId,
                  generation: assigned.generation,
                  sequence: row.sequence,
                  answer: answerPolicyRequest(policy, event),
                });
              }
              if (event.type === "test_permit" && assigned.type === "run") {
                await answerOwned({
                  ...origin,
                  answer: function* (q) {
                    const permit = yield* takeTestPermitSteps(q, {
                      runId: assigned.runId,
                      runnerId: selected.id,
                      now: now(),
                      cpus: event.cpus,
                      memoryGb: event.memory_gb,
                    });
                    if (permit.granted) return JSON.stringify({ granted: true });
                    const holdRun = permit.holder ? yield* getRunSteps(q, permit.holder) : null;
                    const item = holdRun ? yield* getWorkItemSteps(q, holdRun.itemId) : null;
                    return JSON.stringify({
                      granted: false,
                      holder: item?.linearIdentifier ?? null,
                      retryAfterMs: 5000,
                    });
                  },
                });
              }
              if (event.type === "ci_rerun" && !answered) {
                await check();
                const rerun = input.ciRerun
                  ? await input.ciRerun(event.reason).then(
                      (answer) => ({ answer }),
                      (error: unknown) => {
                        journalCaught(error, "runner-backend.forItem.ciRerun", itemId);
                        return { error: error instanceof Error ? error.message : String(error) };
                      },
                    )
                  : { error: "rerun_ci is unavailable for this run" };
                signal.throwIfAborted();
                await answerOwned({
                  runId: assigned.runId,
                  generation: assigned.generation,
                  sequence: row.sequence,
                  answer: JSON.stringify(rerun),
                });
              }
              if (event.type === "recall" && !answered) {
                const recalled = input.recall
                  ? await input
                      .recall(event.id !== undefined ? { id: event.id } : { query: event.query })
                      .then(
                        (answer) => ({ answer }),
                        (error: unknown) => ({
                          error: error instanceof Error ? error.message : String(error),
                        }),
                      )
                  : { error: "recall is unavailable for this run" };
                signal.throwIfAborted();
                await answerOwned({
                  runId: assigned.runId,
                  generation: assigned.generation,
                  sequence: row.sequence,
                  answer: JSON.stringify(recalled),
                });
              }
              if (event.type === "tool" && !answered) {
                await check();
                const unavailable = { text: "That tool is not available.", isError: true };
                const hostTools = input.hostTools;
                const result = hostTools
                  ? await Promise.resolve()
                      .then(() => hostTools.call(event.name, event.arguments))
                      .catch((error: unknown) => {
                        journalCaught(error, "runner-backend.forItem.tool", itemId);
                        return unavailable;
                      })
                  : unavailable;
                signal.throwIfAborted();
                await answerOwned({
                  runId: assigned.runId,
                  generation: assigned.generation,
                  sequence: row.sequence,
                  answer: JSON.stringify({
                    text: toolAnswerText(result.text),
                    ...(result.isError ? { isError: true } : {}),
                  }),
                });
              }
              if (event.type === "remember" && !answered) {
                await check();
                const remembered = input.remember
                  ? await input.remember(event.operations).then(
                      (answer) => ({ answer }),
                      (error: unknown) => ({
                        error: error instanceof Error ? error.message : String(error),
                      }),
                    )
                  : { error: "remember is unavailable for this run" };
                signal.throwIfAborted();
                await answerOwned({
                  runId: assigned.runId,
                  generation: assigned.generation,
                  sequence: row.sequence,
                  answer: JSON.stringify(remembered),
                });
              }
              if (event.type === "artifact" && !answered && event.dropped !== undefined) {
                journal(
                  `item ${itemId} runner dropped artifact ${JSON.stringify(event.artifact.path)}: ${event.dropped}`,
                );
                signal.throwIfAborted();
                await answerOwned({
                  runId: assigned.runId,
                  generation: assigned.generation,
                  sequence: row.sequence,
                  answer: JSON.stringify({
                    error: `${event.artifact.path} was not published: ${event.dropped}.`,
                  }),
                });
              } else if (event.type === "artifact" && !answered) {
                if (!input.publishArtifact || !options.artifacts)
                  throw new Error("Remote artifact publication is unavailable");
                const snapshot = await options.artifacts.snapshot(
                  assigned.runId,
                  assigned.generation,
                  event.artifact,
                );
                const evidence = event.artifact.evidence;
                await check();
                const publication = await input.publishArtifact
                  .publish(snapshot, {
                    request: {
                      path: snapshot.path,
                      displayName: snapshot.displayName,
                      mimeType: snapshot.mimeType,
                      attachToIssue: event.artifact.attachToIssue,
                      ...(event.artifact.pullRequest === true ? { pullRequest: true } : {}),
                      ...(evidence ? { checkId: evidence.checkId } : {}),
                      ...(evidence?.baseline === true ? { baseline: true } : {}),
                    },
                    itemId: input.itemId,
                    runId: selected.runId,
                    worktreePath: input.worktreePath,
                    role: input.role,
                    signal,
                    ...(evidence ? { evidence } : {}),
                  })
                  .catch((error: unknown) => {
                    if (error instanceof ArtifactRejectedError) {
                      journalCaught(error, "runner-backend.forItem.publish", itemId);
                      return { error: error.message };
                    }
                    throw error;
                  });
                publishedEffects = true;
                // Store the outcome before a shutdown stops the read, so a replay does not publish again.
                await answerOwned({
                  runId: assigned.runId,
                  generation: assigned.generation,
                  sequence: row.sequence,
                  answer: JSON.stringify(publication),
                });
                signal.throwIfAborted();
              }
              if (event.type === "pull_request")
                await input.pullRequest?.update({
                  title: event.title,
                  body: event.body,
                  ...(event.remaining ? { remaining: event.remaining } : {}),
                  ...(event.labels?.length ? { labels: event.labels } : {}),
                });
              if (event.type === "closeout") {
                if (
                  assigned.type === "run" &&
                  event.progress.type === "finished" &&
                  event.progress.testPermit
                )
                  await releaseTestPermit(ownedStore, assigned.runId, now(), true);
                await input.closeoutProgress?.record(event.progress);
              }
              if (event.type === "plan")
                await emit(
                  {
                    type: "session_update",
                    sessionId: assigned.id,
                    update: {
                      sessionUpdate: "plan",
                      entries: event.steps.map((step) => ({
                        content: step.content,
                        priority: "medium" as const,
                        status: (step.status === "inProgress" ? "in_progress" : step.status) as
                          | "pending"
                          | "in_progress"
                          | "completed",
                      })),
                    },
                  },
                  origin,
                );
              if (
                event.type === "question" &&
                (await results.answered(assigned.runId, assigned.generation, row.sequence)) === null
              ) {
                if (question) {
                  if (questionText !== event.text)
                    throw new Error("Remote runner sent overlapping questions");
                  if (questionAnswer !== undefined)
                    await answerOwned({
                      runId: assigned.runId,
                      generation: assigned.generation,
                      sequence: row.sequence,
                      answer: questionAnswer,
                    });
                  cursor = row.sequence;
                  const { runId: consumedRun, generation } = assigned;
                  await owned((q) =>
                    setRunnerWorkConsumedSequenceSteps(q, consumedRun, generation, row.sequence),
                  );
                  continue;
                }
                const stored = await store.run((q) =>
                  askedQuestionRowSteps(q, selected.runId, "agent"),
                );
                if (!input.askTeam) throw new Error("Remote question channel is unavailable");
                publishedEffects = true;
                const alreadyAsked = asked;
                asked = true;
                await emit({ type: "ask_team", question: event.text, phase: "asked" });
                const currentCommand = assigned;
                questionSession = stored?.sessionId ?? scoped.item.sessionKey;
                questionText = event.text;
                questionAnswer = undefined;
                question = (async () => {
                  await check();
                  const response = stored
                    ? (async () => {
                        const { itemId: questionItemId, sessionId } = stored;
                        const owner = { itemId: questionItemId, sessionId, runId: selected.runId };
                        for (;;) {
                          signal.throwIfAborted();
                          assertQuestionOwner(
                            owner,
                            await store.run((q) => getWorkItemSteps(q, questionItemId)),
                          );
                          if (stored.body !== event.text)
                            throw new Error("Remote runner sent overlapping questions");
                          const current = await store.run((q) =>
                            questionRowByIdSteps(q, stored.id),
                          );
                          if (
                            !current ||
                            current.status === "cancelled" ||
                            current.cancelledAt !== null
                          )
                            throw new Error("Remote runner question was cancelled");
                          if (current.status === "answered" && current.answer !== null)
                            return { answer: current.answer };
                          await delay(interval, undefined, { signal });
                        }
                      })()
                    : input.askTeam!.ask(
                        { question: event.text, options: event.options, context: event.context },
                        { itemId: input.itemId, runId: selected.runId, role: input.role, signal },
                      );
                  const answer = await response.catch((error: unknown) => {
                    if (
                      !(error instanceof StaleQuestionOwner) ||
                      (error.reason !== "version" && error.reason !== "pending")
                    )
                      throw error;
                    journalStaleQuestion(error, selected.runId);
                    asked = alreadyAsked;
                    return { answer: "Question not delivered. Ask again." };
                  });
                  signal.throwIfAborted();
                  questionAnswer = answer.answer;
                  // Replays have distinct journal sequences. Answer every outstanding copy,
                  // including copies consumed by an attachment before this one.
                  const unanswered = await store.run((q) =>
                    unansweredRunnerQuestionsSteps(q, currentCommand, ["question"]),
                  );
                  for (const pending of unanswered) {
                    const replay = scrub(await work.openEvent(pending));
                    if (replay.type !== "question" || replay.text !== event.text) continue;
                    await answerOwned({
                      runId: currentCommand.runId,
                      generation: currentCommand.generation,
                      sequence: pending.sequence,
                      answer: answer.answer,
                    });
                  }
                  await emit({
                    type: "ask_team",
                    question: event.text,
                    phase: "answered",
                    answer: answer.answer,
                  });
                })()
                  .catch((error) => {
                    if (!(error instanceof StaleQuestionOwner))
                      journalCaught(error, "runner-backend.forItem.ask", itemId);
                    questionError = error;
                  })
                  .finally(() => {
                    question = undefined;
                    watch.wake();
                  });
              }
              cursor = row.sequence;
              const consumed = cursor;
              await owned((q) =>
                setRunnerWorkCursorSteps(q, assigned.runId, assigned.generation, consumed),
              );
            }
            if (pendingEvents.length) heardAt = now();
            if (complete && pendingEvents.length < 64) break;
            // More stored events or a result that just landed take another pass, even past the deadline.
            if (
              pendingEvents.length === 64 ||
              (!complete &&
                (await unlessFenced(() =>
                  results.read(assigned.runId, assigned.generation, assigned.id),
                )))
            ) {
              pastDeadline = false;
              continue;
            }
            if (pastDeadline) {
              const released = await releasedBelowMinimum();
              if (released) throw released;
              if (!recovering) break;
              pastDeadline = false;
            }
            // A long silence is checked against the runner. A question waits on a person, so its
            // wait is not silence. A runner that still names the command in its heartbeat keeps a
            // quiet tool call until the hung bound, where the agent is stopped all the same.
            if (question) heardAt = now();
            if (
              options.placement &&
              !recovering &&
              now() - heardAt >= silentRunMs &&
              !(await unreachableWithAuthority())
            ) {
              const confirmedAt = (await liveness())?.confirmedAt ?? null;
              const unconfirmed =
                confirmedAt === null || confirmedAt <= now() - RUN_CONFIRMATION_MS;
              if (unconfirmed || now() - heardAt >= hungRunMs) {
                const at = now();
                const minutes = Math.round((at - heardAt) / 60_000);
                const { recovered, hangs, waits } = await owned(function* (q) {
                  if (yield* endLostRunnerWorkSteps(q, assigned.runId, assigned.generation, at))
                    return { waits: true, recovered: null, hangs: null };
                  return {
                    waits: false,
                    hangs:
                      !unconfirmed && assigned.type === "run"
                        ? yield* recordRunHangSteps(q, assigned.runId, selected.id, at)
                        : null,
                    recovered:
                      options.placement &&
                      (yield* options.placement.finishedSteps(q, {
                        commandId: assigned.id,
                        runnerId: selected.id,
                        profile,
                        failure: "heartbeat_lost",
                        finishedAt: at,
                      })),
                  };
                });
                if (waits) {
                  recovering = true;
                  journal(
                    `item ${itemId} run ${assigned.runId} generation ${assigned.generation} lost on runner ${selected.id}; publishing its sealed candidate`,
                  );
                  await pause();
                  continue;
                }
                if (hangs && hangs.count >= HANG_ASK_AFTER) {
                  journal(
                    `item ${itemId} run ${assigned.runId} generation ${assigned.generation} hung on runner ${selected.id} after ${minutes} minutes: ${hangs.count} consecutive hangs, asking the team`,
                  );
                  await cancelItem(itemId, signal, ownedStore);
                  throw new AgentHungError(selected.id, hangs.runIds, hangs.count, minutes);
                }
                if (!recovered?.retryable) throw new Error(RUN_LOST_MESSAGE);
                throw await lostRun(
                  unconfirmed
                    ? `no runner event for ${minutes} minutes and the runner does not confirm the command`
                    : `no runner event for ${minutes} minutes although the runner confirms the command, so the agent is hung`,
                  unconfirmed ? RUN_LOST_THOUGHT : RUN_HUNG_THOUGHT(minutes),
                );
              }
            }
            if (
              options.placement &&
              !recovering &&
              (await heartbeatLost()) &&
              !(await unreachableWithAuthority()) &&
              !(await awaitingPublication())
            ) {
              const lost = await owned(function* (q) {
                return (
                  options.placement &&
                  (yield* options.placement.finishedSteps(q, {
                    commandId: assigned.id,
                    runnerId: selected.id,
                    profile,
                    failure: "heartbeat_lost",
                    finishedAt: now(),
                  }))
                );
              });
              if (!lost?.retryable) throw new Error("The runner stopped sending heartbeats.");
              throw new RetryableRunnerError(
                selected.id,
                "The runner stopped sending heartbeats.",
                transcript,
                publishedEffects,
              );
            }
            await pause();
          }
          if (!complete) {
            timedOut = true;
            if (assigned.type === "run" && assigned.checkpoint !== false)
              throw new RunnerTurnTimedOut(selected.id, transcript, publishedEffects);
            throw new RemoteRunTimedOut();
          }
          // A handover can stop the agent while Paws still posts its question, whether the
          // handover then succeeds or fails after the interrupt; the question stays either way.
          if (complete.failureReason !== "worker_stalled") {
            await check();
            if (question && (complete.handedOver || complete.handoverFailure)) await question;
            if (questionError) throw questionError;
            if (question) throw new Error("Remote run completed with an unanswered question");
          }
          if (assigned.type === "task" && (complete.candidateSha || complete.reviewText))
            throw new Error("Remote response task returned code work");
          const lost = (await liveness())?.lostAt != null;
          if (assigned.type !== "checks" && options.transcripts && !lost) {
            await work.currentAsync(assigned.runId, assigned.generation);
            const bytes = await options.transcripts.download(
              assigned.runId,
              assigned.generation,
              complete.executionId,
            );
            signal.throwIfAborted();
            await work.currentAsync(assigned.runId, assigned.generation);
            if (bytes.length > 16_777_216 || (bytes.length && bytes[bytes.length - 1] !== 10))
              throw new Error("Remote transcript is incomplete");
            const pending = `${transcript}.${randomUUID()}.pending`;
            try {
              writeFileSync(pending, Buffer.concat([previousTranscript, bytes]), {
                flag: "wx",
                mode: 0o600,
              });
              renameSync(pending, transcript);
            } finally {
              rmSync(pending, { force: true });
            }
          }
          await check();
          if (complete.pushFailure && assigned.type === "run" && input.askTeam)
            await input.askTeam.ask(
              {
                question: `Paws could not push the candidate to \`${complete.pushFailure.branch}\` on GitHub:\n\n\`\`\`\n${complete.pushFailure.error}\n\`\`\`\n\nFix the cause if it needs one, then reply to run the task again.`,
                pushRejected: {
                  branch: complete.pushFailure.branch,
                  ...(complete.pushFailure.conflicts
                    ? { conflicts: complete.pushFailure.conflicts }
                    : {}),
                },
              },
              { itemId: input.itemId, runId: selected.runId, role: input.role, signal },
            );
          if (
            disposition?.retryable &&
            complete.agentExited &&
            !complete.cancelled &&
            !complete.timedOut &&
            !complete.candidateSha
          )
            throw new RetryableRunnerError(
              selected.id,
              complete.authRequired
                ? "The runner agent requires sign-in."
                : "The runner agent exhausted its observed quota.",
              transcript,
              publishedEffects,
              disposition.usageLimit,
              false,
              false,
              failedBinding(selected.account, complete),
            );
          if (selected.account && SKILLS_UNREADABLE.test(complete.errorMessage ?? "")) {
            journal(`item ${itemId} runner ${selected.id} can't read its skills folder`);
            await work.finish(assigned.runId, assigned.generation, ownedStore);
            command = undefined;
            throw new RetryableRunnerError(
              selected.id,
              BINDING_REASON_TEXT["runner-fault"],
              transcript,
              publishedEffects,
              undefined,
              false,
              false,
              selected.account.bindingId,
              true,
            );
          }
          if (complete.reviewText)
            await emit({
              type: "session_update",
              sessionId: complete.sessionId ?? assigned.id,
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: complete.reviewText },
              },
            });
          if (
            assigned.type === "run" &&
            complete.stopReason === "end_turn" &&
            !complete.cancelled &&
            !complete.timedOut &&
            !complete.authRequired &&
            complete.agentExited &&
            !complete.errorMessage &&
            !complete.candidateSha
          )
            throw new Error("Remote implementation has no candidate commit");
          if (complete.candidateSha) {
            if (assigned.type !== "run" || !input.networkGit)
              throw new Error("Runner candidate requires an authorized implementation import.");
            if (storedCandidates) {
              const head = await candidateHead(assigned.repository);
              if (head !== baseSha && head !== complete.candidateSha)
                throw new Error("Runner candidate base changed.");
              const github = storedCandidates(assigned.repository);
              const bases = mainSha ? [baseSha!, mainSha] : [baseSha!];
              if (complete.candidateSha !== baseSha) {
                const tip = await github.ref(`refs/heads/${scoped.item.branchName}`, signal);
                if (tip !== complete.candidateSha)
                  throw new Error("Fetched runner candidate does not match.");
                let descends = false;
                for (const base of bases)
                  if (await github.contains(complete.candidateSha, base, signal)) descends = true;
                if (!descends)
                  throw new Error(
                    `Commit ${complete.candidateSha} does not descend from ${bases.join(" or ")}.`,
                  );
              }
              signal.throwIfAborted();
            } else {
              const imported = itemCandidate(assigned.repository);
              await check();
              await options.fetchCandidate({
                itemId,
                ...imported,
                baseSha: baseSha!,
                ...(mainSha ? { mainSha } : {}),
                candidateSha: complete.candidateSha,
                branch: scoped.item.branchName,
                remoteUrl: assigned.repository.remoteUrl,
                networkGit: input.networkGit,
                signal,
              });
              signal.throwIfAborted();
              await work.currentAsync(assigned.runId, assigned.generation);
              if ((await candidateHead(assigned.repository)) !== complete.candidateSha)
                throw new Error("Fetched runner candidate HEAD does not match");
              await assertDescendsFromAny(
                (args) => git(["--git-dir", imported.mirror, ...args]),
                mainSha ? [baseSha!, mainSha] : [baseSha!],
                complete.candidateSha,
              );
            }
            await work.currentAsync(assigned.runId, assigned.generation);
            const candidate = {
              itemId,
              sha: complete.candidateSha,
              branch: scoped.item.branchName,
              recordedAt: now(),
            };
            await owned((q) => recordItemCandidateSteps(q, candidate));
            if (complete.stopReason !== "end_turn" || complete.errorMessage) {
              const wipCommit = complete.candidateSha;
              await owned(function* (q) {
                const saved = (yield* getWorkItemSteps(q, itemId))?.checkpoint;
                const base = (yield* getWorkItemSteps(q, itemId))?.checkpoint?.baseSha;
                yield* saveCheckpointSteps(q, itemId, {
                  ...saved,
                  phase: "running",
                  baseSha: base ?? baseSha!,
                  wipCommit,
                });
              });
            }
            // The checkpoint keeps the work so far; the task waits for the reset.
            if (
              disposition?.usageLimit &&
              complete.stopReason !== "end_turn" &&
              !complete.cancelled &&
              !complete.timedOut
            )
              throw new RetryableRunnerError(
                selected.id,
                "The runner agent reached its usage limit.",
                transcript,
                publishedEffects,
                disposition.usageLimit,
              );
          }
          if (complete.failureReason === "worker_stalled") {
            await owned(function* (q) {
              if (!(yield* finishRunnerWorkSteps(q, assigned.runId, assigned.generation, now())))
                return;
              yield* deleteRunnerWorkGrantsSteps(q, assigned.runId);
              const item = yield* getWorkItemSteps(q, itemId);
              if (item?.currentRunId === assigned.runId && item.state === "running")
                yield* applyWorkItemEventSteps(q, itemId, "lease_expired");
            });
            command = undefined;
            throw new RunnerWorkFencedError("The runner worker stalled after the agent exited.");
          }
          // The runner stopped the session at a safe point and Paws holds its WIP commit: another
          // runner continues it there with its session. A run still waiting on its question keeps
          // it; one whose question was answered moves like any other.
          if (
            complete.handedOver &&
            assigned.type === "run" &&
            !(asked && (await waitsOnQuestion(store, selected.runId)))
          ) {
            await work.finish(assigned.runId, assigned.generation, ownedStore);
            command = undefined;
            move.from = selected.id;
            move.repository = `${assigned.repository.owner}/${assigned.repository.repo}`;
            move.waiting = false;
            throw new RetryableRunnerError(
              selected.id,
              "Paws moved this session to another runner. Your work so far is committed; continue where you left off.",
              transcript,
              false,
              undefined,
              false,
              true,
            );
          }
          // A bundle on the worker is insufficient: its push can be refused. Require the
          // final stop checkpoint delivered for this generation before consuming the retry.
          const stopCheckpoint = complete.interrupted
            ? (
                await store.run(function* (q) {
                  const opened: RunnerEvent[] = [];
                  for (const row of yield* runnerEventsAfterSteps(q, {
                    runId: assigned.runId,
                    generation: assigned.generation,
                    after: 0,
                    types: ["checkpoint"],
                  }))
                    opened.push(yield* work.openEventSteps(q, row));
                  return opened;
                })
              )
                .filter((event) => event.type === "checkpoint" && event.reason === "stop")
                .at(-1)
            : undefined;
          // A stop with no sha means the worktree equals the base, so restarting from the base
          // loses nothing; a failed or unprovable save sets `dropped`.
          const interruptionSaved =
            stopCheckpoint?.type === "checkpoint" &&
            stopCheckpoint.dropped === undefined &&
            (!stopCheckpoint.sha ||
              (await store.run((q) => getWorkItemSteps(q, itemId)))?.checkpoint?.wipCommit ===
                stopCheckpoint.sha);
          if (
            assigned.type === "run" &&
            complete.interrupted &&
            interruptionSaved &&
            complete.stopReason === "cancelled" &&
            complete.agentExited &&
            !complete.handedOver &&
            !complete.handoverFailure &&
            !complete.timedOut &&
            !interruption.retried &&
            !signal.aborted &&
            (await store.run((q) => getWorkItemSteps(q, itemId)))?.state === "running"
          ) {
            interruption.retried = true;
            journal(
              `item ${itemId} run ${assigned.runId} interrupt source=unsolicited_agent; restarting once from stop checkpoint`,
            );
            await work.finish(assigned.runId, assigned.generation, ownedStore);
            command = undefined;
            throw new RetryableRunnerError(
              selected.id,
              "The agent was interrupted unexpectedly; continue from the saved work.",
              transcript,
              publishedEffects,
              undefined,
              true,
            );
          }
          if (complete.handedOver && assigned.type === "run" && sessionMoveRunId) {
            const note = {
              runId: sessionMoveRunId,
              runnerId: selected.id,
              status: "stayed" as const,
              reason: "The session waits on its question, so it stays here until the team answers.",
              now: now(),
            };
            await owned((q) => noteRunnerSessionMoveSteps(q, note));
          }
          if (assigned.type === "task") {
            const history = await recoverAcpConversation(transcript, previousTranscript.length);
            signal.throwIfAborted();
            await work.currentAsync(assigned.runId, assigned.generation);
            const text = history
              .filter((entry) => entry.kind === "response")
              .map((entry) => entry.body)
              .join("\n\n");
            await check();
            if (text)
              await input.onEvent?.({
                type: "session_update",
                sessionId: complete.sessionId ?? assigned.id,
                update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
              });
            signal.throwIfAborted();
            await work.currentAsync(assigned.runId, assigned.generation);
          }
          // Keep the handoff through cancellation, lost runners and failed candidate imports.
          // Only a successfully completed implementer command proves the agent received it.
          const delivered = (await store.run((q) => getWorkItemSteps(q, itemId)))?.checkpoint;
          if (
            assigned.type === "run" &&
            delivered?.lostCommits &&
            assigned.prompt?.includes(delivered.lostCommits) &&
            complete.stopReason === "end_turn" &&
            complete.agentExited &&
            complete.candidateSha &&
            !complete.cancelled &&
            !complete.timedOut &&
            !complete.authRequired &&
            !complete.errorMessage
          ) {
            const { lostCommits: _sent, ...rest } = delivered;
            await owned((q) => saveCheckpointSteps(q, itemId, rest));
          }
          await work.finish(assigned.runId, assigned.generation, ownedStore);
          command = undefined;
          await emit({ type: "prompt_complete", stopReason: complete.stopReason });
          const { usage: _usage, ...run } = scrub(complete);
          return { ...run, transcriptPath: transcript };
        } catch (caught) {
          let error = questionError instanceof StaleQuestionOwner ? questionError : caught;
          if (question && questionSession !== null && !(error instanceof StaleQuestionOwner)) {
            const owner = { itemId, runId: selected.runId, sessionId: questionSession };
            const current = await store.run((q) => getWorkItemSteps(q, itemId));
            try {
              assertQuestionOwner(owner, current);
            } catch (stale) {
              error = stale;
            }
          }
          if (error instanceof StaleQuestionOwner) {
            questionError = error;
            journalStaleQuestion(error, selected.runId);
            if (command && error.reason === "run" && !claimLost) {
              const { runId: supersededRun, generation } = command;
              await owned(function* (q) {
                const at = now();
                yield* endLostRunnerWorkSteps(q, supersededRun, generation, at, false);
                if ((yield* getRunSteps(q, supersededRun))?.status === "active")
                  yield* markRunSteps(q, supersededRun, "lost", at);
              });
            }
            throw error;
          }
          if (claimLost) throw ownershipLost;
          retrying = error instanceof RetryableRunnerError;
          if (!(error instanceof Error) || error.message !== "cancelled" || !signal.aborted) {
            throw error;
          }
          journalCaught(
            error,
            "runner-backend.forItem.scopeTask",
            itemId,
            "cancellation may interrupt work",
          );
          return {
            role: input.role,
            stopReason: "cancelled",
            timedOut: false,
            cancelled: true,
            authRequired: false,
            agentExited: true,
            transcriptPath: transcript,
          };
        } finally {
          if (starting) await phaseStep(starting.end);
          try {
            // A Paws restart leaves implementer work and response tasks running on the runner, and
            // a verifying item's Closeout review or check run; the startup resume or re-verify
            // reattaches to them.
            const state = (await store.run((q) => getWorkItemSteps(q, itemId)))?.state;
            const detached =
              claimLost ||
              (signal.reason instanceof PawsShutdown &&
                command !== undefined &&
                (closeoutWork
                  ? state === "verifying"
                  : ((command.type === "run" && command.checkpoint !== false) ||
                      command.type === "task") &&
                    state === "running"));
            if (!detached)
              await phaseStep(async () => {
                await restoring.end();
                await turning?.end();
              });
            if (!detached)
              try {
                if (command?.type === "run")
                  await releaseTestPermit(ownedStore, command.runId, now());
                if (command && !(questionError instanceof StaleQuestionOwner))
                  await endAgentWait(
                    ownedStore,
                    { itemId, runId: command.runId, generation: command.generation },
                    mono(),
                    now(),
                  );
              } catch (error) {
                journalCaught(error, "runner-backend.cleanup.agentWait", itemId);
              }
            // A stop Paws asked for keeps the turn's work: the runner publishes it as a WIP commit
            // first, and the next turn starts from it.
            try {
              if (
                command?.type === "run" &&
                command.checkpoint !== false &&
                !detached &&
                !claimLost &&
                ((questionError !== undefined && !(questionError instanceof StaleQuestionOwner)) ||
                  timedOut ||
                  (signal.aborted &&
                    (!(signal.reason instanceof PawsShutdown) ||
                      (asked && (await waitsOnQuestion(store, command.runId))))))
              )
                await checkpointBeforeStop(command.runId, ownedStore);
            } catch (error) {
              journalCaught(error, "runner-backend.cleanup.checkpoint", itemId);
            }
            if (command && !detached && !claimLost) {
              try {
                const issuedAt = now();
                const cancelled = command;
                await owned((q) =>
                  work.enqueueSteps(q, {
                    id: randomUUID(),
                    runnerId: selected.id,
                    workspaceId: selected.workspaceId,
                    issuedAt,
                    expiresAt: issuedAt + 60_000,
                    type: "cancel",
                    runId: cancelled.runId,
                    generation: cancelled.generation,
                  }),
                );
              } catch (caughtError4) {
                journalCaught(caughtError4, "runner-backend.forItem.now", itemId);
              }
            }
            controller.abort();
            try {
              await question;
            } catch (error) {
              journalCaught(error, "runner-backend.cleanup.question", itemId);
            }
            input.signal?.removeEventListener("abort", abort);
            if (retrying && !detached && !claimLost && !input.signal?.aborted)
              await cancelItem(itemId, input.signal, ownedStore);
          } finally {
            await releaseClaim();
          }
        }
      };
      return async (input: RunAgentOptions) => {
        const runId = (await store.run((q) => getWorkItemSteps(q, itemId)))?.currentRunId;
        if (runId && readers.has(runId)) throw new RunnerCapacityWait([]);
        if (runId) readers.add(runId);
        try {
          const move: HandoverMove = {};
          const interruption = { retried: false, unidentified: [] as string[] };
          if (input.checksCommand)
            return await attempt(input, [], undefined, () => {}, move, interruption, undefined);
          const moving: FailoverAttempt = async (next, excluded, limit, placed, recovery) => {
            try {
              return await attempt(next, excluded, limit, placed, move, interruption, recovery);
            } catch (error) {
              if (error instanceof RunnerTurnTimedOut && !next.signal?.aborted) {
                const outcome = await reachTimeLimit(store, itemId, mono(), now());
                if (outcome.capped || outcome.stopAgent) throw new RemoteRunTimedOut();
              }
              throw error;
            }
          };
          const callId = failoverCallId(input);
          const ledger: FailoverLedger | undefined = runId
            ? {
                load: (policyKey) =>
                  store.run((q) => fallbackHistorySteps(q, runId, callId, policyKey)),
                record: async (entry) => {
                  await store.transaction((q) =>
                    recordFallbackAttemptSteps(q, { ...entry, runId, callId, now: now() }),
                  );
                },
                finish: () => store.run((q) => closeFallbackAttemptsSteps(q, runId, callId, now())),
              }
            : undefined;
          return await runWithFailover(
            input,
            moving,
            async () => {},
            usageLimitWait(
              { store, now, mono, interval },
              async () => {
                const current = (await store.run((q) => getWorkItemSteps(q, itemId)))?.currentRunId;
                return current ? { itemId, runId: current } : null;
              },
              input,
            ),
            ledger,
          );
        } finally {
          if (runId) readers.delete(runId);
          toldLost.delete(itemId);
        }
      };
    },
  };
}

export type StoredCheckpoint = {
  repository: string;
  candidateSha: string;
  baseSha: string;
  /** Pushes the bundle to `ref`; false when its stored bytes fail verification. */
  publish(ref: string, expected: string | null, beforePush: () => Promise<void>): Promise<boolean>;
};
export { createRemoteSessionAgentRunner } from "./helpers";
export type { ConversationTurns } from "./conversation";
export { createConsultations, type ConsultOutcome, type ConsultRequest } from "./consult";
export {
  createSlackReplies,
  SLACK_REPLY_ATTEMPTS,
  SLACK_REPLY_TEXT_LIMIT,
  type SlackReplies,
  type SlackReplyOutcome,
  type SlackReplyRequest,
} from "./slack-reply";

export function createConversationTurns(options: {
  store: Db;
  helpers: RunnerHelpers;
  now?: () => number;
}) {
  return conversationTurns({ ...options, holder: sessionHolderSteps });
}

export { fastForwardToBranchTip, fetchRunnerCandidate, restartCandidateFrom } from "./candidate";
export { recordRunnerCheckpoint } from "./checkpoint";
export {
  ensureStartOnRemote,
  ensureStoredStartOnGitHub,
  RemoteStartUnverified,
  storedCheckpointStart,
  type GitHubCommits,
} from "./start-commit";

export { remoteCommandsGoneSteps } from "./released";
export { storedSessionMoveSteps } from "./session-restore";

export { createRemoteCheckpoint } from "./checkpoint";

export { createRemoteHandover, type RunnerHandoverOutcome } from "./handover";

const HANDOVER_FAILURE_STEP = {
  commit: "commit its work in progress",
  snapshot: "save its agent session",
  publication: "publish its work in progress and session",
} as const;

/** A run's handover within one failover call: the runner it left, and whether Linear heard why it waits. */
type HandoverMove = { from?: string; repository?: string; waiting?: boolean; exclude?: string[] };

function journalStaleQuestion(error: StaleQuestionOwner, runId: string) {
  journal(
    `Question owner is stale item=${error.owner.itemId} run=${runId} comparison=${error.reason} owner=${JSON.stringify(error.owner)}`,
  );
}

/**
 * Whether the run still waits on a question it asked. A question asked outside the question
 * store, as in a fake, counts as waiting; a stored one counts until it is answered or cancelled.
 */
function waitsOnQuestion(store: Db, runId: string): Promise<boolean> {
  return store.run((q) => runWaitsOnQuestionSteps(q, runId));
}

/** Why no runner can take a handed-over run yet. */
function handoverWaitReason(
  move: HandoverMove,
  rejected: readonly PlacementRefusal[],
  error: unknown,
  agent: string | undefined,
): string {
  const codes = rejected
    .filter((refusal) => refusal.runnerId !== move.from)
    .map((refusal) => refusal.code);
  const message = error instanceof Error ? error.message : "";
  return /repository is outside workspace access/.test(message) && move.repository
    ? `No other runner allows ${move.repository}.`
    : codes.includes("no_free_capacity")
      ? "Every other runner is busy."
      : codes.some((code) => code === "not_signed_in" || code === "auth_expired")
        ? `Sign in to ${agent ? agentName(agent) : "the agent"} on another runner.`
        : codes.length === 0 || codes.every((code) => code === "offline" || code === "paused")
          ? "No other runner is online."
          : "No other runner can take this work.";
}

/** The wait reason as Linear hears it, posted once while the run waits. */
async function handoverWaitNotice(store: Db, move: HandoverMove, why: string): Promise<string> {
  const from = move.from
    ? ((await store.run((q) => runnerNameSteps(q, move.from!))) ?? move.from)
    : "its runner";
  return `Waiting to move this session from ${from}: ${why} Paws moves it as soon as a runner fits.\n`;
}

export { UsageLimitPause } from "./failover";
export { createFindingGroupHelper } from "./finding-groups";

async function hiddenCheckpoint(
  mirror: string,
  branch: string,
  remoteUrl: string,
  networkGit: (args: string[]) => Promise<string>,
): Promise<string | null> {
  const ref = `refs/paws/fetched-checkpoints/${randomUUID()}`;
  try {
    try {
      await networkGit([
        "-C",
        mirror,
        "fetch",
        "--no-tags",
        "--no-write-fetch-head",
        "--",
        remoteUrl,
        `+${checkpointRef(branch)}:${ref}`,
      ]);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/couldn't find remote ref/i.test(message))
        throw new CheckpointLookupFailed(branch, { cause: error });
      journalCaught(
        error,
        "runner-backend.hiddenCheckpoint",
        null,
        "the branch saved no checkpoint",
      );
      return null;
    }
    return await git([
      "--git-dir",
      mirror,
      "rev-parse",
      "--verify",
      "--quiet",
      `${ref}^{commit}`,
    ]).then(
      (sha) => sha.trim() || null,
      () => null,
    );
  } finally {
    await git(["--git-dir", mirror, "update-ref", "-d", ref]).catch(() => undefined);
  }
}
export { syncSteps } from "./sync-steps";

const TOOL_ANSWER_SERIALIZED_LIMIT = 65_000;

function toolAnswerText(text: string): string {
  let bytes = 0;
  let serialized = 0;
  let end = 0;
  for (const character of text) {
    bytes += Buffer.byteLength(character);
    serialized += JSON.stringify(character).length - 2;
    if (bytes > HOST_TOOL_LIMITS.answerBytes || serialized > TOOL_ANSWER_SERIALIZED_LIMIT) break;
    end += character.length;
  }
  return end === text.length ? text : text.slice(0, end);
}
export {
  createRepositorySummaries,
  repositorySummaryAllowedSteps,
  type RepositorySummaries,
} from "./repository-summary";
export {
  PUBLICATION_RECOVERY_JOB,
  publicationRecoveryHandler,
  type PublishReceipt,
  type RunScope,
} from "./publication-recovery";

function routeFields(
  route: NonNullable<RunAgentOptions["closeoutRoute"]>,
): NonNullable<RunAgentOptions["closeoutRoute"]> {
  return {
    name: route.name,
    paths: [...route.paths],
    maxFiles: route.maxFiles,
    maxLines: route.maxLines,
    highRiskGlobs: [...route.highRiskGlobs],
  };
}
