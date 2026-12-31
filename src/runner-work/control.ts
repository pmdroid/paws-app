import { networkFor, isPrivateAddress } from "../network";
import {
  workAdmissionSteps,
  currentWorkAdmissionSteps,
  runnerAccountRouteSteps,
} from "./admission";
import { providerCredentialSteps } from "./provider-credential";
import { resolveProviderLaunch, type ProviderPilot } from "./provider";
import { isOwnAgent, type AgentWithSignIns } from "../plugins";
import { expireSignInSteps, runnerSignIn } from "../agent-auth";
import { setTimeout as delay } from "node:timers/promises";
import type { z } from "zod";
import { errorSummary, RunnerBlockedError, RunnerCapacityWait, repositoryIdOf } from "../core";
import { RunnerWorkFencedError } from "./failure";
import { blockingIssuesSteps } from "../intake";
import {
  agentFacts,
  agentAuthFailureSteps,
  answerExecutionSteps,
  lockExecutionSteps,
  openRunnerExecutionsSteps,
  queueExecutionEventSteps,
  runExecutionSteps,
  runHoldsItemSteps,
  recordPreviewSteps,
  activeAccountRunnerWorkSteps,
  extendStalledRunnerWorkSteps,
  acknowledgeRunnerCommandSteps,
  assignRunnerWorkSteps,
  applyWorkItemEventSteps,
  availableRunnerIdentitySteps,
  confirmRunnerWorkSteps,
  confirmRunnerWorkTeardownSteps,
  deleteRunnerWorkGrantsSteps,
  deliverableRunnerCommandsSteps,
  emitJobReady,
  endRunnerWorkSteps,
  extendRunnerWorkLeaseSteps,
  finishRunnerWorkSteps,
  reactivateIdleDrainedRunnerSteps,
  boundRepositoryAllowedSteps,
  getLinearSessionAccessSteps,
  workStartSteps,
  getRunSteps,
  getWorkItemRepositorySteps,
  getWorkItemSteps,
  insertRunnerCommandSteps,
  issueVmItemAgentsSteps,
  parkRunnerTurnWaitSteps,
  wakeRunnerTurnWaitSteps,
  insertRunnerEventSteps,
  insertRunnerWorkGrantSteps,
  lastInstanceHeartbeatSteps,
  lockWorkRelationsSteps,
  loseRunnerWorkSteps,
  nextRoutineHealthCommandSteps,
  noteRunnerLiveReportSteps,
  noteRunnerSeenSteps,
  noteRunnerTerminationsSteps,
  recordRunnerSignInsSteps,
  openRunnerAssignmentsSteps,
  recordCommandAccountSteps,
  providerAccountSteps,
  getRunProfileSteps,
  recordRunnerAccountCapabilitySteps,
  recordRunnerAgentsSteps,
  recordRunnerConversationsSteps,
  recordRunnerHostStatusSteps,
  recordRunnerRuntimesSteps,
  creatingIssueVmAgentListSteps,
  runnerAgentCurrentVersionSteps,
  runnerCancelPendingSteps,
  savesFinalCheckpointSteps,
  runnerCommandAcknowledgedBySteps,
  runnerCommandAuthorityUntilSteps,
  runnerCommandEnvelopeSteps,
  runnerCommandKindSteps,
  runnerFinishedRunsSteps,
  runnerHasCapacitySteps,
  runnerSlotsHeldBetweenCommandsSteps,
  runnerLeaseCutoff,
  runnerLeaseLive,
  runnerResultForCommandSteps,
  runnerStandingSteps,
  runnerWorkAssignmentSteps,
  runnerWorkGrantValidSteps,
  runnerWorkStillReportedSteps,
  runTeardownOwnerSteps,
  setRunnerWorkLastSequenceSteps,
  storedRunnerEventSteps,
  wakeRunnerSlotWaitsSteps,
  workspaceSessionRepositoryAllowedSteps,
  type Db,
  type Q,
  type Steps,
  type WorkItemRecord,
  type RunnerAssignment as Assignment,
  type RunnerHostSample,
  getAgentAccountSteps,
  runnerSignInsOnDiskSteps,
  latestModelCatalogRowSteps,
  applyRunnerCloseoutStepSteps,
  lockRunExecutionSteps,
  lockOpenTurnSteps,
  endTurnSteps,
  endStoppedTurnSteps,
  recordTurnCheckpointSteps,
  sendTurnSteps,
} from "../db";
import { agentCredentialAuth, readAgentCredentialSteps } from "../credentials";
import { journal, journalCaught } from "../journal";
import {
  externalProvider,
  executionAuthorityUntil,
  RUNNER_LEASE_GRACE_MS,
  isLeasedRunnerCommand,
  RUNNER_LEASE_MS,
  RUNNER_LIVE_GRACE_MS,
  RUNNER_OFFLINE_BUDGET_MS,
  PROVIDER_ACCESS_FILE,
  RunnerCommandSchema,
  RunnerEventSchema,
  type RunnerEvent,
  canonicalJson,
  runnerCommandEnvelope,
  savedRunnerCommand,
  type RunnerCommand,
  type RunnerAccount,
  type RunnerAccountCapability,
  type RunnerSignIns,
  type RunnerAgentCredentialFiles,
  type RunnerInstalledAgent,
  type RunnerInstalledRuntime,
  RunnerAgentCredentialSchema,
  type RunnerAgentCredential,
  type RunnerCommandEnvelope,
  withoutJournalTime,
  ProviderSignInRefused,
  ProviderRefreshUnavailable,
  RUNNER_CREDENTIAL_REFRESH_PROVIDER_MS,
  type RunnerCredentialRefreshRequestSchema,
  catalogModelId,
  RunnerHealthResultSchema,
  runnerCommandAccount,
  RUNNER_CHECKPOINT_LIMIT_MS,
  wakesRunnerTurn,
} from "../runner-protocol";
import { workspaceSecret, workspaceTokenHash } from "../workspace";
import { findOpenQuestionSteps } from "../questions";
import {
  deliverRepositoryCommands,
  repositoryCommandDeliveredToSteps,
} from "../runner-repository-commands";
import {
  openRunnerEventSteps,
  payloadSha256,
  sealRunnerEvent,
  type StoredRunnerEvent,
} from "./events";

// Why: The agents of a runner ask again this long before their access ends, the same time at which Paws renews it.
const SIGN_IN_RENEWAL_MS = 600_000;

function signInLasts(signIn: { expiresAt: number | null }, now: number, margin = 60_000) {
  return signIn.expiresAt === null || signIn.expiresAt > now + margin;
}

/* Security: The runner refuses this key for any other provider and for a turn without a route. */
function routedKeyFiles(files: RunnerAgentCredentialFiles, provider: string) {
  const [file] = files;
  if (files.length !== 1 || !file || agentCredentialAuth(files) !== "api_key")
    throw new RunnerWorkFencedError();
  const value = JSON.parse(Buffer.from(file.data, "base64").toString()) as object;
  const data = Buffer.from(JSON.stringify({ ...value, provider })).toString("base64");
  return [{ path: file.path, data }];
}

