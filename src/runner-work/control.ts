import {
  workAdmissionSteps,
  currentWorkAdmissionSteps,
  runnerAccountRouteSteps,
} from "./admission";
import { providerCredentialSteps } from "./provider-credential";
import {
  agentPackageLaunch,
  programTargets,
  resolveProviderLaunch,
  type ProviderPilot,
} from "./provider";
import type { AgentProvider } from "../plugins";
import { legacySignInMethod, runnerAccessFiles } from "../agent-auth";
import { randomUUID, type KeyObject } from "node:crypto";
import type { z } from "zod";
import {
  isResponseTaskMode,
  repositoryIdOf,
  RunnerBlockedError,
  RunnerCapacityWait,
} from "../core";
import { RunnerWorkFencedError } from "./failure";
import { blockingIssuesSteps } from "../intake";
import {
  readAgentAuthSteps,
  recordPreviewSteps,
  liveAccountBindingSteps,
  activeAccountRunnerWorkSteps,
  setAgentCredentialRefreshLeaseSteps,
  extendStalledRunnerWorkSteps,
  acknowledgeRunnerCommandSteps,
  assignRunnerWorkSteps,
  applyWorkItemEventSteps,
  availableRunnerIdentitySteps,
  firstWorkspaceIdSteps,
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
  getLinearSessionSteps,
  getRunSteps,
  getTaskModeGenerationSteps,
  getTaskModeSteps,
  getWorkItemRepositorySteps,
  getWorkItemSteps,
  isNativeWorkItem,
  insertRunnerCommandSteps,
  parkRunnerTurnWaitSteps,
  wakeRunnerTurnWaitSteps,
  insertRunnerEventSteps,
  insertRunnerWorkGrantSteps,
  lastInstanceHeartbeatSteps,
  linearSessionClientIdSteps,
  listSkillsSteps,
  lockWorkRelationsSteps,
  loseRunnerWorkSteps,
  nextRoutineHealthCommandSteps,
  noteRunnerLiveReportSteps,
  noteRunnerSeenSteps,
  noteRunnerTerminationsSteps,
  openRunnerAssignmentsSteps,
  recordCommandAccountSteps,
  providerAccountSteps,
  getRunProfileSteps,
  recordRunAgentSetupSteps,
  recordRunnerAccountCapabilitySteps,
  awaitedAgentPackagesSteps,
  recordRunnerAgentsSteps,
  storedRunnerAgentReportsSteps,
  recordRunnerCapacityWakingSteps,
  recordRunnerHostStatusSteps,
  recordRunnerRepositoriesSteps,
  recordRunnerRuntimesSteps,
  recordRunnerSkillsSteps,
  heldIssueVmAgentSteps,
  runnerAgentTargetsSteps,
  chooseAgentPackageSteps,
  runnerAgentCurrentVersionSteps,
  runnerCancelPendingSteps,
  savesFinalCheckpointSteps,
  runnerCommandAcknowledgedBySteps,
  runnerCommandAuthorityUntilSteps,
  runnerCommandEnvelopeSteps,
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
  taskRequiresRepositorySteps,
  wakeRunnerSlotWaitsSteps,
  workspaceInLinearOrganizationSteps,
  workspaceMemberSteps,
  workspaceSessionIdsSteps,
  workspaceSessionRepositoryAllowedSteps,
  type Db,
  type Q,
  type Steps,
  type WorkItemRecord,
  type RunnerAssignment as Assignment,
  type RunnerHostSample,
  currentRunnerCertificatePemSteps,
  getAgentAccountSteps,
  runnerHostVersionSteps,
  runnerSignInsOnDiskSteps,
  latestModelCatalogRowSteps,
} from "../db";
import {
  agentCredentialAuth,
  readAgentCredentialSteps,
  writeAgentCredentialSteps,
} from "../credentials";
import { journal, journalCaught } from "../journal";
import {
  externalProvider,
  executionAuthorityUntil,
  RUNNER_LEASE_GRACE_MS,
  isLeasedRunnerCommand,
  RUNNER_LEASE_MS,
  RUNNER_LIVE_GRACE_MS,
  RUNNER_OFFLINE_BUDGET_MS,
  CONTROL_PLANE_PROTOCOL_LEVEL,
  PROVIDER_ACCESS_FILE,
  RunnerCommandSchema,
  StoredRunnerCommandSchema,
  RunnerEventSchema,
  type RunnerEvent,
  legacyAgent,
  signRunnerCommand,
  type RunnerCommand,
  RunnerAgentTargetSchema,
  type RunnerAgentTarget,
  type RunnerPluginAgentTarget,
  RunnerAgentTargetsSchema,
  type RunnerAccountCapability,
  type RunnerInstalledAgent,
  type RunnerInstalledRuntime,
  type RunnerInstalledSkill,
  type RunnerSkill,
  type SignedRunnerCommand,
  withoutJournalTime,
  rotatingRunnerCredential,
  fixedRunnerSignIn,
  MINIMUM_RUNNER_VERSION,
  runnerReleaseAtLeast,
  RUNNER_CREDENTIAL_REFRESH_MS,
  ProviderSignInRefused,
  ProviderRefreshUnavailable,
  RUNNER_CREDENTIAL_REFRESH_PROVIDER_MS,
  RunnerAgentCredentialFilesSchema,
  RUNNER_AGENT_CREDENTIAL_FILES,
  type RunnerCredentialRefreshRequestSchema,
  type RunnerCredentialRefreshReturnSchema,
  agentCredentialContext,
  catalogModelId,
  RunnerHealthResultSchema,
  runnerCommandAccount,
  sealForRunner,
  type RunnerAgentCredentialFiles,
  RUNNER_CHECKPOINT_LIMIT_MS,
  RUNNER_WAKE_EVENT_TYPES,
} from "../runner-protocol";
import { canStartWork, workspaceSecret, workspaceTokenHash } from "../workspace";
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

function assertAgentFiles(agent: string, files: RunnerAgentCredentialFiles) {
  if (
    !legacyAgent(agent) ||
    !files.length ||
    (agent === "codex" && files.length !== 1) ||
    files.some(({ path }) => !RUNNER_AGENT_CREDENTIAL_FILES[agent].includes(path))
  )
    throw new RunnerWorkFencedError();
}

export { RunnerEventSchema, type RunnerEvent } from "../runner-protocol";
type WorkCommand = Extract<RunnerCommand, { type: "run" | "checks" | "review" | "task" }>;
type ResponseTask = {
  item: { id: string };
  sessionId: string;
  sessionGeneration: number;
  taskModeGeneration: number;
  purpose: string | null;
  publishArtifacts: boolean;
  repository: { owner: string; repo: string; remoteUrl: string } | undefined;
};

export class RunnerTeardownPending extends Error {
  override readonly name = "RunnerTeardownPending";
  constructor(readonly runnerIds: readonly string[]) {
    super(`Runner cancellation cleanup on ${runnerIds.join(", ")} is not confirmed yet`);
  }
}

const UNSEALABLE_JOURNAL_EVERY_MS = 60 * 60_000;

export const STOP_CHECKPOINT_WINDOW_MS = RUNNER_CHECKPOINT_LIMIT_MS + 30_000;

export function createRunnerWork(options: {
  providerPilot?: ProviderPilot;
  /* Why: Paws' own agents. Work on a sign-in of an agent that isn't here waits. */
  agents?: readonly AgentProvider[];
  store: Db;
  keyId: string;
  privateKey: KeyObject;
  eventKey: Buffer;
  secretsDir?: string;
  onFirstHeartbeat?: (runnerId: string) => Promise<void>;
  now?: () => number;
}) {
  const { store, eventKey } = options;
  const ownAgents = options.agents ?? [];
  const now = options.now ?? Date.now;
  const unsealableJournaledAt = new Map<string, number>();
  function* skillManifestSteps(q: Q): Steps<RunnerSkill[]> {
    return (yield* listSkillsSteps(q))
      .filter((skill) => skill.removedAt === null)
      .map(({ name, version, sha256, sizeBytes, agents }) => ({
        name,
        version,
        sha256,
        sizeBytes,
        agents,
      }));
  }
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
    retryAfterAnswer = true,
  ): Steps<{
    item: WorkItemRecord;
    sessionId: string | null;
    startedIn: string | null;
    startedBy: string | null;
  }> {
    const execution = yield* getRunSteps(q, runId);
    const item = execution ? yield* getWorkItemSteps(q, execution.itemId) : null;
    const checkpointing =
      item !== null && (yield* savesFinalCheckpointSteps(q, item, runId, now()));
    if (
      !item ||
      item.currentRunId !== runId ||
      (!checkpointing &&
        (!["provisioning", "active"].includes(execution!.status) ||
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
      if (question?.itemId !== item.id || question.runId !== runId) {
        if (retryAfterAnswer)
          return yield* activeTaskSteps(q, runId, allowPendingQuestion, allowQueued, false);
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
  ) {
    const { item, sessionId, startedIn } = yield* activeTaskSteps(
      q,
      runId,
      allowPendingQuestion,
      allowQueued,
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
  function* responseTaskSteps(
    q: Q,
    runId: string,
    workspaceId: string,
    allowPendingQuestion = false,
    userId?: string,
    allowQueued = false,
  ) {
    const { item, sessionId, startedIn, startedBy } = yield* activeTaskSteps(
      q,
      runId,
      allowPendingQuestion,
      allowQueued,
    );
    const purpose = yield* getTaskModeSteps(q, item.id);
    if (!isResponseTaskMode(purpose)) throw new RunnerWorkFencedError("Response task mode changed");
    let sessionGeneration: number;
    if (sessionId === null) {
      if (!isNativeWorkItem(item)) throw new Error("Linear task access is unavailable.");
      if (
        startedIn !== workspaceId ||
        !startedBy ||
        startedBy !== userId ||
        !canStartWork(yield* workspaceMemberSteps(q, workspaceId, startedBy)).allowed
      )
        throw new RunnerWorkFencedError("Paws response task authority changed");
      // Security: Paws sessions have no generation. Recheck the starter on every live request.
      sessionGeneration = 0;
    } else {
      const session = yield* getLinearSessionSteps(q, sessionId);
      const clientId = yield* linearSessionClientIdSteps(q, sessionId);
      if (
        !session ||
        session.stoppedAt !== null ||
        !clientId ||
        !(yield* workspaceInLinearOrganizationSteps(q, workspaceId, session.organizationId)) ||
        (userId !== undefined &&
          !(yield* workspaceSessionIdsSteps(q, workspaceId, userId, clientId)).includes(sessionId))
      )
        throw new RunnerWorkFencedError("Linear response task authority changed");
      sessionGeneration = session.generation;
    }
    return {
      item,
      sessionId: sessionId ?? item.sessionId,
      sessionGeneration,
      taskModeGeneration: yield* getTaskModeGenerationSteps(q, item.id),
      purpose,
      publishArtifacts: purpose === "artifact",
      repository: (yield* taskRequiresRepositorySteps(q, item.id))
        ? (yield* taskSteps(q, runId, workspaceId, allowPendingQuestion, allowQueued)).repository
        : undefined,
    };
  }
  function bindTask(command: Extract<WorkCommand, { type: "task" }>, current: ResponseTask) {
    if (
      command.itemId !== current.item.id ||
      command.sessionId !== current.sessionId ||
      command.sessionGeneration !== current.sessionGeneration ||
      command.taskModeGeneration !== current.taskModeGeneration ||
      command.purpose !== current.purpose ||
      (command.publishArtifacts === true && !current.publishArtifacts) ||
      command.tools !== undefined ||
      (command.repository === undefined) !== (current.repository === undefined) ||
      (current.repository && command.repository?.id !== repositoryIdOf(current.repository))
    )
      throw new RunnerWorkFencedError("Response task binding changed");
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
    if (command.type === "task") {
      bindTask(
        command,
        yield* responseTaskSteps(q, runId, work.workspaceId, allowPendingQuestion, identity.userId),
      );
      return work;
    }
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
    const envelope = JSON.parse(stored) as { payload: string };
    const command = StoredRunnerCommandSchema.parse(
      JSON.parse(Buffer.from(envelope.payload, "base64url").toString("utf8")),
    );
    if (
      (command.type !== "run" &&
        command.type !== "checks" &&
        command.type !== "review" &&
        command.type !== "task") ||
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
    if (
      !runnerReleaseAtLeast(
        yield* runnerHostVersionSteps(q, command.runnerId),
        MINIMUM_RUNNER_VERSION,
      )
    )
      throw new Error("Upgrade the runner to use this provider.");
    // Why: The runner may already have the next version while it finishes a turn on this one.
    if (
      !delivered &&
      reference.program &&
      (yield* runnerAgentCurrentVersionSteps(
        q,
        command.runnerId,
        reference.providerId,
        reference.program.id,
      )) !== reference.program.version
    )
      throw new Error("Waiting for the runner to install the plugin program.");
    yield* providerAccountSteps(q, { ...command, provider: reference }, recordAt, delivered);
    return reference;
  }
  function* queueSteps(q: Q, command: RunnerCommand) {
    const agentPackage = yield* chooseAgentPackageSteps(q, command, now());
    if (agentPackage) {
      if (command.type === "run") command.provider = agentPackageLaunch(agentPackage);
      else Object.assign(command, { agentPackage });
    }
    if (command.type === "run") {
      if (!legacyAgent(command.profile.agent))
        command.provider = yield* providerSteps(q, command, now());
      else if (options.providerPilot || q.agentProviders || command.resumeSessionId) {
        const snapshot = (yield* getRunProfileSteps(q, command.runId)) as {
          profiles?: { implementer?: { agent?: string } };
        } | null;
        const saved = snapshot?.profiles?.implementer?.agent;
        if (saved && !legacyAgent(saved))
          throw new Error("Cannot convert a provider attempt to a legacy agent.");
      }
    }
    const envelope = signRunnerCommand({
      keyId: options.keyId,
      privateKey: options.privateKey,
      command,
    });
    if (!externalProvider(command))
      yield* q.transaction((savepoint) => recordCommandAccountSteps(savepoint, command, now()));
    const admission = yield* workAdmissionSteps(q, command, now());
    if (admission === null)
      throw new RunnerWorkFencedError("The selected coding agent or sign-in changed.");
    yield* insertRunnerCommandSteps(q, {
      id: command.id,
      runnerId: command.runnerId,
      runId: "runId" in command ? command.runId : null,
      generation: "generation" in command ? command.generation : null,
      kind: command.type === "checks" ? "check" : command.type,
      // Invariant: The control plane stores the pin separately from the signed runner payload.
      envelope: admission ? { ...envelope, admission } : envelope,
      expiresAt: command.expiresAt,
    });
    return envelope;
  }
  function* assignSteps(
    q: Q,
    input: WorkCommand,
    startQueued = false,
    beforeDispatch?: (q: Q) => Steps<void>,
    deadline?: number,
  ) {
    const command = RunnerCommandSchema.parse(input);
    if (
      command.type !== "run" &&
      command.type !== "checks" &&
      command.type !== "review" &&
      command.type !== "task"
    )
      throw new Error("Work command is required.");
    yield* lockWorkRelationsSteps(q, command.workspaceId);
    const at = now();
    const accepting = yield* runnerSteps(q, command.runnerId, true);
    if (
      accepting.status !== "active" ||
      accepting.workspaceId !== command.workspaceId ||
      command.issuedAt > at ||
      command.expiresAt <= at
    )
      throw new Error("Runner is not accepting this assignment.");
    const held =
      command.type === "checks"
        ? yield* runnerSlotsHeldBetweenCommandsSteps(q, command.runnerId, at, command.runId)
        : 0;
    if (!(yield* runnerHasCapacitySteps(q, command.runnerId, at, command.runId, held))) {
      if (yield* runnerCancelPendingSteps(q, command.runnerId))
        throw new RunnerTeardownPending([command.runnerId]);
      if (command.type === "checks") throw new RunnerCapacityWait([command.runnerId]);
      throw new Error("Runner is occupied by active work.");
    }
    let item;
    if (command.type === "task") {
      const scoped = yield* responseTaskSteps(
        q,
        command.runId,
        command.workspaceId,
        false,
        accepting.userId,
        startQueued,
      );
      bindTask(command, scoped);
      item = scoped.item;
    } else {
      const scoped = yield* taskSteps(q, command.runId, command.workspaceId, false, startQueued);
      item = scoped.item;
      if (item.id !== command.itemId || repositoryIdOf(scoped.repository) !== command.repository.id)
        throw new Error("Run assignment repository or task changed.");
    }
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
    const envelope = yield* queueSteps(q, command);
    yield* assignRunnerWorkSteps(q, {
      runId: command.runId,
      runnerId: command.runnerId,
      workspaceId: command.workspaceId,
      generation: command.generation,
      runnerFence: accepting.fence,
      commandId: command.id,
      leaseUntil,
    });
    yield* parkRunnerTurnWaitSteps(q, {
      runId: command.runId,
      commandId: command.id,
      generation: command.generation,
      deadline: deadline ?? command.expiresAt - STOP_CHECKPOINT_WINDOW_MS,
      wakeAt: command.expiresAt,
      now: at,
    });
    yield* deleteRunnerWorkGrantsSteps(q, command.runId);
    if (command.type !== "checks")
      yield* recordRunAgentSetupSteps(q, {
        runId: command.runId,
        runnerId: command.runnerId,
        agent: command.profile.agent,
        hooks:
          command.type === "run" &&
          (command.profile.agent === "claude" || command.profile.agent === "codex")
            ? [
                { name: "Paws Closeout", event: "stop" },
                ...(command.hooks ?? []).map((hook) => ({
                  name: hook.command,
                  event: hook.event,
                })),
              ]
            : [],
        at,
      });
    if (beforeDispatch) yield* beforeDispatch(q);
    if (item.state === "queued")
      yield* applyWorkItemEventSteps(q, item.id, "dispatched", { now: at });
    return { envelope, leaseUntil };
  }
  function parseEnqueued(input: RunnerCommand) {
    const command = RunnerCommandSchema.parse(input);
    if (isLeasedRunnerCommand(command)) throw new Error("Use work assignment for run commands.");
    if (command.type === "helper") throw new Error("Use session assignment for helper commands.");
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
      const work = yield* runnerWorkAssignmentSteps(q, command.runId);
      if (!work || work.runnerId !== command.runnerId || work.generation !== command.generation)
        throw new Error("Cancellation assignment changed.");
      yield* endRunnerWorkSteps(q, work.runId, work.generation, now());
      yield* deleteRunnerWorkGrantsSteps(q, work.runId);
    }
    if (command.type === "handover" || command.type === "checkpoint") {
      const work = yield* runnerWorkAssignmentSteps(q, command.runId);
      if (
        !work ||
        work.runnerId !== command.runnerId ||
        work.generation !== command.generation ||
        work.endedAt !== null ||
        (yield* workCommandSteps(q, work)).type !== "run"
      )
        throw new Error(
          command.type === "handover"
            ? "Handover assignment changed."
            : "Checkpoint assignment changed.",
        );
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
      branch:
        command.type === "task" ? null : (yield* getWorkItemSteps(q, command.itemId))!.branchName,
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
    expectedPayload?: string,
  ) {
    const { providerPilot: pilot, secretsDir } = options;
    const delivery = pilot?.credentials;
    if (!pilot || !delivery || !secretsDir)
      throw new RunnerWorkFencedError("This plugin needs a newer runner.");
    const read = () =>
      store.transaction(function* (q) {
        if (
          !runnerReleaseAtLeast(yield* runnerHostVersionSteps(q, runnerId), MINIMUM_RUNNER_VERSION)
        )
          throw new RunnerWorkFencedError("This plugin needs a newer runner.");
        const envelope = yield* runnerCommandEnvelopeSteps(q, commandId);
        if (!envelope) throw new RunnerWorkFencedError();
        const { payload } = JSON.parse(envelope);
        if (expectedPayload !== undefined && expectedPayload !== payload)
          throw new RunnerWorkFencedError();
        const command = StoredRunnerCommandSchema.parse(
          JSON.parse(Buffer.from(payload, "base64url").toString()),
        );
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
        // Why: Only a runner that has the command asks for its sign-in without the signed payload.
        yield* providerSteps(q, command, undefined, expectedPayload === undefined);
        const stored = yield* readAgentCredentialSteps(q, secretsDir, accountId, true);
        const pem = yield* currentRunnerCertificatePemSteps(q, runnerId, now());
        if (
          !stored?.blob ||
          stored.refreshLease ||
          stored.agent !== command.provider.providerId ||
          !pem ||
          (afterVersion !== undefined && afterVersion > stored.version)
        )
          throw new RunnerWorkFencedError();
        const { version, blob } = stored;
        const view = yield* providerCredentialSteps(q, pilot, command, { version, blob }, now());
        if (view.renew) return { state: "renew" as const, version };
        if (view.wait || (afterVersion === version && !view.reissue))
          return { state: "wait" as const };
        const data = Buffer.from(JSON.stringify(view.access)).toString("base64");
        const sealed = sealForRunner(
          pem,
          JSON.stringify([{ path: PROVIDER_ACCESS_FILE, data }]),
          agentCredentialContext(commandId, accountId, version),
        );
        return { state: "ready" as const, version, sealed };
      });
    const first = await read();
    if (first.state !== "renew") return first;
    // Why: Only command preparation can wait for vendor I/O. Poll also carries unrelated work.
    if (expectedPayload !== undefined) return { state: "wait" as const };
    // Invariant: Agent auth owns the refresh lease. Recheck the command and version after network I/O.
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
    if (!refreshed) throw new ProviderSignInRefused();
    const next = await read();
    if (next.state === "renew" || (next.state === "ready" && next.version <= first.version))
      throw new ProviderRefreshUnavailable();
    return next;
  }
  const api = {
    identity(runnerId: string) {
      return store.run((q) => runnerSteps(q, runnerId));
    },
    identitySteps: runnerSteps,
    scope(runId: string, workspaceId: string, allowQueued = false) {
      return store.run((q) => taskSteps(q, runId, workspaceId, false, allowQueued));
    },
    scopeTask(runId: string, workspaceId: string, userId?: string, allowQueued = false) {
      return store.run((q) => responseTaskSteps(q, runId, workspaceId, false, userId, allowQueued));
    },
    scopeTaskSteps(q: Q, runId: string, workspaceId: string, userId?: string, allowQueued = false) {
      return responseTaskSteps(q, runId, workspaceId, false, userId, allowQueued);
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
        pluginPrograms?: boolean;
        agentImplementations?: boolean;
        providerLaunch?: boolean;
        closeoutStopLimits?: boolean;
        reviewFallback?: boolean;
        testRetries?: boolean;
      } = {},
    ): Promise<SignedRunnerCommand[]> {
      const result = await store.transaction(function* (q) {
        yield* runnerSteps(q, runnerId);
        const signed: SignedRunnerCommand[] = [];
        let claudeModels: Array<{ id: string; name: string }> | null | undefined;
        const routine = yield* nextRoutineHealthCommandSteps(q, runnerId, now());
        let ordinal = 0;
        while (signed.length < 16) {
          const rows = yield* deliverableRunnerCommandsSteps(q, {
            runnerId,
            now: now(),
            after: ordinal,
            leaseCutoff: runnerLeaseCutoff(now()),
          });
          for (const row of rows) {
            ordinal = row.ordinal;
            const { admission: _, ...envelope } = JSON.parse(
              row.envelope,
            ) as SignedRunnerCommand & { admission?: string };
            const payload = JSON.parse(
              Buffer.from(envelope.payload, "base64url").toString("utf8"),
            ) as RunnerCommand;
            if (
              (payload.type === "probe" || payload.type === "login_check") &&
              row.ordinal !== routine
            )
              continue;
            if (
              payload.type === "run" ||
              payload.type === "checks" ||
              payload.type === "review" ||
              payload.type === "task"
            ) {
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
            // Why: An older runner refuses a command that names a package.
            if ("agentPackage" in payload && payload.agentPackage && !supports.agentImplementations)
              continue;
            if (payload.type === "run" && payload.provider) {
              if (
                !supports.providerLaunch ||
                (payload.provider.implementation && !supports.agentImplementations) ||
                (payload.provider.program && !supports.pluginPrograms)
              )
                continue;
              // Why: The work admission above already compared an agent package with the installed one.
              try {
                if (externalProvider(payload)) yield* providerSteps(q, payload);
              } catch (error) {
                journalCaught(error, "runner-work.provider-unavailable", payload.itemId);
                continue;
              }
            } else if (agent && (!legacyAgent(agent) || agent === "grok")) continue;
            let alias: string | undefined;
            if (profile?.agent === "claude" && profile.model) {
              if (claudeModels === undefined) {
                const catalog = yield* latestModelCatalogRowSteps(q, runnerId, profile.agent);
                let parsed: unknown = null;
                try {
                  parsed = catalog && JSON.parse(catalog.resultJson);
                } catch (caught) {
                  journalCaught(caught, "control.commands.catalog", null);
                }
                claudeModels = RunnerHealthResultSchema.safeParse(parsed).data?.models ?? null;
              }
              alias = claudeModels ? catalogModelId(profile.model, claudeModels) : undefined;
              if (alias === profile.model) alias = undefined;
            }
            if (profile && alias && "profile" in payload)
              payload.profile = { ...profile, model: alias };
            const omitStopLimits =
              payload.type === "run" && payload.closeoutStopLimits && !supports.closeoutStopLimits;
            const omitFallback =
              payload.type === "review" && payload.fallback && !supports.reviewFallback;
            const omitTestRetries =
              payload.type === "checks" && payload.testRetries && !supports.testRetries;
            if (alias || omitStopLimits || omitFallback || omitTestRetries) {
              if (omitTestRetries) delete payload.testRetries;
              if (omitStopLimits) delete payload.closeoutStopLimits;
              if (omitFallback) delete payload.fallback;
              signed.push(
                signRunnerCommand({
                  keyId: options.keyId,
                  privateKey: options.privateKey,
                  command: payload,
                }),
              );
            } else {
              signed.push(envelope);
            }
            if (signed.length === 16) break;
          }
          if (rows.length < 64) break;
        }
        return signed;
      });
      for (const command of await deliverRepositoryCommands(
        store,
        runnerId,
        now(),
        16 - result.length,
      ))
        result.push(
          signRunnerCommand({ keyId: options.keyId, privateKey: options.privateKey, command }),
        );
      return api.attachCredentials(runnerId, result);
    },
    async attachCredentials(
      runnerId: string,
      envelopes: SignedRunnerCommand[],
    ): Promise<SignedRunnerCommand[]> {
      const { secretsDir } = options;
      if (!secretsDir || envelopes.length === 0) return Promise.resolve(envelopes);
      const delivery = new Map<string, { version: number; sealed: string }>();
      const waiting = new Set<string>();
      for (const { payload } of envelopes) {
        const command = JSON.parse(Buffer.from(payload, "base64url").toString()) as RunnerCommand;
        if (command.type !== "run" || !command.account || !externalProvider(command)) continue;
        const result = await pluginCredential(
          runnerId,
          command.account.accountId,
          command.id,
          undefined,
          payload,
        ).catch(() => null);
        if (result?.state === "ready")
          delivery.set(payload, { version: result.version, sealed: result.sealed });
        // Why: A bound integration renews expiring access during command preparation. Plugin programs require sealed access up front.
        if (result?.state === "wait" && command.provider?.runnerIntegrationId !== "plugin")
          waiting.add(payload);
      }
      return store.transaction(function* (q) {
        const pem = yield* currentRunnerCertificatePemSteps(q, runnerId, now());
        const onDisk = yield* runnerSignInsOnDiskSteps(q, runnerId);
        const supportsRefresh = runnerReleaseAtLeast(
          yield* runnerHostVersionSteps(q, runnerId),
          MINIMUM_RUNNER_VERSION,
        );
        const sent: SignedRunnerCommand[] = [];
        for (const envelope of envelopes) {
          const command = JSON.parse(
            Buffer.from(envelope.payload, "base64url").toString("utf8"),
          ) as RunnerCommand;
          if (!(yield* currentWorkAdmissionSteps(q, command, runnerId, now()))) continue;
          if (command.type === "run" && command.provider) {
            const external = externalProvider(command);
            const credential = delivery.get(envelope.payload);
            if (q.workspaceAgents) {
              if (external && !credential && !waiting.has(envelope.payload)) continue;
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
          const route = named && (yield* runnerAccountRouteSteps(q, named.account.accountId));
          if (named && route?.agent !== named.agent) continue;
          const stored = named
            ? yield* readAgentCredentialSteps(q, secretsDir, named.account.accountId)
            : null;
          if (stored?.refreshLease) continue;
          const central =
            named &&
            named.agent !== "claude" &&
            (yield* readAgentAuthSteps(q, named.account.accountId));
          if (central && !pem) throw new RunnerWorkFencedError();
          if (!named || !pem || stored?.agent !== named.agent || stored.blob === null) {
            if (!q.workspaceAgents || !named || !("runId" in command)) sent.push(envelope);
            continue;
          }
          const at = stored?.version ?? 0;
          const context = agentCredentialContext(command.id, named.account.accountId, at);
          let sealed: string;
          try {
            // Why: A replacement key can outlive the previous device session's auth row.
            const files =
              central && RunnerAgentCredentialFilesSchema.parse(JSON.parse(stored.blob));
            const needsAccess =
              files && !(files.length === 1 && agentCredentialAuth(files) === "api_key");
            const blob = needsAccess
              ? JSON.stringify(
                  runnerAccessFiles(ownAgents, stored.agent, stored.blob, route?.method),
                )
              : stored.blob;
            if (
              !supportsRefresh &&
              rotatingRunnerCredential(RunnerAgentCredentialFilesSchema.parse(JSON.parse(blob)))
            )
              continue;
            sealed = sealForRunner(pem, blob, context);
          } catch (error) {
            if (q.workspaceAgents && "runId" in command) continue;
            const accountId = named.account.accountId;
            const last = unsealableJournaledAt.get(accountId);
            if (last === undefined || now() - last >= UNSEALABLE_JOURNAL_EVERY_MS) {
              unsealableJournaledAt.set(accountId, now());
              journal(
                `runner ${runnerId} gets command ${command.id} without the sign-in of account ${accountId}: ${error instanceof Error ? error.message : String(error)}`,
              );
            }
            sent.push(envelope);
            continue;
          }
          sent.push({ ...envelope, credential: { version: at, sealed } });
        }
        return sent;
      });
    },
    currentCredential(runnerId: string, accountId: string) {
      const { secretsDir } = options;
      if (!secretsDir) throw new Error("Stored agent sign-ins are unavailable");
      return store.transaction(function* (q) {
        const runner = yield* runnerSteps(q, runnerId);
        const account = yield* getAgentAccountSteps(q, runner.workspaceId, accountId);
        if (!(yield* activeAccountRunnerWorkSteps(q, runnerId, accountId, now())))
          throw new RunnerWorkFencedError();
        if (
          !legacyAgent(account.agent) ||
          account.agent === "claude" ||
          !(yield* readAgentAuthSteps(q, accountId))
        )
          throw new RunnerWorkFencedError();
        if (yield* runnerSignInsOnDiskSteps(q, runnerId)) throw new RunnerWorkFencedError();
        const route = yield* runnerAccountRouteSteps(q, accountId);
        if (route?.agent !== account.agent) throw new RunnerWorkFencedError();
        const stored = yield* readAgentCredentialSteps(q, secretsDir, accountId);
        const pem = yield* currentRunnerCertificatePemSteps(q, runnerId, now());
        if (!stored?.blob || stored.agent !== route.agent || stored.refreshLease || !pem)
          throw new RunnerWorkFencedError();
        return {
          version: stored.version,
          sealed: sealForRunner(
            pem,
            JSON.stringify(runnerAccessFiles(ownAgents, stored.agent, stored.blob, route.method)),
            agentCredentialContext("current", accountId, stored.version),
          ),
        };
      });
    },
    async refreshCredential(
      runnerId: string,
      input: z.infer<typeof RunnerCredentialRefreshRequestSchema>,
    ) {
      const { secretsDir } = options;
      if (!secretsDir) throw new RunnerWorkFencedError();
      const agent = await store.run(function* (q) {
        const runner = yield* runnerSteps(q, runnerId);
        return (yield* getAgentAccountSteps(q, runner.workspaceId, input.accountId)).agent;
      });
      if (!legacyAgent(agent))
        return pluginCredential(runnerId, input.accountId, input.commandId, input.afterVersion);
      return store.transaction(function* (q) {
        const { accountId, commandId, afterVersion } = input;
        yield* runnerSteps(q, runnerId);
        const route = yield* runnerAccountRouteSteps(q, accountId);
        if (route?.agent !== agent) throw new RunnerWorkFencedError();
        const stored = yield* readAgentCredentialSteps(q, secretsDir, accountId, true);
        const at = now();
        if (
          !stored?.blob ||
          !(yield* activeAccountRunnerWorkSteps(q, runnerId, accountId, at, commandId)) ||
          (yield* runnerSignInsOnDiskSteps(q, runnerId)) ||
          (stored.agent === "codex" && (yield* readAgentAuthSteps(q, accountId)))
        )
          throw new RunnerWorkFencedError();
        if (stored.agent !== agent) throw new RunnerWorkFencedError();
        const files = RunnerAgentCredentialFilesSchema.parse(JSON.parse(stored.blob));
        assertAgentFiles(stored.agent, files);
        const oauth = rotatingRunnerCredential(files);
        const pem = yield* currentRunnerCertificatePemSteps(q, runnerId, at);
        if (!pem) throw new RunnerWorkFencedError();
        const reply = (view: RunnerAgentCredentialFiles) => ({
          version: stored.version,
          sealed: sealForRunner(
            pem,
            JSON.stringify(view),
            agentCredentialContext(commandId, accountId, stored.version),
          ),
        });
        // Security: An expired lease cannot prove that the provider left the refresh token unused.
        if (stored.refreshLease) {
          if (stored.refreshLease.expiresAt > at) return { state: "wait" as const };
          throw new RunnerWorkFencedError("Sign-in renewal was not confirmed. Sign in again.");
        }
        if (afterVersion !== undefined && stored.version <= afterVersion)
          return { state: "wait" as const };
        if (!oauth || (oauth.access && (oauth.expiresAt ?? 0) > at + 60_000))
          return { state: "ready" as const, ...reply(oauth?.accessFiles() ?? files) };
        if (afterVersion !== undefined) return { state: "wait" as const };
        const leaseId = randomUUID();
        yield* setAgentCredentialRefreshLeaseSteps(q, accountId, {
          id: leaseId,
          runnerId,
          commandId,
          version: stored.version,
          expiresAt: at + RUNNER_CREDENTIAL_REFRESH_MS,
        });
        return { state: "refresh" as const, leaseId, ...reply(files) };
      });
    },
    finishCredentialRefresh(
      runnerId: string,
      input: z.infer<typeof RunnerCredentialRefreshReturnSchema>,
    ) {
      const { secretsDir } = options;
      if (!secretsDir) throw new RunnerWorkFencedError();
      return store.transaction(function* (q) {
        const { accountId, commandId, leaseId, files } = input;
        yield* runnerSteps(q, runnerId);
        const route = yield* runnerAccountRouteSteps(q, accountId);
        if (!route || route.auth === "api_key") throw new RunnerWorkFencedError();
        const stored = yield* readAgentCredentialSteps(q, secretsDir, accountId, true);
        const lease = stored?.refreshLease;
        const at = now();
        if (
          !stored?.blob ||
          stored.agent !== route.agent ||
          lease?.id !== leaseId ||
          lease.runnerId !== runnerId ||
          lease.commandId !== commandId ||
          lease.version !== stored.version ||
          lease.expiresAt <= at ||
          !(yield* activeAccountRunnerWorkSteps(q, runnerId, accountId, at, commandId))
        )
          throw new RunnerWorkFencedError();
        const old = rotatingRunnerCredential(
          RunnerAgentCredentialFilesSchema.parse(JSON.parse(stored.blob)),
        );
        assertAgentFiles(stored.agent, files);
        const fresh = rotatingRunnerCredential(files);
        if (
          !old ||
          fresh?.agent !== stored.agent ||
          (old.deviceAccount !== null && old.deviceAccount !== fresh.deviceAccount) ||
          !fresh.access ||
          fresh.access === old.access ||
          (fresh.expiresAt ?? 0) <= at ||
          fresh.issuedAt === null ||
          (old.issuedAt !== null && fresh.issuedAt <= old.issuedAt)
        )
          throw new RunnerWorkFencedError();
        return yield* writeAgentCredentialSteps(q, secretsDir, {
          accountId,
          runnerId,
          version: stored.version + 1,
          blob: JSON.stringify(files),
          signInMethod: route.method ?? legacySignInMethod(stored.agent, files),
          now: at,
          auth: "subscription",
        });
      });
    },
    storeCredential(
      runnerId: string,
      input: { accountId: string; version: number; files: RunnerAgentCredentialFiles },
    ) {
      const { secretsDir } = options;
      if (!secretsDir) throw new Error("Stored agent sign-ins are unavailable.");
      return store.transaction(function* (q) {
        const runner = yield* runnerSteps(q, runnerId);
        const account = yield* getAgentAccountSteps(q, runner.workspaceId, input.accountId);
        const route = yield* runnerAccountRouteSteps(q, input.accountId);
        if (
          !legacyAgent(account.agent) ||
          route?.agent !== account.agent ||
          account.ownerUserId !== runner.userId ||
          !(yield* liveAccountBindingSteps(q, runnerId, input.accountId)) ||
          route.auth === "api_key" ||
          fixedRunnerSignIn(input.files) ||
          (account.agent !== "claude" && (yield* readAgentAuthSteps(q, input.accountId)))
        )
          throw new RunnerWorkFencedError();
        assertAgentFiles(account.agent, input.files);
        const method = legacySignInMethod(account.agent, input.files);
        if (route.method !== null && route.method !== method) throw new RunnerWorkFencedError();
        const current = yield* readAgentCredentialSteps(q, secretsDir, input.accountId, true);
        if (current?.refreshLease || current?.blob === null) return "stale_version";
        if (current) {
          const previous = RunnerAgentCredentialFilesSchema.parse(JSON.parse(current.blob));
          if (current.agent !== account.agent || fixedRunnerSignIn(previous))
            throw new RunnerWorkFencedError();
          const saved = rotatingRunnerCredential(previous);
          const incoming = rotatingRunnerCredential(input.files);
          if (saved?.deviceAccount && incoming?.deviceAccount !== saved.deviceAccount)
            return "stale_version";
          if (
            saved?.issuedAt != null &&
            input.version > current.version &&
            (incoming?.agent !== saved.agent ||
              incoming.issuedAt === null ||
              incoming.issuedAt <= saved.issuedAt)
          )
            return "stale_version";
        }
        const blob = JSON.stringify(input.files);
        const result = yield* writeAgentCredentialSteps(q, secretsDir, {
          accountId: input.accountId,
          runnerId,
          version: input.version,
          blob,
          now: now(),
          auth: "subscription",
          signInMethod: route.method ?? method,
        });
        if (result !== "stale_version") return result;
        const stored = yield* readAgentCredentialSteps(q, secretsDir, input.accountId);
        return stored?.version === input.version &&
          stored.runnerId === runnerId &&
          stored.blob === blob
          ? "written"
          : result;
      });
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
      capacity = 1,
      host: RunnerHostSample = {},
      ceiling?: number,
      installed?: readonly RunnerInstalledSkill[],
      runtimes?: readonly RunnerInstalledRuntime[],
      agents?: readonly RunnerInstalledAgent[],
      reported?: readonly { runId: string; generation: number; renew?: false }[],
      repositories?: readonly string[] | null,
      terminated?: readonly { runId: string; generation: number; commandId: string }[],
      liveAfter?: number,
      accounts?: RunnerAccountCapability,
      conversations?: number,
      pluginPrograms = false,
      agentImplementations = false,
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
        const runner = yield* runnerSteps(q, runnerId);
        const aliveAt = yield* lastInstanceHeartbeatSteps(q);
        const offlineCredit =
          aliveAt !== null ? { offlineBudgetMs: RUNNER_OFFLINE_BUDGET_MS, aliveAt } : undefined;
        const at = now();
        const lastSeenAt = (yield* runnerStandingSteps(q, runnerId))?.lastSeenAt ?? null;
        const reconnected = (lastSeenAt ?? 0) <= at - 60_000;
        const capacityRecorded = yield* recordRunnerCapacityWakingSteps(
          q,
          runnerId,
          capacity,
          ceiling,
          conversations,
          at,
        );
        const concurrency = capacityRecorded.concurrency;
        woke = capacityRecorded.woke;
        yield* noteRunnerSeenSteps(q, runnerId, at);
        const placementChanged =
          Object.values(host).some((value) => value !== undefined) &&
          (yield* recordRunnerHostStatusSteps(q, runnerId, host, at));
        const skills: RunnerSkill[] | undefined = installed && (yield* skillManifestSteps(q));
        if (installed) yield* recordRunnerSkillsSteps(q, runnerId, installed, at);
        if (runtimes) yield* recordRunnerRuntimesSteps(q, runnerId, runtimes, at);
        if (pluginPrograms) {
          const known = ({ agent }: { agent: string }) =>
            legacyAgent(agent) || q.agentProviders?.()?.has(agent);
          agents = agents?.filter(known);
          if (accounts) accounts = { ...accounts, bindings: accounts.bindings.filter(known) };
        }
        let programs: ReturnType<typeof programTargets> | undefined;
        let held: RunnerInstalledAgent | null = null;
        let known: Parameters<typeof recordRunnerAgentsSteps>[2] | undefined;
        // Invariant: A runner below the minimum may refuse a whole list that names an agent package.
        const hasPackages = q.workspaceAgents?.(runner.workspaceId).some((a) => a.packageTarget);
        const supported =
          (hasPackages || agentImplementations) &&
          runnerReleaseAtLeast(yield* runnerHostVersionSteps(q, runnerId), MINIMUM_RUNNER_VERSION);
        const takesPackages = agentImplementations && supported;
        if (agents) {
          const pilot = options.providerPilot;
          const packages = [...(pilot?.approved?.keys() ?? [])].map((p) => p.definition.name);
          const names = [...new Set([...(q.agentProviders?.()?.keys() ?? []), ...packages])];
          try {
            if (pluginPrograms)
              programs = programTargets(pilot, runner.workspaceId, names, takesPackages);
          } catch (error) {
            journalCaught(error, "control.heartbeat.programTargets", null);
          }
          const reports = agents.filter((row) =>
            row.implementation?.kind === "package"
              ? programs?.matches(row)
              : !legacyAgent(row.agent) || row.status !== "current" || !row.target,
          );
          const packaged = new Set(
            reports
              .filter((row) => row.implementation?.kind === "package" && row.status === "current")
              .map((row) => row.agent),
          );
          const rows = reports.map((row) =>
            packaged.has(row.agent) && row.status === "current" && !row.target
              ? { ...row, status: "previous" as const }
              : row,
          );
          held = pluginPrograms ? yield* heldIssueVmAgentSteps(q, runnerId, at) : null;
          known = held ? [...rows, held] : rows;
        }
        if (hasPackages && supported) {
          // Why: Some heartbeats name no agents, and a runner without an installer never does. What is stored stays.
          known ??= yield* storedRunnerAgentReportsSteps(q, runnerId);
          const { workspaceId } = runner;
          const awaited = yield* awaitedAgentPackagesSteps(q, runnerId, workspaceId, known, at);
          known = [...awaited, ...known];
        }
        if (known) yield* recordRunnerAgentsSteps(q, runnerId, known, at);
        if (
          repositories !== undefined &&
          (yield* q.transaction((savepoint) =>
            recordRunnerRepositoriesSteps(savepoint, runnerId, repositories, at),
          ))
        )
          woke = true;
        yield* recordRunnerAccountCapabilitySteps(q, runnerId, accounts, at);
        if ((reconnected || placementChanged) && (yield* wakeRunnerSlotWaitsSteps(q, runnerId, at)))
          woke = true;
        if (placementChanged) woke = true;
        let targets: (RunnerAgentTarget | RunnerPluginAgentTarget)[] | undefined;
        if (agents) {
          targets = [];
          for (const target of yield* runnerAgentTargetsSteps(q, runnerId)) {
            const parsed = RunnerAgentTargetSchema.safeParse(target);
            if (parsed.success) targets.push(parsed.data);
          }
          if (pluginPrograms) {
            const batch =
              programs &&
              RunnerAgentTargetsSchema.safeParse(
                programs.merge(targets).filter((target) => target.agent !== held?.agent),
              );
            targets = batch?.success ? batch.data : undefined;
          }
        }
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
              yield* loseRunnerWorkSteps(q, row.runId, row.generation, at);
              yield* deleteRunnerWorkGrantsSteps(q, row.runId);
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
            fenced.push({ runId: row.runId, generation: row.generation });
          }
        }
        /* Why: A run Paws already ended that the runner still names keeps its process alive
         * there, so a conversation blocked on its cleanup stays blocked until a report leaves it
         * out.
         */
        if (reported && terminated) yield* noteRunnerTerminationsSteps(q, runnerId, at);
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
          ...(ceiling === undefined || concurrency === undefined ? {} : { concurrency }),
          ...(skills === undefined ? {} : { skills }),
          ...(agentImplementations ? { agentImplementations: true as const } : {}),
          ...(targets === undefined ? {} : { agents: targets }),
          firstHeartbeat: lastSeenAt === null,
          protocolLevel: CONTROL_PLANE_PROTOCOL_LEVEL,
        };
      });
      const { firstHeartbeat, reactivated, ...heartbeat } = reply;
      if (reactivated) reactivatedRunner(store, runnerId);
      else if (woke) emitJobReady(store);
      if (firstHeartbeat && accounts)
        await options.onFirstHeartbeat?.(runnerId).catch((error: unknown) => {
          journalCaught(error, "control.heartbeat.onFirstHeartbeat", null);
        });
      return heartbeat;
    },
    skillBundle(runnerId: string, name: string, version: string, durable = false) {
      return store.run(function* (q) {
        const { workspaceId } = yield* runnerSteps(q, runnerId);
        if (durable && workspaceId !== (yield* firstWorkspaceIdSteps(q)))
          throw new Error("Skill bundle is not registered.");
        const skill = (yield* skillManifestSteps(q)).find((entry) => entry.name === name);
        if (!skill || skill.version !== version) throw new Error("Skill bundle is not registered.");
        return { ...skill, workspaceId };
      });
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
      const receipt = await store.transaction(function* (q) {
        const at = now();
        const key = {
          runId: input.runId,
          generation: input.generation,
          sequence: input.sequence,
        };
        const saved = yield* storedRunnerEventSteps(q, key, key.sequence);
        const work = yield* authorizedSteps(q, input, saved !== null);
        const command = yield* workCommandSteps(q, work);
        if (
          command.type === "task" &&
          (input.event.type === "candidate" ||
            (command.purpose !== "artifact" &&
              command.publishArtifacts !== true &&
              input.event.type === "artifact") ||
            (input.event.type === "tool" && !command.tools?.length))
        )
          throw new Error("Response task event is not authorized");
        if (input.event.type === "test_permit" && command.type !== "run")
          throw new Error("Test permit requests belong to agent runs.");
        if (saved) {
          if ((saved.payloadSha256 ?? payloadSha256(saved.payload)) !== payloadSha256(event))
            throw new Error("Event replay changed its payload.");
          return { duplicate: true };
        }
        if (input.sequence !== work.lastSequence + 1) throw new Error("Event sequence has a gap.");
        const sealed = sealRunnerEvent(eventKey, input, event);
        yield* insertRunnerEventSteps(q, key, sealed, at);
        if (input.event.type === "preview" || input.event.type === "preview_review") {
          if (command.type !== "run" || !command.livePreview)
            throw new Error("No preview assigned.");
          if (
            input.event.type === "preview_review" &&
            input.event.checks.some((id) => !command.livePreview?.checks?.some((c) => c.id === id))
          )
            throw new Error("Unknown preview check");
          yield* recordPreviewSteps(
            q,
            command.itemId,
            command.runId,
            input.event,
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
        if (RUNNER_WAKE_EVENT_TYPES.includes(input.event.type))
          woke = yield* wakeRunnerTurnWaitSteps(
            q,
            { runId: input.runId, generation: input.generation, commandId: command.id },
            at,
          );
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
        if ((yield* finishRunnerWorkSteps(q, runId, generation, now())) !== 1)
          throw new Error("Run assignment changed.");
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