function deliveredSignIn(
  ownAgents: readonly AgentWithSignIns[],
  stored: { agent: string; blob: string },
  method: string | null | undefined,
  account: RunnerAccount | undefined,
) {
  const signIn = runnerSignIn(ownAgents, stored.agent, stored.blob, method);
  const route = account?.route;
  return route ? { ...signIn, files: routedKeyFiles(signIn.files, route.provider) } : signIn;
}

export { RunnerEventSchema, type RunnerEvent } from "../runner-protocol";
type WorkCommand = Extract<RunnerCommand, { type: "run" | "checks" | "review" }>;

export class RunnerTeardownPending extends Error {
  override readonly name = "RunnerTeardownPending";
  constructor(readonly runnerIds: readonly string[]) {
    super(`Runner cancellation cleanup on ${runnerIds.join(", ")} is not confirmed yet`);
  }
}

const UNDELIVERED_SIGN_IN_EVERY_MS = 60 * 60_000;

export const STOP_CHECKPOINT_WINDOW_MS = RUNNER_CHECKPOINT_LIMIT_MS + 30_000;

export function createRunnerWork(options: {
  providerPilot?: ProviderPilot;
  /* Invariant: Only Paws renews a sign-in. It does so shortly before the access ends, and at most once at a time. */
  renewSignIn?: (accountId: string) => Promise<unknown>;
  /* Why: Paws' own agents. Work on a sign-in of an agent that isn't here waits. */
  agents?: readonly AgentWithSignIns[];
  store: Db;
  eventKey: Buffer;
  secretsDir?: string;
  onFirstHeartbeat?: (runnerId: string) => Promise<void>;
  onAgentsInstalled?: (runnerId: string) => Promise<void>;
  now?: () => number;
}) {
  const { store, eventKey } = options;
  const ownAgents = options.agents ?? [];
  const now = options.now ?? Date.now;
  const undeliveredSignInAt = new Map<string, number>();
  function* reactivateIdleSteps(q: Q, runnerId: string | undefined) {
    if (runnerId === undefined) return null;
    return (yield* reactivateIdleDrainedRunnerSteps(q, runnerId, now())) ? runnerId : null;
  }
  function reactivatedRunner(db: Db, runnerId: string) {
    journal(`runner reactivated reason=idle_after_out_of_memory runner=${runnerId}`);
    emitJobReady(db);
  }
  function* runnerSteps(q: Q, id: string, lock = false) {
    const row = yield* availableRunnerIdentitySteps(q, id, lock);
    if (!row) throw new Error("Runner identity is unavailable.");
    return row;
  }
  function* activeTaskSteps(
    q: Q,
    runId: string,
    allowPendingQuestion = false,
    allowQueued = false,
    executionId?: string,
    retryAfterAnswer = true,
  ): Steps<{
    item: WorkItemRecord;
    sessionId: string | null;
    startedIn: string | null;
    startedBy: string | null;
  }> {
    const run = yield* getRunSteps(q, runId);
    const item = run ? yield* getWorkItemSteps(q, run.itemId) : null;
    const workId = executionId ?? (yield* runExecutionSteps(q, runId));
    const checkpointing =
      item !== null && (yield* savesFinalCheckpointSteps(q, item, runId, now()));
    if (
      !item ||
      !(yield* runHoldsItemSteps(q, item, runId, workId)) ||
      (!checkpointing &&
        (!["provisioning", "active"].includes(run!.status) ||
          item.cancelRequested ||
          (!(allowQueued && item.state === "queued") &&
            !["running", "verifying", "awaiting_input"].includes(item.state))))
    )
      throw new Error("Run is no longer active.");
    const sessionId = item.sessionKey;
    const start = sessionId ? null : yield* workStartSteps(q, item.id);
    const startedIn = start?.startedAt != null ? start.workspaceId : null;
    if (
      startedIn === null &&
      (!sessionId || (yield* getLinearSessionAccessSteps(q, sessionId)) !== "allowed")
    )
      throw new Error("Linear task access is unavailable.");
    if (item.state === "awaiting_input" && !allowPendingQuestion && !checkpointing) {
      const question = yield* findOpenQuestionSteps(q, item.sessionId);
      const asking = workId === null ? runId : item.currentRunId;
      if (question?.itemId !== item.id || question.runId !== asking) {
        if (retryAfterAnswer)
          return yield* activeTaskSteps(
            q,
            runId,
            allowPendingQuestion,
            allowQueued,
            executionId,
            false,
          );
        throw new Error("Run has no matching open question.");
      }
    }
    return { item, sessionId, startedIn, startedBy: start?.startedBy ?? null };
  }
  function* taskSteps(
    q: Q,
    runId: string,
    workspaceId: string,
    allowPendingQuestion = false,
    allowQueued = false,
    executionId?: string,
  ) {
    const { item, sessionId, startedIn } = yield* activeTaskSteps(
      q,
      runId,
      allowPendingQuestion,
      allowQueued,
      executionId,
    );
    const repository = yield* getWorkItemRepositorySteps(q, item.id);
    if (!repository) throw new Error("Run repository is not bound.");
    if (
      sessionId === null
        ? startedIn !== workspaceId ||
          !(yield* boundRepositoryAllowedSteps(q, workspaceId, repository))
        : !(yield* workspaceSessionRepositoryAllowedSteps(
            q,
            workspaceId,
            sessionId,
            repositoryIdOf(repository),
          ))
    )
      throw new Error("Run is outside the runner workspace repository access.");
    return { item, repository };
  }
  function* liveSteps(
    q: Q,
    runnerId: string,
    runId: string,
    generation: number,
    at: number,
    allowPendingQuestion = false,
    settled = false,
    reported?: boolean,
  ): Steps<Assignment> {
    const identity = yield* runnerSteps(q, runnerId);
    const work = yield* runnerWorkAssignmentSteps(q, runId);
    const lapsed = work !== null && work.leaseUntil <= at && !settled;
    if (
      !work ||
      work.runnerId !== runnerId ||
      work.workspaceId !== identity.workspaceId ||
      work.generation !== generation ||
      work.runnerFence !== identity.fence ||
      work.endedAt !== null ||
      (lapsed &&
        (work.leaseUntil + RUNNER_LEASE_GRACE_MS <= at ||
          (!(reported ?? (yield* runnerWorkStillReportedSteps(q, runnerId, runId))) &&
            !(yield* runnerHasCapacitySteps(q, runnerId, at, runId)))))
    )
      throw new RunnerWorkFencedError("Runner work is fenced or its lease expired.");
    const command = yield* workCommandSteps(q, work);
    if (command.expiresAt <= at && !settled)
      throw new RunnerWorkFencedError("Runner command expired.");
    const current = yield* taskSteps(q, runId, work.workspaceId, allowPendingQuestion);
    if (
      current.item.id !== command.itemId ||
      repositoryIdOf(current.repository) !== command.repository.id
    )
      throw new Error("Run repository binding changed.");
    return work;
  }
  function* renewSteps(
    q: Q,
    work: Assignment,
    at: number,
    credit?: { offlineBudgetMs: number; aliveAt: number },
  ) {
    const expiresAt = (yield* workCommandSteps(q, work)).expiresAt;
    const leaseUntil = Math.min(expiresAt, at + RUNNER_LEASE_MS);
    const authorityUntil = credit
      ? executionAuthorityUntil({
          renewedAt: at,
          leaseUntil,
          expiresAt,
          aliveAt: credit.aliveAt,
          budgetMs: credit.offlineBudgetMs,
        })
      : leaseUntil + RUNNER_LEASE_GRACE_MS;
    yield* extendRunnerWorkLeaseSteps(
      q,
      work.runId,
      Math.max(leaseUntil, authorityUntil - RUNNER_LEASE_GRACE_MS),
    );
    return leaseUntil;
  }
  function* acceptedSteps(q: Q, work: Assignment) {
    return (yield* runnerResultForCommandSteps(q, work, work.commandId)) !== null;
  }
  function* workCommandSteps(q: Q, work: Assignment): Steps<WorkCommand> {
    const stored = yield* runnerCommandEnvelopeSteps(q, work.commandId);
    if (stored === null) throw new Error("Run command is unavailable.");
    const command = RunnerCommandSchema.parse(savedRunnerCommand(stored));
    if (
      (command.type !== "run" && command.type !== "checks" && command.type !== "review") ||
      command.runId !== work.runId ||
      command.runnerId !== work.runnerId ||
      command.workspaceId !== work.workspaceId ||
      command.generation !== work.generation
    )
      throw new Error("Run command binding changed.");
    return { ...command, expiresAt: yield* runnerCommandAuthorityUntilSteps(q, work.commandId) };
  }
  function* authorizedSteps(
    q: Q,
    input: {
      runnerId: string;
      runId: string;
      generation: number;
      token: string;
    },
    allowPendingQuestion = false,
  ): Steps<Assignment> {
    const at = now();
    const work = yield* liveSteps(
      q,
      input.runnerId,
      input.runId,
      input.generation,
      at,
      allowPendingQuestion,
    );
    if (
      !(yield* runnerWorkGrantValidSteps(
        q,
        {
          tokenHash: workspaceTokenHash(input.token),
          runId: input.runId,
          generation: input.generation,
        },
        at,
      ))
    )
      throw new Error("Run grant is invalid or expired.");
    return work;
  }
  function* providerSteps(
    q: Q,
    command: Extract<RunnerCommand, { type: "run" }>,
    recordAt?: number,
    delivered = false,
  ) {
    if (options.secretsDir && !options.providerPilot?.credentials)
      throw new RunnerWorkFencedError("This plugin needs a newer runner.");
    const standing = yield* runnerStandingSteps(q, command.runnerId);
    if (!standing?.lastSeenAt || standing.lastSeenAt < now() - RUNNER_LIVE_GRACE_MS)
      throw new Error("Provider runner is offline.");
    const snapshot = yield* getRunProfileSteps(q, command.runId);
    const reference = resolveProviderLaunch(options.providerPilot, command, snapshot, delivered);
    // Invariant: Any version will do, because a VM keeps the one it was made with.
    if (
      !delivered &&
      reference.runnerIntegrationId === "plugin" &&
      (yield* runnerAgentCurrentVersionSteps(q, command.runnerId, reference.providerId)) === null
    )
      throw new Error("Waiting for the runner to install the plugin program.");
    yield* providerAccountSteps(q, { ...command, provider: reference }, recordAt, delivered);
    return reference;
  }
  // Why: A turn or a review names an agent that its item uses. Only a check or a probe can name another one.
  function* itemUsesAgentSteps(q: Q, runnerId: string, kind: string | null, agent?: string) {
    if (!agent || (kind !== "probe" && kind !== "login_check")) return true;
    return (yield* issueVmItemAgentsSteps(q, runnerId))?.has(agent) ?? true;
  }
  function* queueSteps(q: Q, command: RunnerCommand) {
    const agent = runnerCommandAccount(command)?.agent;
    if (!(yield* itemUsesAgentSteps(q, command.runnerId, command.type, agent)))
      throw new RunnerWorkFencedError("The issue of this VM doesn't use this agent.");
    if (command.type === "run") {
      if (!isOwnAgent(command.profile.agent))
        command.provider = yield* providerSteps(q, command, now());
      else if (options.providerPilot || q.agentProviders || command.resumeSessionId) {
        const snapshot = (yield* getRunProfileSteps(q, command.runId)) as {
          profiles?: { implementer?: { agent?: string } };
        } | null;
        const saved = snapshot?.profiles?.implementer?.agent;
        if (saved && !isOwnAgent(saved))
          throw new Error("Cannot convert a provider attempt to a legacy agent.");
      }
    }
    const envelope = runnerCommandEnvelope(command);
    if (!externalProvider(command))
      yield* q.transaction((savepoint) => recordCommandAccountSteps(savepoint, command, now()));
    const admission = yield* workAdmissionSteps(q, command);
    if (admission === null)
      throw new RunnerWorkFencedError("The selected coding agent or sign-in changed.");
    yield* insertRunnerCommandSteps(q, {
      id: command.id,
      runnerId: command.runnerId,
      runId: "runId" in command ? command.runId : null,
      generation: "generation" in command ? command.generation : null,
      kind: command.type === "checks" ? "check" : command.type,
      // Invariant: The control plane stores the pin beside the payload and never sends it.
      envelope: admission ? { ...envelope, admission } : envelope,
      expiresAt: command.expiresAt,
    });
    return envelope;
  }
  /* Invariant: The item before the runner. A stop locks the item and then sends the runner a command. */
  function* lockForWorkSteps(
    q: Q,
    { workspaceId, itemId, runnerId }: Pick<WorkCommand, "workspaceId" | "itemId" | "runnerId">,
  ) {
    yield* lockWorkRelationsSteps(q, workspaceId);
    yield* getWorkItemSteps(q, itemId, true);
    return yield* runnerSteps(q, runnerId, true);
  }
  function* assignSteps(
    q: Q,
    input: WorkCommand,
    startQueued = false,
    beforeDispatch?: (q: Q) => Steps<void>,
    deadline?: number,
    executionId?: string,
  ) {
    const command = RunnerCommandSchema.parse(input);
    if (command.type !== "run" && command.type !== "checks" && command.type !== "review")
      throw new Error("Work command is required.");
    const accepting = yield* lockForWorkSteps(q, command);
    const at = now();
    if (
      accepting.status !== "active" ||
      accepting.workspaceId !== command.workspaceId ||
      command.issuedAt > at ||
      command.expiresAt <= at
    )
      throw new Error("Runner is not accepting this assignment.");
    // Why: An execution works for the run that asked, so that run's own hold on the slot is not in its way.
    const holder = executionId
      ? (yield* getWorkItemSteps(q, command.itemId))?.currentRunId
      : command.runId;
    const held =
      command.type === "checks" || executionId
        ? yield* runnerSlotsHeldBetweenCommandsSteps(q, command.runnerId, at, holder ?? undefined)
        : 0;
    if (!(yield* runnerHasCapacitySteps(q, command.runnerId, at, command.runId, held))) {
      if (yield* runnerCancelPendingSteps(q, command.runnerId))
        throw new RunnerTeardownPending([command.runnerId]);
      if (command.type === "checks" || executionId)
        throw new RunnerCapacityWait([command.runnerId]);
      throw new Error("Runner is occupied by active work.");
    }
    const { item, repository } = yield* taskSteps(
      q,
      command.runId,
      command.workspaceId,
      false,
      startQueued,
      executionId,
    );
    if (item.id !== command.itemId || repositoryIdOf(repository) !== command.repository.id)
      throw new Error("Run assignment repository or task changed.");
    if (item.state === "queued" && (yield* blockingIssuesSteps(q, item.id)).length > 0)
      throw new RunnerBlockedError("Run waits for blockers.");
    const owner = yield* runTeardownOwnerSteps(q, command.runId);
    if (owner !== null) throw new RunnerTeardownPending([owner]);
    const previous = yield* runnerWorkAssignmentSteps(q, command.runId);
    if (
      command.generation !== (previous?.generation ?? 0) + 1 ||
      (previous?.endedAt === null &&
        ((yield* acceptedSteps(q, previous))
          ? previous.leaseUntil > at
          : runnerLeaseLive(previous.leaseUntil, at)) &&
        (yield* availableRunnerIdentitySteps(q, previous.runnerId))?.fence === previous.runnerFence)
    )
      throw new Error("Run assignment generation conflicts.");
    const leaseUntil = Math.min(command.expiresAt, at + RUNNER_LEASE_MS);
    const until = deadline ?? command.expiresAt - STOP_CHECKPOINT_WINDOW_MS;
    const execution =
      executionId ?? (command.type === "run" ? yield* sendTurnSteps(q, command, until, at) : null);
    const envelope = yield* queueSteps(q, command);
    yield* assignRunnerWorkSteps(q, {
      runId: command.runId,
      runnerId: command.runnerId,
      workspaceId: command.workspaceId,
      generation: command.generation,
      runnerFence: accepting.fence,
      commandId: command.id,
      ...(execution ? { executionId: execution } : {}),
      leaseUntil,
    });
    // Invariant: The item's own job takes the answer of a turn in, so that one also gets woken.
    if (!executionId)
      yield* parkRunnerTurnWaitSteps(q, {
        runId: command.runId,
        commandId: command.id,
        generation: command.generation,
        deadline: until,
        wakeAt: command.expiresAt,
        now: at,
      });
    yield* deleteRunnerWorkGrantsSteps(q, command.runId);
    if (beforeDispatch) yield* beforeDispatch(q);
    if (item.state === "queued")
      yield* applyWorkItemEventSteps(q, item.id, "dispatched", { now: at });
    return { envelope, leaseUntil };
  }
  function parseEnqueued(input: RunnerCommand) {
    const command = RunnerCommandSchema.parse(input);
    if (isLeasedRunnerCommand(command)) throw new Error("Use work assignment for run commands.");
    if (command.type === "helper") throw new Error("Use session assignment for helper commands.");
    if (command.type === "checkpoint") throw new Error("Stop the turn to save its work.");
    if (command.type === "rebase")
      throw new Error("Use enqueueRepositoryCommand for repository commands.");
    return command;
  }
  function* enqueuedSteps(q: Q, command: ReturnType<typeof parseEnqueued>) {
    const identity = yield* runnerSteps(q, command.runnerId);
    if (
      identity.workspaceId !== command.workspaceId ||
      command.issuedAt > now() ||
      command.expiresAt <= now()
    )
      throw new Error("Command scope or lifetime is invalid.");
    if (command.type === "cancel") {
      const turn = yield* lockOpenTurnSteps(q, command.runId);
      const work = yield* runnerWorkAssignmentSteps(q, command.runId);
      if (!work || work.runnerId !== command.runnerId || work.generation !== command.generation)
        throw new Error("Cancellation assignment changed.");
      yield* endRunnerWorkSteps(q, work.runId, work.generation, now());
      yield* deleteRunnerWorkGrantsSteps(q, work.runId);
      yield* endTurnSteps(q, turn, { cancelled: "Paws told the runner to stop." }, now());
    }
    if (command.type === "handover") {
      const work = yield* runnerWorkAssignmentSteps(q, command.runId);
      if (
        !work ||
        work.runnerId !== command.runnerId ||
        work.generation !== command.generation ||
        work.endedAt !== null ||
        (yield* workCommandSteps(q, work)).type !== "run"
      )
        throw new Error("Handover assignment changed.");
    }
    return yield* queueSteps(q, command);
  }
  function* currentSteps(q: Q, runId: string, generation: number) {
    const assigned = yield* runnerWorkAssignmentSteps(q, runId);
    if (!assigned) throw new RunnerWorkFencedError("Runner work is unavailable.");
    const current = yield* liveSteps(
      q,
      assigned.runnerId,
      runId,
      generation,
      now(),
      false,
      yield* acceptedSteps(q, assigned),
    );
    return { assignment: current, command: yield* workCommandSteps(q, current) };
  }
  function* authorizeSteps(
    q: Q,
    input: { runnerId: string; runId: string; generation: number; token: string },
  ) {
    const work = yield* authorizedSteps(q, input);
    const command = yield* workCommandSteps(q, work);
    return {
      command,
      branch: (yield* getWorkItemSteps(q, command.itemId))!.branchName,
    };
  }
  function openEventSteps(q: Q, row: StoredRunnerEvent): Steps<RunnerEvent> {
    return openRunnerEventSteps(q, eventKey, row);
  }
  async function pluginCredential(
    runnerId: string,
    accountId: string,
    commandId: string,
    afterVersion?: number,
    expected?: RunnerCommand,
  ) {
    const { providerPilot: pilot, secretsDir } = options;
    const delivery = pilot?.credentials;
    if (!pilot || !delivery || !secretsDir)
      throw new RunnerWorkFencedError("This plugin needs a newer runner.");
    const read = () =>
      store.transaction(function* (q) {
        const envelope = yield* runnerCommandEnvelopeSteps(q, commandId);
        if (!envelope) throw new RunnerWorkFencedError();
        const saved = savedRunnerCommand(envelope);
        if (expected !== undefined && canonicalJson(expected) !== canonicalJson(saved))
          throw new RunnerWorkFencedError();
        const command = RunnerCommandSchema.parse(saved);
        if (
          command.id !== commandId ||
          command.runnerId !== runnerId ||
          command.type !== "run" ||
          !command.provider ||
          !externalProvider(command) ||
          command.account?.accountId !== accountId ||
          !(yield* activeAccountRunnerWorkSteps(q, runnerId, accountId, now(), commandId))
        )
          throw new RunnerWorkFencedError();
        // Why: Only a runner that has the command asks for its sign-in without naming the payload.
        yield* providerSteps(q, command, undefined, expected === undefined);
        const stored = yield* readAgentCredentialSteps(q, secretsDir, accountId, true);
        if (
          !stored?.blob ||
          stored.agent !== command.provider.providerId ||
          (afterVersion !== undefined && afterVersion > stored.version)
        )
          throw new RunnerWorkFencedError();
        const { version, blob } = stored;
        const view = yield* providerCredentialSteps(q, pilot, command, { version, blob }, now());
        if (view.renew) return { state: "renew" as const, version };
        if (view.wait || (afterVersion === version && !view.reissue))
          return { state: "wait" as const };
        const data = Buffer.from(JSON.stringify(view.access)).toString("base64");
        const { files } = RunnerAgentCredentialSchema.required().parse({
          version,
          files: [{ path: PROVIDER_ACCESS_FILE, data }],
        });
        return { state: "ready" as const, version, files };
      });
    const first = await read();
    if (first.state !== "renew") return first;
    // Why: Only command preparation can wait for vendor I/O. Poll also carries unrelated work.
    if (expected !== undefined) return { state: "wait" as const };
    // Invariant: Agent auth alone renews a sign-in. Recheck the command and version after network I/O.
    let refreshed: boolean;
    try {
      const signal = AbortSignal.timeout(RUNNER_CREDENTIAL_REFRESH_PROVIDER_MS);
      const deadline = new Promise<never>((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
      );
      refreshed = await Promise.race([delivery.refresh(accountId, signal), deadline]);
    } catch {
      throw new ProviderRefreshUnavailable();
    }
    if (!refreshed)
      throw (await store.run((q) => agentAuthFailureSteps(q, accountId)))
        ? new ProviderSignInRefused()
        : new ProviderRefreshUnavailable();
    const next = await read();
    if (next.state === "renew" || (next.state === "ready" && next.version <= first.version))
      throw new ProviderRefreshUnavailable();
    return next;
  }
  async function renewSignIn(accountId: string) {
    try {
      const late = delay(RUNNER_CREDENTIAL_REFRESH_PROVIDER_MS, undefined, { ref: false });
      await Promise.race([options.renewSignIn?.(accountId), late]);
    } catch (error) {
      journalCaught(error, "runner-work.renew-sign-in", null);
    }
  }
  function* storedCommandSteps(q: Q, commandId: string) {
    const envelope = yield* runnerCommandEnvelopeSteps(q, commandId);
    return envelope ? RunnerCommandSchema.safeParse(savedRunnerCommand(envelope)).data : undefined;
  }
  async function ownCredential(
    runnerId: string,
    agent: string,
    { accountId, commandId, afterVersion }: z.infer<typeof RunnerCredentialRefreshRequestSchema>,
  ) {
    const { secretsDir } = options;
    if (!secretsDir) throw new RunnerWorkFencedError();
    const read = () =>
      store.transaction(function* (q) {
        yield* runnerSteps(q, runnerId);
        const kind = yield* runnerCommandKindSteps(q, commandId);
        if (!(yield* itemUsesAgentSteps(q, runnerId, kind, agent)))
          throw new RunnerWorkFencedError();
        const command = yield* storedCommandSteps(q, commandId);
        const route = yield* runnerAccountRouteSteps(q, accountId, command);
        const stored = yield* readAgentCredentialSteps(q, secretsDir, accountId, true);
        const at = now();
        if (
          route?.agent !== agent ||
          !stored?.blob ||
          stored.agent !== agent ||
          !(yield* activeAccountRunnerWorkSteps(q, runnerId, accountId, at, commandId)) ||
          (yield* runnerSignInsOnDiskSteps(q, runnerId))
        )
          throw new RunnerWorkFencedError();
        const { version } = stored;
        const signIn = deliveredSignIn(
          ownAgents,
          { agent, blob: stored.blob },
          route.method,
          command && runnerCommandAccount(command)?.account,
        );
        const lasts = signInLasts(signIn, at);
        if (lasts && (afterVersion === undefined || version > afterVersion))
          return { state: "ready" as const, version, files: signIn.files };
        if (!signIn.renewable) {
          if (lasts) return { state: "wait" as const };
          yield* expireSignInSteps(q, accountId, version);
          return { state: "refused" as const };
        }
        if (signInLasts(signIn, at, SIGN_IN_RENEWAL_MS)) return { state: "wait" as const };
        const refused = !lasts && (yield* agentAuthFailureSteps(q, accountId)) !== null;
        return { state: "renew" as const, refused };
      });
    let answer = await read();
    if (answer.state === "renew") {
      await renewSignIn(accountId);
      answer = await read();
    }
    if (answer.state === "refused" || (answer.state === "renew" && answer.refused))
      throw new ProviderSignInRefused();
    return answer.state === "renew" ? { state: "wait" as const } : answer;
  }
  const api = {
    identity(runnerId: string) {
      return store.run((q) => runnerSteps(q, runnerId));
    },
    identitySteps: runnerSteps,
    lockForWorkSteps,
    scope(runId: string, workspaceId: string, allowQueued = false) {
      return store.run((q) => taskSteps(q, runId, workspaceId, false, allowQueued));
    },
    scopeSteps(q: Q, runId: string, workspaceId: string, allowQueued = false) {
      return taskSteps(q, runId, workspaceId, false, allowQueued);
    },
    currentAsync(runId: string, generation: number) {
      return store.run((q) => currentSteps(q, runId, generation));
    },
    currentSteps,
    assignSteps,
    assign(input: WorkCommand) {
      return store.transaction((q) => assignSteps(q, input));
    },
    async enqueue(input: RunnerCommand) {
      const command = parseEnqueued(input);
      return store.transaction((q) => enqueuedSteps(q, command));
    },
    enqueueSteps(q: Q, input: RunnerCommand) {
      return enqueuedSteps(q, parseEnqueued(input));
    },
    async commands(
      runnerId: string,
      supports: {
        providerLaunch?: boolean;
        closeoutStopLimits?: boolean;
        testRetries?: boolean;
        languages?: boolean;
      } = {},
    ): Promise<RunnerCommandEnvelope[]> {
      const result = await store.transaction(function* (q) {
        yield* runnerSteps(q, runnerId);
        const found: RunnerCommandEnvelope[] = [];
        const listedModels = new Map<string, Array<{ id: string; name: string }> | null>();
        const routine = yield* nextRoutineHealthCommandSteps(q, runnerId, now());
        let ordinal = 0;
        while (found.length < 16) {
          const rows = yield* deliverableRunnerCommandsSteps(q, {
            runnerId,
            now: now(),
            after: ordinal,
            leaseCutoff: runnerLeaseCutoff(now()),
          });
          for (const row of rows) {
            ordinal = row.ordinal;
            const payload = savedRunnerCommand(row.envelope) as RunnerCommand;
            if (
              (payload.type === "probe" || payload.type === "login_check") &&
              row.ordinal !== routine
            )
              continue;
            if (payload.type === "run" || payload.type === "checks" || payload.type === "review") {
              try {
                yield* liveSteps(q, runnerId, row.runId!, row.generation!, now());
                if (!(yield* currentWorkAdmissionSteps(q, payload, runnerId, now()))) continue;
              } catch (caughtError1) {
                journalCaught(caughtError1, "control.commands.live", null);
                continue;
              }
            }
            const profile = "profile" in payload ? payload.profile : undefined;
            const agent = profile?.agent ?? ("agent" in payload ? payload.agent : null);
            if (payload.type === "run" && payload.provider) {
              if (!supports.providerLaunch) continue;
              try {
                yield* providerSteps(q, payload);
              } catch (error) {
                journalCaught(error, "runner-work.provider-unavailable", payload.itemId);
                continue;
              }
            } else if (agent && !isOwnAgent(agent)) continue;
            let alias: string | undefined;
            const signedRoute = "account" in payload && payload.account?.route;
            const modelFamily = profile && agentFacts(q, profile.agent)?.modelFamily;
            if (modelFamily && profile.model && !signedRoute) {
              let models = listedModels.get(profile.agent);
              if (models === undefined) {
                const catalog = yield* latestModelCatalogRowSteps(q, runnerId, profile.agent);
                let parsed: unknown = null;
                try {
                  parsed = catalog && JSON.parse(catalog.resultJson);
                } catch (caught) {
                  journalCaught(caught, "control.commands.catalog", null);
                }
                models = RunnerHealthResultSchema.safeParse(parsed).data?.models ?? null;
                listedModels.set(profile.agent, models);
              }
              alias = models ? catalogModelId(profile.model, models, modelFamily) : undefined;
              if (alias === profile.model) alias = undefined;
            }
            if (profile && alias && "profile" in payload)
              payload.profile = { ...profile, model: alias };
            const omitStopLimits =
              payload.type === "run" && payload.closeoutStopLimits && !supports.closeoutStopLimits;
            const omitTestRetries =
              payload.type === "checks" && payload.testRetries && !supports.testRetries;
            // Why: Earlier runners reject unknown fields, including an empty language list.
            const omitLanguages = "languages" in payload && !supports.languages;
            if (alias || omitStopLimits || omitTestRetries || omitLanguages) {
              if (omitLanguages) delete payload.languages;
              if (omitTestRetries) delete payload.testRetries;
              if (omitStopLimits) delete payload.closeoutStopLimits;
              found.push(runnerCommandEnvelope(payload));
            } else {
              found.push({ payload });
            }
            if (found.length === 16) break;
          }
          if (rows.length < 64) break;
        }
        return found;
      });
      for (const command of await deliverRepositoryCommands(
        store,
        runnerId,
        now(),
        16 - result.length,
      ))
        result.push(runnerCommandEnvelope(command));
      return api.attachCredentials(runnerId, result);
    },
    async attachCredentials(
      runnerId: string,
      envelopes: RunnerCommandEnvelope[],
    ): Promise<RunnerCommandEnvelope[]> {
      const { secretsDir } = options;
      if (!secretsDir || envelopes.length === 0) return Promise.resolve(envelopes);
      const delivery = new Map<string, RunnerAgentCredential>();
      const waiting = new Set<string>();
      for (const { payload: command } of envelopes) {
        if (command.type !== "run" || !command.account || !externalProvider(command)) continue;
        const result = await pluginCredential(
          runnerId,
          command.account.accountId,
          command.id,
          undefined,
          command,
        ).catch(() => null);
        if (result?.state === "ready")
          delivery.set(command.id, { version: result.version, files: result.files });
        // Why: A bound integration renews expiring access during command preparation. Plugin programs require access up front.
        if (result?.state === "wait" && command.provider?.runnerIntegrationId !== "plugin")
          waiting.add(command.id);
      }
      const renewing = new Set<string>();
      const ready = await store.transaction(function* (q) {
        const onDisk = yield* runnerSignInsOnDiskSteps(q, runnerId);
        const sent: RunnerCommandEnvelope[] = [];
        for (const envelope of envelopes) {
          const command = envelope.payload;
          if (!(yield* currentWorkAdmissionSteps(q, command, runnerId, now()))) continue;
          if (command.type === "run" && command.provider) {
            const external = externalProvider(command);
            const credential = delivery.get(command.id);
            if (q.workspaceAgents) {
              if (external && !credential && !waiting.has(command.id)) continue;
              try {
                if (external) yield* providerSteps(q, command);
              } catch (error) {
                journalCaught(error, "runner-work.provider-changed", command.itemId);
                continue;
              }
            }
            if (external) {
              sent.push({ ...envelope, credential });
              continue;
            }
          }
          const named = runnerCommandAccount(command);
          if (named && onDisk) continue;
          if (!(yield* itemUsesAgentSteps(q, runnerId, command.type, named?.agent))) continue;
          const route =
            named && (yield* runnerAccountRouteSteps(q, named.account.accountId, command));
          if (named && route?.agent !== named.agent) continue;
          const stored = named
            ? yield* readAgentCredentialSteps(q, secretsDir, named.account.accountId)
            : null;
          if (!named || stored?.agent !== named.agent || stored.blob === null) {
            if (!q.workspaceAgents || !named || !("runId" in command)) sent.push(envelope);
            continue;
          }
          const { accountId } = named.account;
          let credential: RunnerAgentCredential;
          try {
            const signIn = deliveredSignIn(
              ownAgents,
              { agent: stored.agent, blob: stored.blob },
              route?.method,
              named.account,
            );
            if (!signInLasts(signIn, now())) {
              if (signIn.renewable) {
                renewing.add(accountId);
                continue;
              }
              yield* expireSignInSteps(q, accountId, stored.version);
              if (!("runId" in command)) sent.push(envelope);
              continue;
            }
            credential = RunnerAgentCredentialSchema.required().parse({
              version: stored.version,
              files: signIn.files,
            });
          } catch (error) {
            if (q.workspaceAgents && "runId" in command) continue;
            const last = undeliveredSignInAt.get(accountId);
            if (last === undefined || now() - last >= UNDELIVERED_SIGN_IN_EVERY_MS) {
              undeliveredSignInAt.set(accountId, now());
              journal(
                `runner ${runnerId} gets command ${command.id} without the sign-in of account ${accountId}: ${error instanceof Error ? error.name : "unreadable"}`,
              );
            }
            sent.push(envelope);
            continue;
          }
          sent.push({ ...envelope, credential });
        }
        return sent;
      });
      // Why: A poll also carries unrelated work, so it can't wait for the provider. The next one brings the held command.
      for (const accountId of renewing)
        void renewSignIn(accountId).catch((error: unknown) =>
          journalCaught(error, "runner-work.renew-sign-in", null),
        );
      return ready;
    },
    async refreshCredential(
      runnerId: string,
      input: z.infer<typeof RunnerCredentialRefreshRequestSchema>,
    ) {
      const { accountId, commandId, afterVersion } = input;
      const agent = await store.run(function* (q) {
        const runner = yield* runnerSteps(q, runnerId);
        return (yield* getAgentAccountSteps(q, runner.workspaceId, accountId)).agent;
      });
      return isOwnAgent(agent)
        ? ownCredential(runnerId, agent, input)
        : pluginCredential(runnerId, accountId, commandId, afterVersion);
    },
    async acknowledge(runnerId: string, commandId: string) {
      await store.run((q) => runnerSteps(q, runnerId));
      if (
        (await store.run((q) => acknowledgeRunnerCommandSteps(q, runnerId, commandId, now()))) !==
          1 &&
        !(await store.run((q) => repositoryCommandDeliveredToSteps(q, runnerId, commandId)))
      )
        throw new Error("Runner command is unknown.");
    },
    async heartbeat(
      runnerId: string,
      host: RunnerHostSample = {},
      runtimes?: readonly RunnerInstalledRuntime[],
      agents?: readonly RunnerInstalledAgent[],
      reported?: readonly { runId: string; generation: number; renew?: false }[],
      terminated?: readonly { runId: string; generation: number; commandId: string }[],
      liveAfter?: number,
      accounts?: RunnerAccountCapability,
      conversations?: number,
      signIns?: RunnerSignIns,
    ) {
      const running =
        reported && new Set(reported.map(({ runId, generation }) => `${runId}:${generation}`));
      const noRenew = new Set(
        reported
          ?.filter((run) => run.renew === false)
          .map((run) => `${run.runId}:${run.generation}`),
      );
      let woke = false;
      const reply = await store.transaction(function* (q) {
        yield* runnerSteps(q, runnerId);
        // Invariant: An execution is locked before its machine. One that was sent since then waits for the next report.
        const executions = new Set(yield* openRunnerExecutionsSteps(q, runnerId));
        for (const id of executions) yield* lockExecutionSteps(q, id);
        const aliveAt = yield* lastInstanceHeartbeatSteps(q);
        const offlineCredit =
          aliveAt !== null ? { offlineBudgetMs: RUNNER_OFFLINE_BUDGET_MS, aliveAt } : undefined;
        const at = now();
        const lastSeenAt = (yield* runnerStandingSteps(q, runnerId))?.lastSeenAt ?? null;
        const reconnected = (lastSeenAt ?? 0) <= at - 60_000;
        yield* recordRunnerConversationsSteps(q, runnerId, conversations);
        yield* noteRunnerSeenSteps(q, runnerId, at);
        const placementChanged =
          Object.values(host).some((value) => value !== undefined) &&
          (yield* recordRunnerHostStatusSteps(q, runnerId, host, at));
        if (runtimes) yield* recordRunnerRuntimesSteps(q, runnerId, runtimes, at);
        const known = ({ agent }: { agent: string }) => agentFacts(q, agent) !== undefined;
        if (accounts) accounts = { ...accounts, bindings: accounts.bindings.filter(known) };
        const agentsInstalled = agents
          ? yield* recordRunnerAgentsSteps(q, runnerId, agents.filter(known), at)
          : false;
        yield* recordRunnerAccountCapabilitySteps(q, runnerId, accounts, at);
        if ((reconnected || placementChanged) && (yield* wakeRunnerSlotWaitsSteps(q, runnerId, at)))
          woke = true;
        if (placementChanged) woke = true;
        // Invariant: A VM host and a VM that is ready get no list, and an answer without one changes nothing on the runner.
        const agentsList = agents && (yield* creatingIssueVmAgentListSteps(q, runnerId));
        /* Invariant: A receipt ACK and an expired command never confirm worker termination. Only
         * a generation/command-bound broker confirmation releases cleanup ownership.
         */
        for (const entry of terminated ?? [])
          yield* confirmRunnerWorkTeardownSteps(q, { ...entry, runnerId, at });
        const rows = yield* openRunnerAssignmentsSteps(q, runnerId);
        const leases: { runId: string; generation: number; expiresAt: number }[] = [];
        const fenced: { runId: string; generation: number }[] = [];
        const causal = running !== undefined && liveAfter !== undefined;
        const sampledAfter =
          running && liveAfter !== undefined ? Math.min(liveAfter, at) : at - RUNNER_LIVE_GRACE_MS;
        for (const row of rows) {
          const { executionId } = row;
          if (executionId && !executions.has(executionId)) continue;
          function* endExecutionSteps(failed: string) {
            if (executionId)
              woke =
                (yield* answerExecutionSteps(q, executionId, row.commandId, { failed }, at)) ===
                  "saved" || woke;
          }
          try {
            const settled = yield* acceptedSteps(q, row);
            const key = `${row.runId}:${row.generation}`;
            const named = running?.has(key);
            const observed =
              running !== undefined &&
              (yield* runnerCommandAcknowledgedBySteps(q, row.commandId, sampledAfter));
            yield* liveSteps(
              q,
              runnerId,
              row.runId,
              row.generation,
              at,
              true,
              settled,
              named || !causal || observed ? named : undefined,
            );
            if (named && !noRenew.has(key))
              yield* confirmRunnerWorkSteps(q, {
                runId: row.runId,
                generation: row.generation,
                at,
              });
            else if (!named && running && !settled && observed) {
              const gone = yield* loseRunnerWorkSteps(q, row.runId, row.generation, at);
              yield* deleteRunnerWorkGrantsSteps(q, row.runId);
              if (gone) yield* endExecutionSteps("The runner no longer has the command.");
              fenced.push({ runId: row.runId, generation: row.generation });
              continue;
            }
            if (row.leaseUntil + RUNNER_LEASE_GRACE_MS <= at) continue;
            leases.push({
              runId: row.runId,
              generation: row.generation,
              expiresAt: noRenew.has(key)
                ? row.leaseUntil
                : yield* renewSteps(q, row, at, offlineCredit),
            });
          } catch (caughtError2) {
            journalCaught(caughtError2, "control.heartbeat.live", null);
            yield* endRunnerWorkSteps(q, row.runId, row.generation, at);
            yield* deleteRunnerWorkGrantsSteps(q, row.runId);
            yield* endExecutionSteps(errorSummary(caughtError2));
            fenced.push({ runId: row.runId, generation: row.generation });
          }
        }
        /* Why: A run Paws already ended that the runner still names keeps its process alive
         * there, so a conversation blocked on its cleanup stays blocked until a report leaves it
         * out.
         */
        if (reported && terminated) yield* noteRunnerTerminationsSteps(q, runnerId, at);
        if (signIns) yield* recordRunnerSignInsSteps(q, runnerId, signIns.left, at);
        if (reported) {
          yield* noteRunnerLiveReportSteps(q, runnerId, at);
          for (const { runId, generation, renew } of reported)
            if (renew !== false)
              yield* confirmRunnerWorkSteps(q, { runId, generation, at, runnerId });
        }
        const finishedRuns = yield* runnerFinishedRunsSteps(q, runnerId);
        const reactivated = (yield* reactivateIdleSteps(q, runnerId)) !== null;
        return {
          reactivated,
          leases,
          fenced,
          ...(finishedRuns.length ? { finishedRuns } : {}),
          ...(liveAfter === undefined ? {} : { observedAt: at }),
          ...(terminated === undefined ? {} : { terminated: [...terminated] }),
          ...(offlineCredit === undefined ? {} : offlineCredit),
          ...(agentsList === undefined ? {} : { agents: agentsList }),
          firstHeartbeat: lastSeenAt === null,
          agentsInstalled,
        };
      });
      const { firstHeartbeat, agentsInstalled, reactivated, ...heartbeat } = reply;
      if (reactivated) reactivatedRunner(store, runnerId);
      else if (woke) emitJobReady(store);
      if (firstHeartbeat && accounts)
        await options.onFirstHeartbeat?.(runnerId).catch((error: unknown) => {
          journalCaught(error, "control.heartbeat.onFirstHeartbeat", null);
        });
      if (agentsInstalled)
        await options.onAgentsInstalled?.(runnerId).catch((error: unknown) => {
          journalCaught(error, "control.heartbeat.onAgentsInstalled", null);
        });
      return heartbeat;
    },
    issueGrant(input: { runnerId: string; runId: string; commandId: string; generation: number }) {
      return store.transaction(function* (q) {
        const work = yield* liveSteps(q, input.runnerId, input.runId, input.generation, now());
        if (work.commandId !== input.commandId) throw new Error("Run command changed.");
        if (work.lostAt != null) throw new RunnerWorkFencedError("Lost runner work is fenced.");
        const token = workspaceSecret();
        const leaseUntil =
          work.leaseUntil > now() ? work.leaseUntil : yield* renewSteps(q, work, now());
        const expiresAt = Math.min(leaseUntil, now() + 60_000);
        yield* deleteRunnerWorkGrantsSteps(q, input.runId, now());
        yield* insertRunnerWorkGrantSteps(q, {
          tokenHash: workspaceTokenHash(token),
          runId: input.runId,
          generation: input.generation,
          expiresAt,
        });
        return { token, expiresAt };
      });
    },
    async event(input: {
      runnerId: string;
      runId: string;
      generation: number;
      sequence: number;
      token: string;
      event: RunnerEvent;
    }) {
      const event = JSON.stringify(RunnerEventSchema.parse(withoutJournalTime(input.event)));
      if (!Number.isSafeInteger(input.sequence) || input.sequence < 1)
        throw new Error("Event sequence is invalid.");
      let woke = false;
      const step = input.event.type === "closeout" ? input.event.progress : null;
      const receipt = await store.transaction(function* (q) {
        const at = now();
        const key = {
          runId: input.runId,
          generation: input.generation,
          sequence: input.sequence,
        };
        const checkpoint = input.event.type === "checkpoint" ? input.event : null;
        const executionId =
          step || checkpoint ? yield* lockRunExecutionSteps(q, input.runId) : null;
        const saved = yield* storedRunnerEventSteps(q, key, key.sequence);
        const work = yield* authorizedSteps(q, input, saved !== null);
        const command = yield* workCommandSteps(q, work);
        if (saved) {
          if ((saved.payloadSha256 ?? payloadSha256(saved.payload)) !== payloadSha256(event))
            throw new Error("Event replay changed its payload.");
          return { duplicate: true };
        }
        if (input.sequence !== work.lastSequence + 1) throw new Error("Event sequence has a gap.");
        const sealed = sealRunnerEvent(eventKey, input, event);
        yield* insertRunnerEventSteps(q, key, sealed, at);
        const { event: came } = input;
        const answered =
          command.type !== "checks" &&
          (came.type === "tool" || (came.type === "progress" && came.preparation === undefined));
        if (answered) woke = yield* queueExecutionEventSteps(q, key, at);
        // Why: Nobody reads along while Closeout waits for an execution, so its steps are saved as they come.
        if (step && executionId && step.type !== "report")
          yield* applyRunnerCloseoutStepSteps(q, command.itemId, step.head, step, at);
        if (checkpoint && command.type === "run")
          yield* recordTurnCheckpointSteps(q, command, checkpoint, at);
        const preview =
          input.event.type === "preview"
            ? input.event
            : input.event.type === "question" && input.event.previewReview
              ? { type: "preview_review" as const, ...input.event.previewReview }
              : null;
        if (preview) {
          if (command.type !== "run" || !command.livePreview)
            throw new Error("No preview assigned.");
          if (
            preview.type === "preview_review" &&
            preview.checks.some((id) => !command.livePreview?.checks?.some((c) => c.id === id))
          )
            throw new Error("Unknown preview check");
          if (preview.type === "preview" && preview.url) {
            const url = new URL(preview.url);
            if (
              url.protocol === "http:" &&
              (!isPrivateAddress(url.hostname, networkFor(store)?.addresses) ||
                Number(url.port) !== command.livePreview.port)
            )
              throw new Error("Preview address outside the assigned network or port.");
          }
          yield* recordPreviewSteps(
            q,
            command.itemId,
            command.runId,
            preview,
            command.livePreview.timeLimitMinutes ?? 60,
            at,
          );
        }
        if (
          (yield* setRunnerWorkLastSequenceSteps(
            q,
            input.runId,
            input.generation,
            input.sequence,
          )) !== 1
        )
          throw new RunnerWorkFencedError("Runner work is fenced or its lease expired.");
        if (wakesRunnerTurn(input.event))
          woke =
            (yield* wakeRunnerTurnWaitSteps(
              q,
              { runId: input.runId, generation: input.generation, commandId: command.id },
              at,
            )) || woke;
        // Invariant: A turn that Paws stops ends with the commit that it saved.
        if (checkpoint?.reason === "stop" && (yield* endStoppedTurnSteps(q, input.runId, at)))
          woke = true;
        return { duplicate: false };
      });
      if (woke) emitJobReady(store);
      return receipt;
    },
    openEvent(row: StoredRunnerEvent): Promise<RunnerEvent> {
      return store.run((q) => openEventSteps(q, row));
    },
    openEventSteps,
    authorizeAsync(input: { runnerId: string; runId: string; generation: number; token: string }) {
      return store.run((q) => authorizeSteps(q, input));
    },
    authorizeSteps,
    async finish(runId: string, generation: number, db = store) {
      const reactivated = await db.transaction(function* (q) {
        const turn = yield* lockOpenTurnSteps(q, runId);
        if ((yield* finishRunnerWorkSteps(q, runId, generation, now())) !== 1)
          throw new Error("Run assignment changed.");
        yield* endTurnSteps(q, turn, { cancelled: "Paws released the runner." }, now());
        yield* deleteRunnerWorkGrantsSteps(q, runId);
        return yield* reactivateIdleSteps(
          q,
          (yield* runnerWorkAssignmentSteps(q, runId))?.runnerId,
        );
      });
      if (reactivated !== null) reactivatedRunner(db, reactivated);
    },
  };
  return api;
}
export type RunnerWork = ReturnType<typeof createRunnerWork>;

export function recoverRunnerWorkStall(
  store: Db,
  startedAt: number,
  lagMs: number,
  ownerInstance: string,
): Promise<void> {
  return store.transaction((q) => extendStalledRunnerWorkSteps(q, startedAt, lagMs, ownerInstance));
}
