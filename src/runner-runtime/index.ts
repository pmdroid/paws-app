import { journal as journalLine, journalCaught, journalRejection } from "../journal";
import {
  closeSync,
  constants,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { totalmem } from "node:os";
import { prepareRepositorySnapshot } from "../acp";
import { gitFailureReason, isPermanentGitFailure, runGitHubGit } from "../git";
import { z } from "zod";
import { createHash, randomUUID } from "node:crypto";
import { RUNNER_ARTIFACT_CHUNK_BYTES } from "../runner-artifacts";
import { RUNNER_TRANSCRIPT_CHUNK_BYTES } from "../runner-transcripts";
import {
  AGENT_SESSION_CHUNK_BYTES,
  AGENT_SESSION_MAX_BYTES,
  AgentSessionFinishSchema,
  RestorableAgentSchema,
} from "../agent-sessions";
import {
  RunnerRequestError,
  isTemporaryFailure,
  type CodeHostRelay,
  type GitRelay,
  type RunnerDaemon,
  type RunnerGrant,
} from "../runner-daemon";
import {
  createWorkerSupervisor,
  RUNNER_AGENT_ENV_ROOT,
  publishRunnerHelperRepository,
  publishRunnerJob,
  runnerHelperRepositories,
  readRunnerResultFile,
  readRunnerResultRange,
  removeRunnerJob,
  type RunnerBrokerClient,
  type RunnerSkillInstaller,
  type RunnerSpool,
  type RunnerResults,
} from "../runner-execution";
import {
  publishRunnerAnswer,
  runnerFollowUpRequestId,
  runnerHandoverRequestId,
  RUNNER_PRESERVE_STALLED_ID,
  runnerCheckpointRequestId,
  runnerCheckpointPublishedId,
  RUNNER_CODE_ADDRESS_ID,
  RUNNER_CODE_HOST_SOCKET_ID,
} from "../runner-answers";
import {
  CandidateRebaseConflict,
  RepositoryTimeoutError,
  createRunnerRepositories,
  type RunnerHandOver,
} from "../runner-repositories";
import {
  externalProvider,
  runnerCommandAccount,
  SIGN_IN_REFUSED,
  SIGN_IN_RETRY,
  creditedLeaseUntil,
  executionAuthorityUntil,
  PAWS_ALIVE_LEASE_SKEW_MS,
  RUNNER_AUTHORITY_STOP_MS,
  RUNNER_LEASE_GRACE_MS,
  isLeasedRunnerCommand,
  RUNNER_HANDOVER_LIMIT_MS,
  RUNNER_HELPER_REPOSITORIES,
  RunnerResultSchema,
  filesystemAlmostFull,
  type RunnerRepositoryCommand,
  type RunnerRepositoryCommandResult,
  type RunnerResult,
} from "../runner-protocol";
import {
  openExecutionJournal,
  readRunnerToolRequests,
  type Execution,
  type HandOver,
  type TerminalExecution,
} from "../runner-journal";
import {
  handOver,
  publicationAnswer,
  type HandOverChannel,
  type PublicationAnswer,
} from "./hand-over";
import { openRunnerRuntimeInventory } from "./runtimes";
export {
  installedAgent,
  openRunnerAgents,
  RUNNER_AGENT_REQUESTS,
  RUNNER_AGENT_STATUS,
  RUNNER_AGENTS_BASE,
  type AgentHost,
  type RunnerAgents,
} from "./agents";
import type { RunnerAgents } from "./agents";

export { openRunnerRuntimeInventory, RUNNER_RUNTIME_INVENTORY_LIMIT } from "./runtimes";

class RemoteFailure extends Error {}
class GitHubFailure extends RemoteFailure {
  constructor(
    readonly operation: "clone" | "fetch",
    readonly detail: string,
  ) {
    super(`git ${operation}: ${detail}`);
  }
}
const PREPARATION_RETRY_MS = [10_000, 30_000, 60_000, 120_000];
const PREPARATION_LIMIT_MS = 40 * 60_000;
const snapshotEnv = (home: string) => ({
  PATH: "/usr/bin:/bin",
  HOME: home,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
});

const CANDIDATE_REBASES = 3;
const REBASE_HAND_OVERS = 3;
const CHECKPOINT_WAIT_MS = 60_000;

async function remote<T>(
  operation: () => Promise<T>,
  operationName?: "clone" | "fetch",
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (
      error instanceof RunnerRequestError &&
      error.status >= 400 &&
      error.status < 500 &&
      ![408, 429].includes(error.status)
    )
      throw error;
    if (operationName)
      throw new GitHubFailure(
        operationName,
        gitFailureReason("", error).replace(/https?:\/\/[^\s]+/gi, "[redacted]"),
      );
    throw new RemoteFailure(
      `Runner control plane is unavailable: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

const workerResult = z.object({
  executionId: z.string(),
  commandId: z.string(),
  run: RunnerResultSchema.omit({
    executionId: true,
    commandId: true,
    candidateSha: true,
    reviewText: true,
  }).strip(),
  candidateSha: RunnerResultSchema.shape.candidateSha,
  reviewText: RunnerResultSchema.shape.reviewText,
});
type AuthorizedRequest = <T>(operation: (token: string) => Promise<T>) => Promise<T>;
type FailureReason = NonNullable<RunnerResult["failureReason"]>;
class WorkerOutOfMemory extends Error {}
class WorkerStalled extends Error {}
const TRANSCRIPT_TAIL_INTERVAL_MS = 10_000;
const WORKER_STALL_MS = 10 * 60_000;
type Active = {
  execution: Execution;
  preparation?: {
    since: number;
    failures: number;
    outages: number;
    retryAt: number;
    error?: string;
  };
  interruption?: {
    reason: string;
    notify: boolean;
    recover?: boolean;
    failureReason?: FailureReason;
  };
  restoring?: Promise<void>;
  abort: AbortController;
  deadline: number;
  accountedAt: number;
  idleMs: number;
  workMs: number;
  workLimitMs: number;
  stallDeadline?: number;
  agreedAt?: number;
  agreedWallAt?: number;
  serverAliveAt?: number;
  serverLeaseUntil?: number;
  offlineBudgetMs?: number;
  grant?: RunnerGrant;
  grantedAt?: number;
  task?: Promise<void>;
  delivering?: Promise<void>;
  transcript?: { lastUploadAt: number; tailEnd?: number; tailsDisabled?: boolean };
  deliveryRetry?: { tries: number; at: number };
  lastEventAt?: number;
  preserveUntil?: number;
  agentExit?: { marker: string; at: number };
  stopped?: Promise<void>;
  dispatching?: Promise<void>;
  teardownConfirmed?: boolean;
  cleanupSince?: number;
  quiesced?: Promise<void>;
  resuming?: Promise<void>;
  followUps?: number;
  restarts?: number;
  repositories?: {
    offset: number;
    requested: Set<string>;
    adding?: Promise<void>;
  };
  runtimesRecorded?: boolean;
  sessionTries?: number;
  handover?: { pending?: number; sent: number };
  checkpoints?: { asked: number; sent: number };
  handedOver?: { sequence: number; offset: number };
  checkpointsPublished?: number;
  code?: ReturnType<GitRelay["open"]>;
  hostRead?: Promise<Awaited<ReturnType<CodeHostRelay["open"]>> | null>;
};

const SessionMetadataSchema = AgentSessionFinishSchema.omit({
  generation: true,
  agentVersion: true,
}).extend({ agent: RestorableAgentSchema });
const SESSION_UPLOAD_TRIES = 5;
const signInFailure = (error: unknown) =>
  error instanceof Error && error.message === SIGN_IN_REFUSED ? SIGN_IN_REFUSED : SIGN_IN_RETRY;
const LEASE_PASSED = "lease deadline passed";
const fencedRefusal = (error: unknown): error is RunnerRequestError =>
  error instanceof RunnerRequestError &&
  (error.status === 409 || (error.status === 403 && /\bfenced\b/i.test(error.reason ?? "")));
const permanentRefusal = (error: unknown): error is RunnerRequestError =>
  error instanceof RunnerRequestError &&
  error.status >= 400 &&
  error.status < 500 &&
  ![401, 403, 408, 409, 425, 429].includes(error.status);

export async function openRunnerRuntime(options: {
  root: string;
  daemon: Pick<
    RunnerDaemon,
    | "status"
    | "heartbeat"
    | "pollCommands"
    | "pendingCommands"
    | "acknowledgeCommand"
    | "issueRunGrant"
    | "sendEvent"
    | "answers"
    | "postResult"
    | "gitRelay"
    | "uploadArtifact"
    | "uploadTranscript"
    | "finishTranscript"
    | "uploadBundle"
    | "finishBundle"
    | "bundlePublication"
  > &
    Partial<
      Pick<
        RunnerDaemon,
        | "readInputs"
        | "followUps"
        | "uploadSession"
        | "finishSession"
        | "readSession"
        | "repositoryCommandGrant"
        | "postRepositoryCommandResult"
        | "codeHostRelay"
        | "addedRepository"
        | "carriesCredential"
        | "restoreCredentials"
        | "prepareCredentials"
        | "releaseCredentials"
        | "filesystems"
      >
    >;
  spool: RunnerSpool;
  results: RunnerResults;
  repositoryRoot: string;
  home: string;
  broker?: RunnerBrokerClient;
  skills?: RunnerSkillInstaller;
  agents?: RunnerAgents;
  onFinishedRuns?: (runIds: readonly string[]) => void;
  networkGit?: Parameters<typeof createRunnerRepositories>[0]["networkGit"];
  agentRoot?: string;
  now?: () => number;
  monotonic?: () => number;
  onError?: (error: Error) => void;
  // Why: Read before admitting work, so a lowered value holds back new work without stopping any.
  concurrency?: number | (() => number);
  stopWaitMs?: number;
  cleanupAttemptMs?: number;
  cleanupRetryMs?: number;
  deliveryWaitMs?: number;
  sessionRetryMs?: number;
  resultRetryMs?: number;
}) {
  if (options.daemon.status().phase !== "paired")
    throw new Error("Runner must be paired before execution");
  const journal = openExecutionJournal(options.root);
  let closed = false;
  const resultDeliveries = new Map<string, Promise<void>>();
  const resultRetries = new Map<string, { tries: number; at: number; message: string }>();
  const broker =
    options.broker ??
    createWorkerSupervisor({
      stateRoot: join(options.root, "workers"),
      spool: options.spool,
      results: options.results,
      skills: options.skills,
      restoreCredentials: (id) => options.daemon.restoreCredentials?.(id),
      prepareCredentials: async (id) => options.daemon.prepareCredentials?.(id),
    });
  const now = options.now ?? Date.now;
  const monotonic = options.monotonic ?? (() => performance.now());
  const report = (error?: unknown) =>
    options.onError?.(
      error instanceof Error ? error : new Error("Runner runtime operation failed"),
    );
  const cleanupAttemptMs = options.cleanupAttemptMs ?? 30_000;
  const cleanupRetryMs = options.cleanupRetryMs ?? 5_000;
  const closing = new AbortController();
  const stopCalls = new Map<string, Promise<void>>();
  const degraded = new Set<string>();
  const attemptWaiters = new Map<string, (() => void)[]>();
  function attemptSettled(id: string) {
    return new Promise<void>((resolve) => {
      attemptWaiters.set(id, [...(attemptWaiters.get(id) ?? []), resolve]);
    });
  }
  function wakeAttemptWaiters(id: string) {
    for (const resolve of attemptWaiters.get(id) ?? []) resolve();
    attemptWaiters.delete(id);
  }
  const runtimes = openRunnerRuntimeInventory({ root: options.root, now, onError: report });
  function collectRuntimes(entry: Active) {
    if (entry.runtimesRecorded) return;
    let raw: Buffer;
    try {
      raw = readRunnerResultFile(options.results, entry.execution.id, "runtimes.json");
    } catch (error) {
      journalCaught(
        error,
        "runner-runtime.collectRuntimes.readRunnerResultFile",
        entry.execution.command.itemId,
        "optional file may be absent",
      );
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        entry.runtimesRecorded = true;
        report(error);
      }
      return;
    }
    entry.runtimesRecorded = true;
    try {
      runtimes.record(JSON.parse(raw.toString("utf8")));
    } catch (caughtError1) {
      journalCaught(
        caughtError1,
        "runner-runtime.collectRuntimes.record",
        entry.execution.command.itemId,
      );
      report(new Error("Runner worker reported an invalid runtime list."));
    }
  }
  const deniedReported = new Set<string>();
  let unsupportedCloseoutChecksReported = false;
  const stopWaitMs = options.stopWaitMs ?? 5_000;
  const settle = (work: readonly (Promise<unknown> | undefined)[], waitMs = stopWaitMs) =>
    Promise.race([
      Promise.allSettled(work),
      new Promise<void>((resolve) => setTimeout(resolve, waitMs).unref?.()),
    ]);
  const restored = journal.executions(true);
  const historical = [
    ...restored.filter((execution) => journal.resultPending(execution.id)),
    ...journal.unconfirmedTerminations(),
  ];
  const resumed: Execution[] = [];
  const recovering: { execution: Execution; refused: boolean }[] = [];
  for (const previous of restored) {
    if (journal.resultPending(previous.id)) continue;
    const publication =
      previous.phase === "publishing" || previous.phase === "cleaning"
        ? journal.publication(previous.id)
        : undefined;
    if (publication && publication.refused === undefined) {
      if (previous.phase !== "publishing") {
        journal.phase(previous.id, "publishing");
        previous.phase = "publishing";
      }
      resumed.push(previous);
    } else recovering.push({ execution: previous, refused: Boolean(publication) });
  }
  const concurrency = () =>
    z
      .number()
      .int()
      .min(1)
      .max(16)
      .parse(
        typeof options.concurrency === "function"
          ? options.concurrency()
          : (options.concurrency ?? 1),
      );
  concurrency();
  const active = new Map<string, Active>();
  let ticking: Promise<void> | undefined;
  let pulsing: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;
  const leases = new Map<string, number>();
  const serverExpiry = new Map<string, number>();
  let unreachable = false;
  let advertisedBudget: number | undefined;
  let advertisedAliveAt: number | undefined;
  let agreedPulseAt: number | undefined;
  let agreedWallAt: number | undefined;
  const key = (command: { runId: string; generation: number }) =>
    `${command.runId}:${command.generation}`;
  for (const execution of resumed) {
    report(
      new Error(
        `Runner resumes publishing the finished turn of execution ${execution.id} for run ${execution.command.runId} after a restart`,
      ),
    );
    const restoring = stopRestored(execution);
    active.set(key(execution.command), {
      execution,
      abort: new AbortController(),
      deadline: monotonic(),
      accountedAt: monotonic(),
      idleMs: 0,
      workMs: 0,
      workLimitMs: Math.max(0, execution.command.expiresAt - now()),
      restoring,
      dispatching: restoring,
    });
  }
  async function stopRestored(execution: Execution) {
    await confirmStop(execution).catch((error) =>
      journalCaught(error, "runner-runtime.restore.stop", execution.command.itemId),
    );
  }
  function stopCall(id: string) {
    const existing = stopCalls.get(id);
    if (existing) return existing;
    const call = Promise.resolve().then(() => broker.stop(id));
    stopCalls.set(id, call);
    const forget = () => {
      if (stopCalls.get(id) === call) stopCalls.delete(id);
    };
    call.then(forget, forget);
    return call;
  }
  function bounded(call: Promise<void>) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      call,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`the worker stop did not finish within ${cleanupAttemptMs} ms`)),
          cleanupAttemptMs,
        );
        timer.unref?.();
      }),
    ]).finally(() => clearTimeout(timer));
  }
  function pause(ms: number, wake?: Promise<void>) {
    return new Promise<void>((resolve) => {
      const timer = setTimeout(done, ms);
      timer.unref?.();
      function done() {
        clearTimeout(timer);
        closing.signal.removeEventListener("abort", done);
        resolve();
      }
      closing.signal.addEventListener("abort", done, { once: true });
      wake?.then(done, done);
    });
  }
  async function confirmStop(execution: TerminalExecution) {
    journal.cleanupStarted(execution.id, now());
    for (let failures = 0; ; failures++) {
      const call = stopCall(execution.id);
      try {
        await bounded(call);
        break;
      } catch (error) {
        journalCaught(error, "runner-runtime.cleanup.stop", execution.command.itemId);
        const message = error instanceof Error ? error.message : String(error);
        journal.cleanupFailed(execution.id, message, now());
        degraded.add(execution.id);
        wakeAttemptWaiters(execution.id);
        if (failures === 0)
          report(
            new Error(
              `Runner could not confirm that execution ${execution.id} for run ${execution.command.runId} stopped: ${message}. It keeps the slot and retries.`,
            ),
          );
        if (closed) throw error;
        const pending = stopCalls.get(execution.id) === call;
        await pause(
          Math.min(60_000, cleanupRetryMs * 2 ** Math.min(failures, 4)),
          pending ? call : undefined,
        );
        if (closed) throw error;
      }
    }
    degraded.delete(execution.id);
    wakeAttemptWaiters(execution.id);
    const failed = journal.cleanupDone(execution.id);
    if (failed)
      report(
        new Error(
          `Runner confirmed that execution ${execution.id} for run ${execution.command.runId} stopped after ${failed} failed cleanup attempts`,
        ),
      );
  }
  function accountWork(entry: Active) {
    const at = monotonic();
    const elapsed = Math.max(0, at - entry.accountedAt);
    entry.accountedAt = at;
    const working =
      entry.execution.phase === "running" &&
      !entry.abort.signal.aborted &&
      broker.alive?.(entry.execution.id) !== false &&
      !journal.waiting(entry.execution.id);
    if (working) entry.workMs += elapsed;
    else if (entry.offlineBudgetMs !== undefined) {
      entry.idleMs += elapsed;
      entry.deadline += elapsed;
    }
  }
  function holdOffline(entry: Active) {
    accountWork(entry);
    if (
      !unreachable ||
      entry.offlineBudgetMs === undefined ||
      entry.agreedAt === undefined ||
      entry.agreedWallAt === undefined ||
      entry.serverAliveAt === undefined ||
      entry.serverLeaseUntil === undefined
    )
      return;
    const elapsed = Math.max(0, monotonic() - entry.agreedAt - entry.idleMs);
    const credited = creditedLeaseUntil({
      leaseUntil: entry.serverLeaseUntil,
      expiresAt: entry.execution.command.expiresAt,
      aliveAt: entry.serverAliveAt,
      now: entry.agreedWallAt + elapsed,
      budgetMs: entry.offlineBudgetMs,
      skewMs: PAWS_ALIVE_LEASE_SKEW_MS,
    });
    const authorityUntil = executionAuthorityUntil({
      renewedAt: entry.serverLeaseUntil,
      leaseUntil: entry.serverLeaseUntil,
      expiresAt: entry.execution.command.expiresAt,
      aliveAt: entry.serverAliveAt,
      budgetMs: entry.offlineBudgetMs,
    });
    entry.deadline = Math.min(
      entry.agreedAt + entry.idleMs + Math.max(0, credited - entry.agreedWallAt),
      entry.agreedAt +
        Math.max(0, authorityUntil - entry.serverLeaseUntil) -
        RUNNER_AUTHORITY_STOP_MS -
        RUNNER_LEASE_GRACE_MS,
    );
  }
  async function grant(entry: Active) {
    check(entry);
    /* Why: Renewed halfway through its lifetime: a busy Paws can take many seconds to answer a
     * request, and a grant that expires while the request waits refuses it with 403.
     */
    const at = now();
    if (
      !entry.grant ||
      entry.grant.expiresAt <= at + 5000 ||
      at >= (entry.grantedAt ?? at) + (entry.grant.expiresAt - (entry.grantedAt ?? at)) / 2
    ) {
      const value = await remote(() =>
        options.daemon.issueRunGrant(entry.execution.command.runId, {
          commandId: entry.execution.command.id,
          generation: entry.execution.command.generation,
        }),
      );
      check(entry);
      entry.grant = value;
      entry.grantedAt = at;
    }
    return entry.grant.token;
  }
  async function withGrant<T>(entry: Active, request: (token: string) => Promise<T>): Promise<T> {
    const first = await grant(entry);
    try {
      return await remote(() => request(first));
    } catch (error) {
      if (!(error instanceof RunnerRequestError) || error.status !== 403) throw error;
      journalCaught(
        error,
        "runner-runtime.withGrant.refused",
        entry.execution.command.itemId,
        "the run grant was refused; renewing it once",
      );
      entry.grant = undefined;
      const renewed = await grant(entry);
      return await remote(() => request(renewed));
    }
  }
  function runChannel(entry: Active, runId: string): HandOverChannel {
    const { daemon } = options;
    const send = async <T>(request: (token: string) => Promise<T>) => {
      const answer = await withGrant(entry, request).catch((error: unknown) => {
        // Why: Only a Paws without this route answers 404. The commits wait until it has one.
        if (!(error instanceof RunnerRequestError) || error.status !== 404) throw error;
        throw new RemoteFailure("Paws can't take commits from this runner yet", { cause: error });
      });
      check(entry);
      return answer;
    };
    return {
      upload: (chunk) => send((token) => daemon.uploadBundle({ runId }, chunk, token)),
      finish: (finish) => send((token) => daemon.finishBundle({ runId }, finish, token)),
      publication: (id) => send((token) => daemon.bundlePublication({ runId }, id, token)),
      signal: entry.abort.signal,
    };
  }
  const rebasedBundle = (id: string) => join(options.root, `rebased-${id}.bundle`);
  const flushToDisk = (path: string) => {
    const fd = openSync(path, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  };
  // Why: The journal names this file next, so after a power cut it has to be there in full.
  function saveBundle(path: string, bundle: Buffer) {
    writeFileSync(`${path}.new`, bundle, { mode: 0o600 });
    flushToDisk(`${path}.new`);
    renameSync(`${path}.new`, path);
    flushToDisk(options.root);
  }
  /* Invariant: The journal holds every step before the next one starts, so a restarted runner asks
   * for the same receipt again instead of handing the commits over twice.
   */
  async function publishCandidate(
    entry: Active,
    result: RunnerResult,
    earlier: HandOver | undefined,
  ): Promise<{ head: string } | { failure: string }> {
    const { id, command } = entry.execution;
    const { candidateSha, reviewText: _r, missingObjects: _m, ...outcome } = result;
    if (command.type !== "run" || !candidateSha) throw new Error("Unsafe candidate handoff");
    const { runId, generation } = command;
    const { baseSha } = command.repository;
    const account = command.account ?? result.account;
    const channel = runChannel(entry, runId);
    const worked = () => readRunnerResultFile(options.results, id, "candidate.bundle");
    let next: HandOver = earlier ?? { sequence: 0, sha: candidateSha };
    for (;;) {
      const { sequence, sha } = next;
      if (!next.receiptId) {
        if (entry.handedOver?.sequence !== sequence) entry.handedOver = { sequence, offset: 0 };
        const receiptId = await handOver(
          channel,
          {
            ...{ kind: "candidate", generation, sequence, baseSha, candidateSha: sha },
            outcome: { ...outcome, ...(account && { account }) },
          },
          sequence ? readFileSync(rebasedBundle(id)) : worked(),
          entry.handedOver,
        );
        next = { sequence, sha, receiptId };
        journal.handedOver(id, next);
        journalLine(`candidate handed off item=${command.itemId} run=${runId} sha=${sha}`);
      }
      const answer = await publicationAnswer(channel, next.receiptId!);
      if (answer!.state === "published") return { head: answer!.head };
      if (answer!.state === "refused")
        return { failure: `Paws refused to publish the candidate: ${answer!.message}` };
      const onto = answer!.head;
      if (!onto) return { failure: "the branch of the candidate no longer exists" };
      if (sequence >= CANDIDATE_REBASES)
        return { failure: `the branch moved ${sequence + 1} times while Paws published to it` };
      const original = { bundle: worked(), sha: candidateSha, onto };
      let rebased: RunnerHandOver;
      try {
        rebased = await repositories.rebaseCandidate(command, original, entry.abort.signal);
      } catch (error) {
        if (!(error instanceof CandidateRebaseConflict)) throw error;
        journalCaught(error, "runner-runtime.publishCandidate.rebase", command.itemId);
        const files = error.files.length ? ` in ${error.files.join(", ")}` : "";
        return {
          failure: `the branch moved, and rebasing the candidate onto it conflicted${files}`,
        };
      }
      check(entry);
      saveBundle(rebasedBundle(id), rebased.bundle);
      next = { sequence: sequence + 1, sha: rebased.sha };
      journal.handedOver(id, next);
    }
  }
  function workerFile(
    id: string,
    name: "result.json" | "agent-state.txt" | "events.jsonl" | "closeout-output.json",
  ) {
    try {
      return readRunnerResultFile(options.results, id, name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") report(error);
    }
  }
  function ingestWorkerJournal(id: string, bytes: Buffer) {
    return journal.ingest(id, bytes, () => workerFile(id, "closeout-output.json"));
  }
  // Security: The address reads this run's repository only and ends with the run.
  async function codeAddress(entry: Active) {
    const { command } = entry.execution;
    if (!command.repository) throw new Error("Runner work has no repository");
    const { runId, generation } = command;
    const repository = command.repository.id;
    const opening = (entry.code ??= remote(() =>
      options.daemon.gitRelay.open({ kind: "run", runId, generation, repository }),
    ));
    try {
      return (await opening).url;
    } catch (error) {
      if (entry.code === opening) entry.code = undefined;
      throw error;
    }
  }
  async function closeCode(entry: Active) {
    const { code } = entry;
    entry.code = undefined;
    await (await code)?.close();
  }
  const hostReadFolder = (id: string) =>
    join(options.agentRoot ?? RUNNER_AGENT_ENV_ROOT, `${id}.gh`);
  // Why: A turn without the socket still does its work, so a failure to open it stops nothing.
  function openHostRead(entry: Active) {
    const { command, id } = entry.execution;
    const relay = options.daemon.codeHostRelay;
    if (command.type !== "run" || !command.githubRead || !relay) return null;
    const { runId, generation, itemId } = command;
    return (entry.hostRead ??= relay
      .open({ runId, generation }, { directory: hostReadFolder(id) })
      .catch((error: unknown) => {
        journalCaught(error, "runner-runtime.openHostRead", itemId);
        return null;
      }));
  }
  async function closeHostRead(entry: Active) {
    const { command, id } = entry.execution;
    const { hostRead } = entry;
    if (command.type !== "run" || !command.githubRead) return;
    entry.hostRead = Promise.resolve(null);
    await (await hostRead)?.close();
    await rm(hostReadFolder(id), { recursive: true, force: true });
  }
  function retire(entry: Active) {
    active.delete(key(entry.execution.command));
    const command = entry.execution.command;
    void closeCode(entry).catch(
      journalRejection("runner-runtime.retire.closeCode", report, command.itemId),
    );
    void closeHostRead(entry).catch(
      journalRejection("runner-runtime.retire.closeHostRead", report, command.itemId),
    );
    releaseJob(entry.execution);
  }
  function releaseJob(execution: Execution) {
    if (
      journal.resultPending(execution.id) ||
      active.get(key(execution.command))?.execution.id === execution.id
    )
      return;
    try {
      rmSync(rebasedBundle(execution.id), { force: true });
      removeRunnerJob(options.spool, execution.id);
      broker.discard?.(execution.id);
    } catch (error) {
      journalCaught(error, "runner-runtime.releaseJob", execution.command.itemId);
    }
  }
  async function addRepository(entry: Active, repository: string) {
    const command = entry.execution.command;
    const listed = runnerHelperRepositories(options.spool, entry.execution.id).find(
      (added) => added.repository === repository,
    );
    if (listed) return { path: listed.path, commit: listed.commit };
    const requested = entry.repositories!.requested;
    if (!requested.has(repository) && requested.size >= RUNNER_HELPER_REPOSITORIES)
      throw new Error("Runner run repository limit reached");
    requested.add(repository);
    const { runId, generation } = command;
    const { addedRepository } = options.daemon;
    if (!addedRepository) throw new Error("Runner added repositories are unavailable");
    const { commit } = await withGrant(entry, (token) =>
      addedRepository(runId, generation, token, repository),
    );
    check(entry);
    const [owner, repo] = repository.split("/") as [string, string];
    const workspace = join(options.repositoryRoot, `added-${entry.execution.id}`, owner, repo);
    const env = snapshotEnv(options.home);
    const code = await options.daemon.gitRelay.open({ kind: "run", runId, generation, repository });
    try {
      const prepared = await prepareRepositorySnapshot({
        owner,
        repo,
        remoteUrl: code.url,
        workspace,
        commit,
        maxArchiveBytes: 536_870_912,
        signal: entry.abort.signal,
        env,
        async networkGit(args) {
          await (options.networkGit ?? runGitHubGit)({
            operation: "clone",
            remoteUrl: code.url,
            token: null,
            cwd: options.repositoryRoot,
            dest: args.at(-1)!,
            env,
            signal: entry.abort.signal,
          });
          return "";
        },
      });
      check(entry);
      const path = publishRunnerHelperRepository(options.spool, entry.execution.id, {
        repository,
        commit: prepared.commit,
        snapshot: prepared.path,
      });
      return { path, commit: prepared.commit };
    } finally {
      await code.close();
      await rm(join(options.repositoryRoot, `added-${entry.execution.id}`), {
        recursive: true,
        force: true,
      });
    }
  }
  async function answerRepositories(entry: Active) {
    const repositories = entry.repositories!;
    let raw: Buffer;
    try {
      raw = readRunnerResultFile(options.results, entry.execution.id, "events.jsonl");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return;
    }
    const read = readRunnerToolRequests(raw, repositories.offset);
    repositories.offset = read.offset;
    for (const request of read.repositories) {
      if (entry.abort.signal.aborted) return;
      let answer: { path: string; commit: string } | { error: string };
      try {
        answer = await addRepository(entry, request.repository);
      } catch (error) {
        journalCaught(error, "runner-runtime.answerRepositories.add", null);
        answer = { error: `Paws could not add ${request.repository}.` };
      }
      publishRunnerAnswer(options.spool, entry.execution.id, {
        requestId: request.requestId,
        answer: JSON.stringify(answer),
      });
    }
  }
  async function interrupt(
    entry: Active,
    reason: string,
    notify = false,
    recover = false,
    failureReason?: FailureReason,
  ) {
    const first = !entry.abort.signal.aborted;
    entry.abort.abort();
    if (first && entry.execution.command.type === "checks")
      journalCaught(
        new Error(reason),
        "runner-runtime.interrupt.checks",
        entry.execution.command.itemId,
      );
    else if (first)
      report(
        new Error(
          `Runner interrupted execution ${entry.execution.id} for run ${entry.execution.command.runId}: ${reason}`,
        ),
      );
    entry.interruption ??= { reason, notify, recover, failureReason };
    entry.cleanupSince ??= monotonic();
    journal.phase(entry.execution.id, "cleaning");
    entry.execution.phase = "cleaning";
    entry.stopped ??= (async () => {
      await quiesce(entry);
      releaseCredentials(entry.execution);
      const intent = entry.interruption!;
      const publication =
        !intent.recover && !journal.hasResult(entry.execution.id)
          ? journal.publication(entry.execution.id)
          : undefined;
      if (publication && closed) {
        journal.phase(entry.execution.id, "publishing");
        entry.execution.phase = "publishing";
        return;
      }
      if (intent.recover && !intent.notify)
        await recoverInterrupted(entry.execution, intent.failureReason);
      else if (publication && (!intent.notify || intent.reason === LEASE_PASSED)) {
        journal.refusePublication(entry.execution.id, intent.reason);
        report(
          new Error(
            `Runner kept the finished turn of execution ${entry.execution.id} for run ${entry.execution.command.runId} without delivering it: ${intent.reason}`,
          ),
        );
      } else if (intent.notify) await fail(entry.execution, intent.reason, intent.failureReason);
      journal.phase(entry.execution.id, "interrupted");
      entry.execution.phase = "interrupted";
      entry.teardownConfirmed = true;
    })().catch((error) => {
      entry.stopped = undefined;
      throw error;
    });
    await entry.stopped;
  }
  async function fail(execution: Execution, reason: string, failureReason?: FailureReason) {
    const { command } = execution;
    if (journal.hasResult(execution.id)) return deliverResult(execution);
    if (command.type !== "run" && command.type !== "review" && command.type !== "checks") return;
    const authRequired = command.type !== "checks" && reason === SIGN_IN_REFUSED;
    const tail = (
      failureReason === "preparation_failed" || authRequired || reason === SIGN_IN_RETRY
        ? ""
        : (broker.log?.(execution.id) ?? "")
    )
      .replace(/gh[opsu]_[A-Za-z0-9]{10,}/g, "[redacted]")
      .replace(/:\/\/[^\s/@]+@/g, "://[redacted]@");
    releaseCredentials(execution);
    const full = /ENOSPC/.test(`${reason}\n${tail}`)
      ? (options.daemon.filesystems?.() ?? []).flatMap((fs) => filesystemAlmostFull(fs) ?? [])
      : [];
    const stopped = full.length ? `${reason} (${full.join(", ")})` : reason;
    let candidateSha: string | undefined;
    if (failureReason === "worker_stalled" && command.type === "run") {
      const raw = workerFile(execution.id, "events.jsonl");
      if (raw) await ingestWorkerJournal(execution.id, raw);
      const checkpoint = journal
        .pending(execution.id)
        .findLast(
          ({ event }) => event.type === "checkpoint" && event.sha && event.dropped === undefined,
        )?.event;
      if (checkpoint?.type === "checkpoint") candidateSha = checkpoint.sha;
    }
    journal.saveResult(
      execution.id,
      RunnerResultSchema.parse({
        executionId: execution.id,
        commandId: command.id,
        role: command.type === "review" ? "reviewer" : "implementer",
        stopReason: "error",
        timedOut: false,
        cancelled: false,
        authRequired,
        agentExited: true,
        errorMessage:
          `The runner stopped this run: ${stopped}.${tail ? `\n\nLast worker output:\n${tail}` : ""}`.slice(
            0,
            16_384,
          ),
        ...(candidateSha ? { candidateSha } : {}),
        ...(failureReason ? { failureReason } : {}),
      }),
      true,
    );
    await broker.resetUnit?.(execution.id);
    await deliverResult(execution);
  }
  function releaseCredentials(execution: Execution) {
    options.daemon.releaseCredentials?.(execution.command.id);
  }
  function readWorkerResult(execution: Execution) {
    const worker = workerResult.parse(
      JSON.parse(
        readRunnerResultFile(options.results, execution.id, "result.json").toString("utf8"),
      ),
    );
    if (
      worker.executionId !== execution.id ||
      worker.commandId !== execution.command.id ||
      worker.run.role !== (execution.command.type === "review" ? "reviewer" : "implementer")
    )
      throw new Error("Runner result identity mismatch");
    return worker;
  }
  async function recoverInterrupted(execution: Execution, failureReason?: FailureReason) {
    releaseCredentials(execution);
    let worker: z.infer<typeof workerResult> | undefined;
    try {
      worker = readWorkerResult(execution);
    } catch (error) {
      journalCaught(
        error,
        "runner-runtime.recoverInterrupted.readWorkerResult",
        execution.command.itemId,
        "optional file may be absent",
      );
      const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
      if (!missing || failureReason) {
        await fail(execution, "the runner restarted without a valid worker result", failureReason);
        return;
      }
    }
    const { run } = worker ?? {};
    if (
      run &&
      (run.stopReason !== "end_turn" ||
        run.errorMessage !== undefined ||
        run.authRequired ||
        run.timedOut ||
        run.cancelled)
    ) {
      journal.saveResult(
        execution.id,
        RunnerResultSchema.parse({
          ...run,
          executionId: execution.id,
          commandId: execution.command.id,
        }),
        true,
      );
      await broker.resetUnit?.(execution.id);
      return;
    }
    report(
      new Error(
        `Runner interrupted execution ${execution.id} for run ${execution.command.runId}: the runner restarted; Paws recovers the run from its branch`,
      ),
    );
    journal.phase(execution.id, "interrupted");
  }
  function deliverResult(execution: Execution): Promise<void> {
    if (closed) return Promise.resolve();
    if ((resultRetries.get(execution.id)?.at ?? 0) > monotonic()) return Promise.resolve();
    const current = resultDeliveries.get(execution.id);
    if (current) return current;
    const delivery = sendResult(execution)
      .finally(() => resultDeliveries.delete(execution.id))
      .then(pulseAfterResult);
    resultDeliveries.set(execution.id, delivery);
    return delivery;
  }
  // Why: An issue VM sleeps only on a heartbeat newer than its last result, so send one now instead of at the next tick.
  function pulseAfterResult() {
    void (pulsing ?? Promise.resolve())
      .then(pulse, pulse)
      .catch(journalRejection("runner-runtime.pulseAfterResult", report, null));
  }
  async function sendResult(execution: Execution) {
    const { command } = execution;
    const pending = journal.pendingResult(execution.id);
    if (!pending) return;
    let credential: RunnerGrant | undefined;
    let issuedAt = 0;
    let granting = false;
    let publishing = false;
    let posting = false;
    const token = async () => {
      const at = now();
      if (
        !credential ||
        credential.expiresAt <= at + 5000 ||
        at >= issuedAt + (credential.expiresAt - issuedAt) / 2
      ) {
        granting = true;
        credential = await options.daemon.issueRunGrant(command.runId, {
          commandId: command.id,
          generation: command.generation,
        });
        granting = false;
        issuedAt = at;
      }
      return credential.token;
    };
    const request: AuthorizedRequest = async (operation) => {
      for (let attempt = 0; ; attempt++) {
        if (closed) throw new RemoteFailure("Runner stopping");
        const sent = await token();
        if (closed) throw new RemoteFailure("Runner stopping");
        try {
          const value = await operation(sent);
          if (closed) throw new RemoteFailure("Runner stopping");
          return value;
        } catch (error) {
          if (!(error instanceof RunnerRequestError) || error.status !== 403) throw error;
          const grantExpired =
            now() >= credential!.expiresAt || /grant.*(invalid|expired)/i.test(error.reason ?? "");
          credential = undefined;
          if (attempt) {
            if (grantExpired) throw new RemoteFailure("Delivery grant expired");
            throw error;
          }
        }
      }
    };
    try {
      const result = pending.result;
      if (result.failureReason === "preparation_failed") {
        for (const delivery of journal.pending(execution.id)) {
          if (delivery.event.type !== "preparation") break;
          await request((sent) =>
            options.daemon.sendEvent(
              { runId: command.runId, generation: command.generation, ...delivery },
              sent,
            ),
          );
          journal.sent(execution.id, delivery.sequence);
        }
      }
      if (pending.failure) await prepareFailure(execution, token, request);
      let publishedResult = result;
      if (pending.failure && command.type === "run" && result.candidateSha) {
        const sha = result.candidateSha;
        let bundle: Buffer | undefined;
        try {
          bundle = readRunnerResultFile(options.results, execution.id, `checkpoint-${sha}.bundle`);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          journalCaught(
            error,
            "runner-runtime.sendResult.missingCheckpointBundle",
            command.itemId,
            "checkpoint bundle missing on disk; posting failure result without candidateSha",
          );
          const { candidateSha: _dropped, ...withoutCandidate } = result;
          publishedResult = withoutCandidate;
        }
        if (bundle !== undefined) {
          publishing = true;
          const head = await publishFailedRun(command, { bundle, sha }, request);
          publishing = false;
          const { candidateSha: _sha, ...withoutCandidate } = result;
          publishedResult = head ? { ...withoutCandidate, candidateSha: head } : withoutCandidate;
        }
      }
      posting = true;
      await request((sent) =>
        options.daemon.postResult(
          command.runId,
          command.generation,
          "account" in command && command.account
            ? { ...publishedResult, account: command.account }
            : publishedResult,
          sent,
        ),
      );
      journal.resultAccepted(execution.id);
      journal.phase(execution.id, pending.failure ? "interrupted" : "complete");
      resultRetries.delete(execution.id);
    } catch (error) {
      if (closed) return;
      const refused = (granting || publishing || posting) && fencedRefusal(error);
      if (refused) {
        journal.resultRejected(execution.id);
        journal.phase(execution.id, "interrupted");
        resultRetries.delete(execution.id);
        report(
          command.type === "checks"
            ? error
            : new Error(
                `Paws refused the stored result for execution ${execution.id}: ${error.message}`,
              ),
        );
      } else if ((granting || publishing || posting) && permanentRefusal(error)) {
        const reason = `HTTP ${error.status}${error.reason ? `: ${error.reason}` : ""}`;
        journal.resultUndeliverable(execution.id, reason);
        journal.phase(execution.id, "interrupted");
        resultRetries.delete(execution.id);
        report(
          new Error(
            `Paws cannot accept the stored result for execution ${execution.id} of run ${command.runId} (${reason}); the runner keeps it and stops retrying`,
          ),
        );
      } else {
        const previous = resultRetries.get(execution.id);
        const message =
          error instanceof RunnerRequestError
            ? `${error.status}:${error.method}:${error.path}`
            : String(error).replace(/after \d+ ms/g, "");
        const tries = (previous?.tries ?? 0) + 1;
        resultRetries.set(execution.id, {
          tries,
          message,
          at:
            monotonic() +
            Math.min(
              60_000,
              (options.resultRetryMs ?? options.sessionRetryMs ?? 1000) *
                2 ** Math.min(tries - 1, 6),
            ),
        });
        if (message !== previous?.message) report(error);
      }
    }
    releaseJob(execution);
  }
  // Why: The result of a failed run matters more than its commits, so a refusal does not hold it.
  async function publishFailedRun(
    command: Extract<Execution["command"], { type: "run" }>,
    { bundle, sha }: RunnerHandOver,
    request: AuthorizedRequest,
  ): Promise<string | undefined> {
    const { runId, generation } = command;
    const { baseSha } = command.repository;
    const { daemon } = options;
    const channel: HandOverChannel = {
      upload: (chunk) => request((token) => daemon.uploadBundle({ runId }, chunk, token)),
      finish: (finish) => request((token) => daemon.finishBundle({ runId }, finish, token)),
      publication: (id) => request((token) => daemon.bundlePublication({ runId }, id, token)),
      signal: closing.signal,
    };
    const commits = { kind: "failed_run", generation, sequence: 0, baseSha } as const;
    let refused: unknown;
    try {
      const receipt = await handOver(
        channel,
        { ...commits, candidateSha: sha, outcome: null },
        bundle,
      );
      const answer = (await publicationAnswer(channel, receipt))!;
      if (answer.state === "published") return answer.head;
      refused = new Error(
        answer.state === "moved" ? "The branch moved" : `Paws refused them: ${answer.message}`,
      );
    } catch (error) {
      const transient =
        !(error instanceof RunnerRequestError) ||
        error.status >= 500 ||
        [408, 429].includes(error.status);
      if (transient || fencedRefusal(error)) throw error;
      refused = error;
    }
    journalCaught(
      refused,
      "runner-runtime.publishFailedRun",
      command.itemId,
      "the commits of the failed run were not published; posting its result without them",
    );
    return undefined;
  }
  async function prepareFailure(
    execution: Execution,
    token: () => Promise<string>,
    request: AuthorizedRequest,
  ) {
    const { command } = execution;
    if (command.type === "checks") return;
    try {
      if (!journal.transcriptSealed(execution.id)) {
        let raw: Buffer = Buffer.alloc(0);
        try {
          raw = readRunnerResultFile(options.results, execution.id, "events.jsonl");
        } catch (caughtError2) {
          journalCaught(caughtError2, "runner-runtime.fail.readRunnerResultFile", command.itemId);
        }

        await ingestWorkerJournal(execution.id, raw);
        let { offset, consumed } = journal.transcriptCursor(execution.id);
        while (offset < consumed) {
          const bytes = raw.subarray(
            offset,
            Math.min(offset + RUNNER_TRANSCRIPT_CHUNK_BYTES, consumed),
          );
          await request((sent) =>
            options.daemon.uploadTranscript(
              command.runId,
              {
                generation: command.generation,
                executionId: execution.id,
                offset,
                sha256: createHash("sha256").update(bytes).digest("hex"),
                data: bytes.toString("base64"),
              },
              sent,
            ),
          );
          journal.transcriptUploaded(execution.id, offset, offset + bytes.length);
          offset += bytes.length;
        }
        await request((sent) =>
          options.daemon.finishTranscript(
            command.runId,
            {
              generation: command.generation,
              executionId: execution.id,
              offset: consumed,
              sizeBytes: consumed,
              sha256: createHash("sha256").update(raw.subarray(0, consumed)).digest("hex"),
            },
            sent,
          ),
        );
        journal.sealTranscript(execution.id);
      }
    } catch (error) {
      if (
        !(error instanceof RunnerRequestError) ||
        error.status >= 500 ||
        [408, 429].includes(error.status) ||
        /grant.*(invalid|expired)/i.test(error.reason ?? "")
      )
        throw error;
    }
    for (let attempt = 1; ; attempt++) {
      try {
        await uploadSession(execution, token, undefined, request);
        break;
      } catch (error) {
        if (closed) throw error;
        if (!(error instanceof RemoteFailure) || attempt >= SESSION_UPLOAD_TRIES) {
          skipSession(execution, error);
          break;
        }
        await new Promise((resolve) =>
          setTimeout(resolve, (options.sessionRetryMs ?? 1000) * 2 ** (attempt - 1)),
        );
      }
    }
  }
  async function uploadSession(
    execution: Execution,
    token: () => Promise<string>,
    guard: () => void = () => undefined,
    request: AuthorizedRequest = async (operation) => operation(await token()),
  ) {
    const { command } = execution;
    if (command.type !== "run" || !options.daemon.uploadSession || !options.daemon.finishSession)
      return;
    const cursor = journal.sessionCursor(execution.id);
    if (cursor.state) return;
    let raw: Buffer;
    try {
      raw = readRunnerResultFile(options.results, execution.id, "session.json");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      journal.sessionDone(execution.id, "skipped");
      return;
    }
    const session = SessionMetadataSchema.parse(JSON.parse(raw.toString("utf8")));
    const agentVersion = options.agents
      ?.installed()
      .find((agent) => agent.agent === session.agent && agent.status === "current")?.version;
    if (!agentVersion) throw new Error(`The runner has no current ${session.agent} version`);
    let offset = cursor.offset;
    while (offset < session.sizeBytes) {
      const bytes = readRunnerResultRange(
        options.results,
        execution.id,
        "session.ndjson.gz",
        offset,
        Math.min(AGENT_SESSION_CHUNK_BYTES, session.sizeBytes - offset),
        AGENT_SESSION_MAX_BYTES,
      );
      if (!bytes.length) throw new Error("The agent session bundle is shorter than recorded");
      await remote(() =>
        request((sent) =>
          options.daemon.uploadSession!(
            command.runId,
            {
              generation: command.generation,
              offset,
              sha256: createHash("sha256").update(bytes).digest("hex"),
              data: bytes.toString("base64"),
            },
            sent,
          ),
        ),
      );
      guard();
      journal.sessionUploaded(execution.id, offset, offset + bytes.length);
      offset += bytes.length;
    }
    await remote(() =>
      request((sent) =>
        options.daemon.finishSession!(
          command.runId,
          { ...session, generation: command.generation, agentVersion },
          sent,
        ),
      ),
    );
    guard();
    journal.sessionDone(execution.id, "sealed");
  }
  function hasSessionSnapshot(executionId: string) {
    try {
      readRunnerResultFile(options.results, executionId, "session.json");
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return false;
    }
  }
  function skipSession(execution: Execution, error: unknown) {
    journal.sessionDone(execution.id, "skipped");
    report(
      new Error(
        `Runner skipped the agent session snapshot of execution ${execution.id}: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
  }
  function quiesce(entry: Active) {
    entry.quiesced ??= (async () => {
      await entry.dispatching;
      await Promise.allSettled([entry.resuming]);
      await confirmStop(entry.execution);
      journal.confirmTermination(entry.execution.command);
    })().catch((error) => {
      entry.quiesced = undefined;
      throw error;
    });
    return entry.quiesced;
  }
  function expired(entry: Active) {
    // Security: A running worker may bridge an unavailable control plane, but never a refusal.
    if (
      (unreachable || pulsing !== undefined) &&
      entry.execution.phase === "running" &&
      entry.execution.command.type === "review"
    )
      return (
        now() >= Math.max(entry.execution.command.expiresAt, entry.serverLeaseUntil ?? 0) + 300_000
      );
    return (
      entry.workMs >= entry.workLimitMs || monotonic() >= entry.deadline + RUNNER_LEASE_GRACE_MS
    );
  }
  function check(entry: Active) {
    holdOffline(entry);
    if (closed || expired(entry)) {
      void interrupt(entry, closed ? "runner stopping" : LEASE_PASSED, !closed).catch(
        journalRejection("runner-runtime.check.interrupt", report, entry.execution.command.itemId),
      );
      throw new Error("Runner lease expired");
    }
    entry.abort.signal.throwIfAborted();
  }
  function activeEntry(command: { id: string; runId: string; generation: number }) {
    const entry = active.get(key(command));
    if (!entry || entry.execution.command.id !== command.id)
      throw new Error("Runner command is not active");
    return entry;
  }
  const repositories = createRunnerRepositories({
    root: options.repositoryRoot,
    home: options.home,
    networkGit: (input) =>
      remote(() => (options.networkGit ?? runGitHubGit)(input), input.operation),
    readUrl: (command) => codeAddress(activeEntry(command)),
  });
  async function publishRebase(
    command: RunnerRepositoryCommand,
    { bundle, sha }: RunnerHandOver,
    issue: (id: string) => Promise<RunnerGrant>,
  ): Promise<PublicationAnswer> {
    const { daemon } = options;
    const owner = { commandId: command.id };
    let held: { token: string; renewAt: number } | undefined;
    const send = <T>(request: (token: string) => Promise<T>) =>
      remote(async () => {
        const at = now();
        if (!held || at >= held.renewAt) {
          const issued = await issue(command.id);
          held = { token: issued.token, renewAt: at + (issued.expiresAt - at) / 2 };
        }
        return request(held.token);
      });
    const channel: HandOverChannel = {
      upload: (chunk) => send((token) => daemon.uploadBundle(owner, chunk, token)),
      finish: (finish) => send((token) => daemon.finishBundle(owner, finish, token)),
      publication: (id) => send((token) => daemon.bundlePublication(owner, id, token)),
      signal: closing.signal,
    };
    const commits = { kind: "rebase", baseSha: command.main, candidateSha: sha } as const;
    for (let sequence = 0; ; sequence++)
      try {
        const receipt = await handOver(channel, { ...commits, sequence }, bundle);
        return (await publicationAnswer(channel, receipt))!;
      } catch (error) {
        /* Why: A runner that restarted rebases again, and Paws keeps the other bytes that it got
         * before under the earlier number.
         */
        if (!(error instanceof RunnerRequestError) || sequence + 1 >= REBASE_HAND_OVERS)
          throw error;
        journalCaught(error, "runner-runtime.publishRebase", command.itemId);
        held = undefined;
      }
  }
  const repositoryCommands = new Map<string, Promise<void>>();
  const repositoryResults = new Map<string, RunnerRepositoryCommandResult>();
  async function runRepositoryCommand(command: RunnerRepositoryCommand) {
    const { repositoryCommandGrant, postRepositoryCommandResult } = options.daemon;
    if (!repositoryCommandGrant || !postRepositoryCommandResult) return;
    if (command.expiresAt <= now()) {
      repositoryResults.delete(command.id);
      await options.daemon.acknowledgeCommand(command.id);
      return;
    }
    let result = repositoryResults.get(command.id);
    if (!result) {
      const code = await options.daemon.gitRelay.open({
        kind: "repository_command",
        commandId: command.id,
      });
      try {
        result = await repositories.rebase(
          command,
          code.url,
          (rebased) => publishRebase(command, rebased, repositoryCommandGrant),
          closing.signal,
        );
      } catch (error) {
        if (
          closing.signal.aborted ||
          (error instanceof RemoteFailure && !(error instanceof GitHubFailure))
        )
          throw error;
        journalCaught(error, "runner-runtime.runRepositoryCommand.rebase", command.itemId);
        const reason = error instanceof Error ? error.message : String(error);
        result = { outcome: "failed", reason: (reason || "Rebase failed").slice(0, 4096) };
      } finally {
        await code.close();
      }
      repositoryResults.set(command.id, result);
    }
    try {
      await remote(() => postRepositoryCommandResult(command.id, result));
    } catch (error) {
      if (!(error instanceof RunnerRequestError)) throw error;
      journalCaught(error, "runner-runtime.runRepositoryCommand.result", command.itemId);
    }
    repositoryResults.delete(command.id);
    await options.daemon.acknowledgeCommand(command.id);
  }
  function pulse(): Promise<void> {
    if (pulsing) return pulsing;
    if (closed) return Promise.resolve();
    pulsing = (async () => {
      const started = monotonic();
      try {
        for (const entry of active.values()) collectRuntimes(entry);
        let agents: ReturnType<RunnerAgents["installed"]> | undefined;
        try {
          agents = options.agents?.installed();
        } catch (error) {
          journalCaught(error, "runner-runtime.pulse.installed", null);
          report(error);
        }
        // Why: Paws renews only the work named here, so a restart that lost a command fences it.
        const response = await options.daemon.heartbeat(
          options.skills?.installed(),
          runtimes.installed(),
          agents,
          [
            ...new Map(
              [
                ...[...active.values()]
                  .filter((entry) => !entry.teardownConfirmed)
                  .map(({ execution: { id, phase, command } }) => ({
                    ...command,
                    renew:
                      phase !== "preparing" &&
                      phase !== "publishing" &&
                      broker.alive?.(id) === false &&
                      !workerFile(id, "result.json")
                        ? (false as const)
                        : undefined,
                  })),
                ...journal.pendingResults().map((command) => ({
                  ...command,
                  renew: journal.pendingResult(command.id)?.failure ? (false as const) : undefined,
                })),
              ].map(({ runId, generation, renew }) => [
                key({ runId, generation }),
                { runId, generation, ...(renew === false ? { renew } : {}) },
              ]),
            ).values(),
          ],
          journal.pendingTerminations(),
        );
        if (closed) return;
        for (const entry of response.terminated ?? []) journal.terminationReported(entry);
        if (response.finishedRuns) options.onFinishedRuns?.(response.finishedRuns);
        if (options.agents)
          try {
            options.agents.apply(response.agents);
          } catch (error) {
            journalCaught(error, "runner-runtime.pulse.apply", null);
            report(error);
          }
        // Why: Downloads can take longer than a heartbeat, so they run beside the lease renewal.
        if (response.skills && options.skills)
          void options.skills
            .sync(response.skills)
            .catch(journalRejection("runner-runtime.pulse.sync", report, null));
        const observed = monotonic();
        if (unreachable) {
          for (const retry of resultRetries.values()) retry.at = 0;
          for (const entry of active.values()) if (entry.deliveryRetry) entry.deliveryRetry.at = 0;
        }
        unreachable = false;
        advertisedBudget = response.offlineBudgetMs;
        advertisedAliveAt = response.aliveAt;
        agreedPulseAt = started;
        agreedWallAt = now();
        leases.clear();
        serverExpiry.clear();
        for (const lease of response.leases) {
          serverExpiry.set(`${lease.runId}:${lease.generation}`, lease.expiresAt);
          leases.set(
            `${lease.runId}:${lease.generation}`,
            Math.min(
              started + 60_000,
              observed + Math.max(0, Math.min(60_000, lease.expiresAt - now())),
            ),
          );
        }
        for (const entry of active.values()) {
          const deadline = leases.get(key(entry.execution.command));
          const fenced = response.fenced.some(
            (value) =>
              value.runId === entry.execution.command.runId &&
              value.generation === entry.execution.command.generation,
          );
          if (!deadline || fenced)
            void interrupt(
              entry,
              fenced ? "fenced by Paws" : "heartbeat did not renew the lease",
            ).catch(
              journalRejection(
                "runner-runtime.pulse.interrupt",
                report,
                entry.execution.command.itemId,
              ),
            );
          else if (!entry.abort.signal.aborted) {
            const { command, phase } = entry.execution;
            if (phase === "running")
              void prepareCredentials(command)
                .catch(async (error: unknown) => {
                  // Why: A built-in agent can still finish with the sign-in that it has.
                  if (!externalProvider(command)) throw error;
                  if (!entry.abort.signal.aborted && entry.execution.phase === "running")
                    await interrupt(entry, (error as Error).message, true);
                })
                .catch(journalRejection("runner-runtime.pulse.signIn", report, command.itemId));
            accountWork(entry);
            entry.idleMs = 0;
            entry.agreedAt = started;
            entry.agreedWallAt = now();
            entry.serverAliveAt = response.aliveAt;
            entry.serverLeaseUntil = serverExpiry.get(key(entry.execution.command));
            entry.offlineBudgetMs = response.offlineBudgetMs;
            if (entry.execution.command.type === "review")
              entry.workLimitMs = Math.max(
                entry.workLimitMs,
                entry.workMs + Math.max(0, (entry.serverLeaseUntil ?? now()) - now()),
              );
            entry.stallDeadline = Math.max(
              entry.stallDeadline ?? 0,
              observed + Math.max(0, (entry.serverLeaseUntil ?? now()) - now()) + 300_000,
            );
            entry.deadline = deadline;
          }
        }
      } catch (error) {
        unreachable = true;
        const revoked = fencedRefusal(error);
        for (const entry of active.values()) {
          if (!revoked) {
            holdOffline(entry);
            continue;
          }
          entry.offlineBudgetMs = undefined;
          void interrupt(entry, "fenced by Paws").catch(
            journalRejection(
              "runner-runtime.pulse.revoked",
              report,
              entry.execution.command.itemId,
            ),
          );
        }
        throw error;
      }
    })().finally(() => {
      pulsing = undefined;
    });
    return pulsing;
  }
  async function downloadSession(entry: Active): Promise<string | undefined> {
    const command = entry.execution.command;
    if (command.type !== "run" || !command.restoreSession) return undefined;
    const restore = command.restoreSession;
    const path = join(options.repositoryRoot, `session-${entry.execution.id}-${randomUUID()}.gz`);
    let kept = false;
    try {
      if (!options.daemon.readSession) throw new Error("Runner session transport is unavailable");
      const fd = openSync(
        path,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
      let received: Awaited<ReturnType<NonNullable<typeof options.daemon.readSession>>>;
      try {
        const read = options.daemon.readSession;
        received = await withGrant(entry, (token) =>
          read(
            command.runId,
            { generation: command.generation, snapshotGeneration: restore.generation },
            token,
            fd,
            restore.sizeBytes,
          ),
        );
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      check(entry);
      if (
        received.sizeBytes !== restore.sizeBytes ||
        received.sha256 !== restore.sha256 ||
        received.sentSha256 !== restore.sha256
      )
        throw new Error("The agent session snapshot does not match its checksum");
      kept = true;
      return path;
    } catch (error) {
      if (entry.abort.signal.aborted) throw error;
      journalCaught(error, "runner-runtime.downloadSession", command.itemId);
      return undefined;
    } finally {
      if (!kept) rmSync(path, { force: true });
    }
  }
  async function prepareCredentials(command: Execution["command"]) {
    if (!externalProvider(command) && !runnerCommandAccount(command)) return;
    if (!options.daemon.prepareCredentials) {
      if (externalProvider(command)) throw new Error(SIGN_IN_RETRY);
      return;
    }
    await options.daemon.prepareCredentials(command.id).catch((error: unknown) => {
      const cause = error instanceof Error ? error.cause : undefined;
      // Why: Paws answers with this reason when the provider can't renew the sign-in now. Paws tries the work again later, so the turn doesn't hold its VM until then.
      const provider = cause instanceof RunnerRequestError && cause.reason === SIGN_IN_RETRY;
      if (!provider && isTemporaryFailure(cause)) throw new RemoteFailure(SIGN_IN_RETRY, { cause });
      // Security: An error from a plugin's sign-in can hold the sign-in itself.
      throw new Error(
        signInFailure(error),
        externalProvider(command) ? undefined : { cause: error },
      );
    });
  }
  function preparationFailed(entry: Active, reason: string) {
    const attempt = entry.preparation!.failures + 1;
    journal.preparation(entry.execution.id, {
      type: "preparation",
      state: "finished",
      attempt,
      error: reason,
    });
    void interrupt(entry, reason, true, false, "preparation_failed").catch(
      journalRejection("runner-runtime.preparationFailed", report, entry.execution.command.itemId),
    );
  }
  function preparationExpired(entry: Active) {
    const prep = entry.preparation;
    if (!prep || entry.abort.signal.aborted || monotonic() - prep.since < PREPARATION_LIMIT_MS)
      return false;
    const repository = entry.execution.command.repository.id;
    preparationFailed(
      entry,
      `Preparing ${repository} timed out after 40 minutes${prep.error ? ": " + prep.error : ""}`.slice(
        0,
        2048,
      ),
    );
    return true;
  }
  async function launch(entry: Active) {
    const prep = entry.preparation!;
    let preparingRepository = false;
    let bundle: string | undefined;
    let blobs: string | undefined;
    let sessionBundle: string | undefined;
    try {
      await grant(entry);
      check(entry);
      if (entry.execution.command.expiresAt <= now())
        throw new Error("Runner command expired before dispatch");
      const command = entry.execution.command;
      await prepareCredentials(command);
      check(entry);
      await deliverEvents(entry);
      check(entry);
      preparingRepository = true;
      const prepared = await repositories.prepare(command, entry.abort.signal);
      preparingRepository = false;
      bundle = prepared.bundle;
      blobs = prepared.blobs;
      check(entry);
      if (entry.execution.command.expiresAt <= now())
        throw new Error("Runner command expired before dispatch");
      const needsInputs = Boolean(
        command.inputFiles?.length || (command.type !== "checks" && command.promptContext),
      );
      if (needsInputs && !options.daemon.readInputs)
        throw new Error("Runner input transport is unavailable");
      const inputs = needsInputs
        ? await remote(() =>
            options.daemon.readInputs!(command, () => grant(entry), entry.abort.signal),
          )
        : undefined;
      check(entry);
      sessionBundle = await downloadSession(entry);
      check(entry);
      if (command.expiresAt <= now()) throw new Error("Runner command expired before dispatch");
      // Why: The preparation above can outlast the access that the turn got first.
      await prepareCredentials(command);
      check(entry);
      publishRunnerJob(
        options.spool,
        {
          executionId: entry.execution.id,
          command: entry.execution.command,
          ...(options.daemon.carriesCredential?.(entry.execution.command.id)
            ? { managedSignIn: true }
            : {}),
        },
        {
          repositoryBundle: bundle,
          ...(blobs ? { repositoryBlobs: blobs } : {}),
          sessionBundle,
          ...inputs,
        },
      );
      if (command.type === "run")
        publishRunnerAnswer(options.spool, entry.execution.id, {
          requestId: RUNNER_CODE_ADDRESS_ID,
          answer: await codeAddress(entry),
        });
      const hostRead = await openHostRead(entry);
      if (hostRead)
        publishRunnerAnswer(options.spool, entry.execution.id, {
          requestId: RUNNER_CODE_HOST_SOCKET_ID,
          answer: hostRead.socketPath,
        });
      check(entry);
      if (entry.execution.command.expiresAt <= now())
        throw new Error("Runner command expired before dispatch");
      if (preparationExpired(entry)) return;
      const starting = broker.start(entry.execution.id);
      entry.dispatching = starting.then(
        () => undefined,
        () => undefined,
      );
      const receipt = await starting;
      if (receipt.alreadyAdmitted)
        throw new Error("Runner execution identity was already consumed");
      check(entry);
      if (entry.execution.command.expiresAt <= now())
        throw new Error("Runner command expired before dispatch");
      journal.preparation(entry.execution.id, {
        type: "preparation",
        state: "finished",
        attempt: prep.failures + 1,
      });
      journal.phase(entry.execution.id, "running");
      entry.execution.phase = "running";
      entry.transcript = { lastUploadAt: monotonic() };
    } catch (error) {
      if (entry.abort.signal.aborted || preparationExpired(entry)) return;
      journalCaught(error, "runner-runtime.launch.grant", entry.execution.command.itemId);
      const offline = error instanceof RemoteFailure && !(error instanceof GitHubFailure);
      const transient =
        error instanceof RepositoryTimeoutError ||
        (error instanceof GitHubFailure && !isPermanentGitFailure(error.detail));
      const repository = entry.execution.command.repository.id;
      const reason = (
        error instanceof GitHubFailure
          ? `git ${error.operation} for ${repository}: ${error.detail}`
          : error instanceof Error
            ? error.message
            : "preparation failed"
      ).slice(0, 2048);
      if (offline || (transient && prep.failures < PREPARATION_RETRY_MS.length)) {
        const delayIndex = offline
          ? Math.min(prep.outages++, PREPARATION_RETRY_MS.length - 1)
          : prep.failures++;
        prep.retryAt = monotonic() + PREPARATION_RETRY_MS[delayIndex]!;
        prep.error = offline ? "Paws is unreachable" : reason;
        journal.preparation(entry.execution.id, {
          type: "preparation",
          state: "retrying",
          attempt: prep.failures + 1,
          error: prep.error,
        });
        if (!offline) await deliverEvents(entry);
      } else if (preparingRepository) {
        preparationFailed(entry, reason);
      } else {
        void interrupt(entry, reason, true).catch(
          journalRejection(
            "runner-runtime.launch.interrupt",
            report,
            entry.execution.command.itemId,
          ),
        );
      }
      report(error);
    } finally {
      if (bundle) rmSync(bundle, { force: true });
      if (blobs) rmSync(blobs, { force: true });
      if (sessionBundle) rmSync(sessionBundle, { force: true });
    }
  }
  function prepare(entry: Active) {
    if (!entry.preparation) {
      entry.preparation = { since: monotonic(), failures: 0, outages: 0, retryAt: 0 };
      journal.preparation(entry.execution.id, {
        type: "preparation",
        state: "started",
        attempt: 1,
      });
    }
    entry.task = launch(entry)
      .catch(
        journalRejection("runner-runtime.prepare.launch", report, entry.execution.command.itemId),
      )
      .finally(() => {
        entry.task = undefined;
      });
  }
  async function drainTranscript(entry: Active, final: boolean) {
    check(entry);
    let raw: Buffer;
    try {
      raw = readRunnerResultFile(options.results, entry.execution.id, "events.jsonl");
    } catch (error) {
      if (!final && (error as NodeJS.ErrnoException).code === "ENOENT") {
        journalCaught(
          error,
          "runner-runtime.drainTranscript.readRunnerResultFile",
          null,
          "optional file may be absent",
        );
        return;
      }
      throw error;
    }
    await ingestWorkerJournal(entry.execution.id, raw);
    let { offset, consumed } = journal.transcriptCursor(entry.execution.id);
    if (offset > consumed || (final && consumed !== raw.length))
      throw new Error("Runner transcript is incomplete");
    if (entry.execution.command.type === "checks") return;
    const transcript = (entry.transcript ??= { lastUploadAt: monotonic() });
    while (offset < consumed) {
      const previous = offset;
      const end = transcript.tailEnd ?? Math.min(offset + RUNNER_TRANSCRIPT_CHUNK_BYTES, consumed);
      const tail = !final && end - offset < RUNNER_TRANSCRIPT_CHUNK_BYTES;
      if (tail) {
        if (
          transcript.tailsDisabled ||
          monotonic() - transcript.lastUploadAt < TRANSCRIPT_TAIL_INTERVAL_MS
        )
          break;
        transcript.tailEnd = end;
      }
      const bytes = raw.subarray(offset, end);
      const uploaded = await withGrant(entry, async (token) => {
        try {
          return await options.daemon.uploadTranscript(
            entry.execution.command.runId,
            {
              generation: entry.execution.command.generation,
              executionId: entry.execution.id,
              offset,
              sha256: createHash("sha256").update(bytes).digest("hex"),
              data: bytes.toString("base64"),
            },
            token,
          );
        } catch (error) {
          if (!tail || !(error instanceof RunnerRequestError) || error.status !== 409) throw error;
          transcript.tailsDisabled = true;
          transcript.tailEnd = undefined;
          journalCaught(
            error,
            "runner-runtime.drainTranscript.tailRefused",
            entry.execution.command.itemId,
            `Paws refused a live tail for execution ${entry.execution.id}; live tails disabled`,
          );
          return null;
        }
      });
      if (!uploaded) break;
      transcript.tailEnd = undefined;
      transcript.lastUploadAt = monotonic();
      check(entry);
      offset += bytes.length;
      journal.transcriptUploaded(entry.execution.id, previous, offset);
    }
    if (final && !journal.transcriptSealed(entry.execution.id)) {
      await withGrant(entry, (token) =>
        options.daemon.finishTranscript(
          entry.execution.command.runId,
          {
            generation: entry.execution.command.generation,
            executionId: entry.execution.id,
            offset: raw.length,
            sizeBytes: raw.length,
            sha256: createHash("sha256").update(raw).digest("hex"),
          },
          token,
        ),
      );
      journal.sealTranscript(entry.execution.id);
      check(entry);
    }
  }
  async function deliverEvents(entry: Active) {
    for (let delivery of journal.pending(entry.execution.id)) {
      if (delivery.event.type === "artifact" && delivery.event.dropped === undefined) {
        const artifact = delivery.event.artifact;
        const bytes = readRunnerResultFile(
          options.results,
          entry.execution.id,
          `artifact-${artifact.id}.bytes`,
        );
        if (
          bytes.length !== artifact.sizeBytes ||
          createHash("sha256").update(bytes).digest("hex") !== artifact.sha256
        )
          throw new Error("Runner artifact output changed");
        const count = Math.max(1, Math.ceil(bytes.length / RUNNER_ARTIFACT_CHUNK_BYTES));
        try {
          for (let index = 0; index < count; index++) {
            check(entry);
            const chunk = {
              generation: entry.execution.command.generation,
              artifact,
              index,
              data: bytes
                .subarray(
                  index * RUNNER_ARTIFACT_CHUNK_BYTES,
                  (index + 1) * RUNNER_ARTIFACT_CHUNK_BYTES,
                )
                .toString("base64"),
            };
            await withGrant(entry, (token) =>
              options.daemon.uploadArtifact(entry.execution.command.runId, chunk, token),
            );
          }
        } catch (error) {
          /* Why: 422 is Paws refusing this artifact, such as one past the count limit. The event
           * goes out marked dropped so the agent gets a tool error; auth and fencing stay fatal.
           */
          if (!(error instanceof RunnerRequestError) || error.status !== 422) throw error;
          journalCaught(
            error,
            "runner-runtime.deliver.uploadArtifact",
            entry.execution.command.itemId,
            `dropped artifact ${artifact.path}`,
          );
          delivery = {
            ...delivery,
            event: journal.dropArtifact(
              entry.execution.id,
              delivery.sequence,
              error.reason ?? "Paws refused the artifact",
            ),
          };
        }
      }
      if (
        delivery.event.type === "checkpoint" &&
        delivery.event.sha &&
        delivery.event.dropped === undefined
      ) {
        try {
          await publishCheckpoint(entry, delivery.sequence, delivery.event.sha);
        } catch (error) {
          if (
            entry.abort.signal.aborted ||
            (error instanceof RemoteFailure && !(error instanceof GitHubFailure))
          )
            throw error;
          journalCaught(
            error,
            "runner-runtime.deliver.publishCheckpoint",
            entry.execution.command.itemId,
          );
          delivery = {
            ...delivery,
            event: journal.dropCheckpoint(
              entry.execution.id,
              delivery.sequence,
              error instanceof Error ? error.message : String(error),
            ),
          };
        }
      }
      const sending = delivery;
      await withGrant(entry, (token) =>
        options.daemon.sendEvent(
          {
            runId: entry.execution.command.runId,
            generation: entry.execution.command.generation,
            ...sending,
          },
          token,
        ),
      );
      check(entry);
      journal.sent(entry.execution.id, delivery.sequence);
      entry.lastEventAt = monotonic();
    }
  }
  async function deliver(entry: Active) {
    await drainTranscript(entry, entry.execution.phase === "publishing");
    await deliverEvents(entry);
    if (entry.execution.command.type === "checks") return;
    const answers = await withGrant(entry, (token) =>
      options.daemon.answers(
        entry.execution.command.runId,
        entry.execution.command.generation,
        journal.answerCursor(entry.execution.id),
        token,
      ),
    );
    for (const answer of answers.answers) {
      check(entry);
      const requestId = journal.requestId(entry.execution.id, answer.sequence);
      if (!requestId) throw new Error("Runner answer does not match a question");
      publishRunnerAnswer(options.spool, entry.execution.id, { requestId, answer: answer.answer });
      journal.answered(entry.execution.id, answer.sequence);
    }
    if (entry.execution.command.type !== "run" || !options.daemon.followUps) return;
    const followUps = await withGrant(entry, (token) =>
      options.daemon.followUps!(
        entry.execution.command.runId,
        entry.execution.command.generation,
        entry.followUps ?? 0,
        token,
      ),
    );
    for (const followUp of followUps.followUps) {
      check(entry);
      publishRunnerAnswer(options.spool, entry.execution.id, {
        requestId: runnerFollowUpRequestId(followUp.sequence),
        answer: followUp.body,
      });
      entry.followUps = followUp.sequence;
    }
  }
  // Why: The journal sequence only grows in a generation, so no checkpoint replaces an earlier one.
  async function publishCheckpoint(entry: Active, sequence: number, sha: string) {
    const { id, command } = entry.execution;
    if (command.type !== "run") throw new Error("Only a run can publish a checkpoint");
    const { runId, generation } = command;
    const channel = runChannel(entry, runId);
    const receipt = await handOver(
      channel,
      {
        ...{ kind: "checkpoint", generation, sequence, outcome: null },
        ...{ baseSha: command.repository.baseSha, candidateSha: sha },
      },
      readRunnerResultFile(options.results, id, `checkpoint-${sha}.bundle`),
    );
    journalLine(
      `checkpoint handed off item=${command.itemId} run=${runId} sequence=${sequence} sha=${sha} receipt=${receipt}`,
    );
    const answer = await publicationAnswer(channel, receipt, CHECKPOINT_WAIT_MS);
    if (!answer) throw new Error("Paws has not published the checkpoint yet");
    if (answer.state !== "published")
      throw new Error(
        answer.state === "moved"
          ? "The checkpoint's ref moved"
          : `Paws refused the checkpoint: ${answer.message}`,
      );
    entry.checkpointsPublished = (entry.checkpointsPublished ?? 0) + 1;
    publishRunnerAnswer(options.spool, id, {
      requestId: runnerCheckpointPublishedId(entry.checkpointsPublished),
      answer: sha,
    });
  }
  async function resumeIfCrashed(entry: Active): Promise<boolean> {
    const id = entry.execution.id;
    if (
      entry.execution.phase !== "running" ||
      entry.abort.signal.aborted ||
      !broker.alive ||
      !broker.resume ||
      entry.preserveUntil !== undefined ||
      broker.alive(id) ||
      (entry.restarts ?? 0) >= 2
    )
      return false;
    try {
      readRunnerResultFile(options.results, id, "result.json");
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      journalCaught(
        error,
        "runner-runtime.resumeIfCrashed.readRunnerResultFile",
        entry.execution.command.itemId,
        "optional file may be absent",
      );
    }
    if ((await broker.unitResult?.(id)) === "oom-kill") return false;
    check(entry);
    entry.restarts = (entry.restarts ?? 0) + 1;
    entry.resuming = broker.resume(id);
    try {
      await entry.resuming;
    } finally {
      entry.resuming = undefined;
    }
    return true;
  }
  async function workerFinished(entry: Active): Promise<boolean> {
    let raw: Buffer;
    try {
      raw = readRunnerResultFile(options.results, entry.execution.id, "result.json");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      journalCaught(
        error,
        "runner-runtime.complete.readRunnerResultFile",
        entry.execution.command.itemId,
        "optional file may be absent",
      );
      if (broker.alive?.(entry.execution.id) !== false) return false;
      try {
        raw = readRunnerResultFile(options.results, entry.execution.id, "result.json");
      } catch {
        const log = broker.log?.(entry.execution.id) ?? "";
        const exit =
          (await broker.exitStatus?.(entry.execution.id)) ??
          [...log.matchAll(/Runner worker exited with (signal [A-Z0-9]+|code -?\d+)/g)].at(-1)?.[1];
        let savedPhase: string | undefined;
        try {
          const value = readRunnerResultFile(
            options.results,
            entry.execution.id,
            "phase.txt",
          ).toString("utf8");
          if (/^(checkout|mise|agent|verify|closeout|push)$/.test(value)) savedPhase = value;
        } catch (phaseError) {
          if ((phaseError as NodeJS.ErrnoException).code !== "ENOENT") throw phaseError;
          journalCaught(
            phaseError,
            "runner-runtime.workerFinished.phase",
            entry.execution.command.itemId,
            "optional file may be absent",
          );
        }
        const phase =
          savedPhase ??
          [
            ...log.matchAll(
              /"event":"worker_phase","phase":"(checkout|mise|agent|verify|closeout|push)"/g,
            ),
          ].at(-1)?.[1];
        if ((await broker.unitResult?.(entry.execution.id)) === "oom-kill")
          throw new WorkerOutOfMemory(
            `the runner ran out of memory${phase ? ` during phase ${phase}` : ""} (${(totalmem() / 1024 ** 3).toFixed(1)} GB on this runner)`,
          );
        throw new WorkerStalled(
          `worker exited ${exit ? `with ${exit}` : "without a result"}${phase ? ` during phase ${phase}` : ""}`,
        );
      }
    }
    try {
      JSON.parse(raw.toString("utf8"));
    } catch (caughtError3) {
      journalCaught(caughtError3, "runner-runtime.complete.parse", entry.execution.command.itemId);
      return false;
    }
    return true;
  }
  function workerOutcome(execution: Execution): RunnerResult {
    const worker = readWorkerResult(execution);
    return RunnerResultSchema.parse({
      ...worker.run,
      executionId: worker.executionId,
      commandId: worker.commandId,
      ...(worker.candidateSha ? { candidateSha: worker.candidateSha } : {}),
      ...(worker.reviewText !== undefined ? { reviewText: worker.reviewText } : {}),
    });
  }
  async function complete(entry: Active) {
    if (!journal.publication(entry.execution.id) && !(await workerFinished(entry))) return;
    await quiesce(entry);
    collectRuntimes(entry);
    check(entry);
    await deliver(entry);
    const publication =
      journal.publication(entry.execution.id) ??
      (await journal.beginPublication(entry.execution.id, {
        ...workerOutcome(entry.execution),
        ...(entry.preserveUntil !== undefined && {
          failureReason: "worker_stalled",
          stopReason: "error",
        }),
      }));
    entry.execution.phase = "publishing";
    const result: RunnerResult = { ...publication.result };
    try {
      await uploadSession(
        entry.execution,
        () => grant(entry),
        () => check(entry),
      );
    } catch (error) {
      if (entry.abort.signal.aborted) throw error;
      entry.sessionTries = (entry.sessionTries ?? 0) + 1;
      if (error instanceof RemoteFailure && entry.sessionTries < SESSION_UPLOAD_TRIES) throw error;
      skipSession(entry.execution, error);
    }
    if (
      result.handedOver &&
      journal.sessionCursor(entry.execution.id).state !== "sealed" &&
      hasSessionSnapshot(entry.execution.id)
    ) {
      delete result.handedOver;
      result.handoverFailure = "publication";
    }
    if (publication.publishedSha) result.candidateSha = publication.publishedSha;
    else if (
      result.candidateSha &&
      result.candidateSha !== entry.execution.command.repository.baseSha
    ) {
      if (entry.execution.command.type !== "run" || result.cancelled || !result.agentExited)
        throw new Error("Unsafe runner candidate result");
      const published = await publishCandidate(entry, result, publication.handOver);
      if ("failure" in published) return void (await interrupt(entry, published.failure, true));
      result.candidateSha = published.head;
      journal.published(entry.execution.id, published.head);
    }
    await drainTranscript(entry, true);
    releaseCredentials(entry.execution);
    journal.saveResult(entry.execution.id, result);
    await broker.resetUnit?.(entry.execution.id);
    retire(entry);
    await deliverResult(entry.execution);
  }
  async function step() {
    await pulse().catch(journalRejection("runner-runtime.step.pulse", report, null));
    if (closed) return;
    for (const pending of journal.pendingResults()) {
      const execution = journal.execution(pending.id);
      if (execution) void deliverResult(execution);
    }
    const polled = await options.daemon.pollCommands().catch((error) => {
      report(error);
      return { commands: [], rejected: [], deniedRepositories: [] };
    });
    if (
      !unsupportedCloseoutChecksReported &&
      polled.rejected.some((reason) => reason === "unsupported_closeout_checks")
    ) {
      unsupportedCloseoutChecksReported = true;
      report(new Error('Runner refused a run command. closeoutChecks only accepts "full".'));
    }
    for (const repository of polled.deniedRepositories) {
      if (deniedReported.has(repository)) continue;
      deniedReported.add(repository);
      report(
        new Error(
          `Runner refused a run for ${repository}. Add it to allowedRepositories in the runner config.`,
        ),
      );
    }
    if (closed) return;
    const commands = options.daemon.pendingCommands();
    for (const command of commands) {
      if (command.type !== "cancel" && command.type !== "handover" && command.type !== "checkpoint")
        continue;
      const entry = active.get(`${command.runId}:${command.generation}`);
      if (command.type === "cancel" && entry)
        void interrupt(entry, "cancelled by Paws").catch(
          journalRejection(
            "runner-runtime.cancel.interrupt",
            report,
            entry.execution.command.itemId,
          ),
        );
      if (
        command.type === "cancel" &&
        !entry &&
        !journal.terminationPending(command.runId, command.generation)
      ) {
        /* Invariant: No admitted execution or in-flight preparation can start this generation.
         * Persist proof before acknowledging receipt, including across a lost heartbeat.
         */
        journal.confirmTermination(command);
      }
      if (command.type === "handover") {
        if (entry?.execution.command.type === "run" && !entry.abort.signal.aborted) {
          entry.handover ??= { sent: 0 };
          entry.handover.pending = command.expiresAt;
        } else
          report(new Error(`Runner has no running session of run ${command.runId} to hand over`));
      }
      if (
        command.type === "checkpoint" &&
        entry?.execution.command.type === "run" &&
        !entry.abort.signal.aborted
      ) {
        entry.checkpoints ??= { asked: 0, sent: 0 };
        entry.checkpoints.asked++;
      }
      await options.daemon.acknowledgeCommand(command.id);
    }
    for (const command of commands) {
      if (command.type !== "rebase" || unreachable || repositoryCommands.has(command.id)) continue;
      repositoryCommands.set(
        command.id,
        runRepositoryCommand(command)
          .catch(journalRejection("runner-runtime.step.repositoryCommand", report, command.itemId))
          .finally(() => repositoryCommands.delete(command.id)),
      );
    }
    await settle(
      [...active.values()]
        .filter(
          (entry) =>
            entry.abort.signal.aborted &&
            !degraded.has(entry.execution.id) &&
            monotonic() - (entry.cleanupSince ?? 0) < stopWaitMs,
        )
        .flatMap((entry) => [
          entry.stopped && Promise.race([entry.stopped, attemptSettled(entry.execution.id)]),
          entry.task,
        ]),
    );
    for (const entry of active.values()) {
      if (entry.abort.signal.aborted) {
        if (entry.teardownConfirmed && !entry.task) retire(entry);
        else if (!entry.stopped)
          void interrupt(entry, "cleanup pending").catch(
            journalRejection(
              "runner-runtime.cleanup.interrupt",
              report,
              entry.execution.command.itemId,
            ),
          );
      } else if (entry.execution.phase === "preparing") {
        if (!preparationExpired(entry) && !entry.task && monotonic() >= entry.preparation!.retryAt)
          prepare(entry);
      }
    }
    if (!unreachable && active.size < concurrency()) {
      for (const command of commands) {
        if (!isLeasedRunnerCommand(command)) continue;
        if (active.has(key(command))) continue;
        if (command.expiresAt <= now()) {
          await options.daemon.acknowledgeCommand(command.id);
          continue;
        }
        const deadline = leases.get(key(command));
        if (!deadline || deadline <= monotonic()) continue;
        if (closed) return;
        const execution = journal.admit(command, now());
        if (!execution) {
          await options.daemon.acknowledgeCommand(command.id);
          continue;
        }
        journalLine(
          `runtimes item=${command.itemId} run=${command.runId} execution=${execution.id} ${
            command.runtimes?.length
              ? `requested=${command.runtimes.map((runtime) => `${runtime.tool}@${runtime.version}`).join(",")}`
              : "no runtimes requested"
          }`,
        );
        const entry: Active = {
          execution,
          abort: new AbortController(),
          deadline,
          accountedAt: monotonic(),
          idleMs: 0,
          workMs: 0,
          workLimitMs: Math.max(0, command.expiresAt - now()),
          stallDeadline: monotonic() + Math.max(0, command.expiresAt - now()) + 300_000,
          ...(advertisedBudget === undefined ||
          advertisedAliveAt === undefined ||
          agreedPulseAt === undefined ||
          agreedWallAt === undefined ||
          serverExpiry.get(key(command)) === undefined
            ? {}
            : {
                agreedAt: agreedPulseAt,
                agreedWallAt,
                serverAliveAt: advertisedAliveAt,
                serverLeaseUntil: serverExpiry.get(key(command)),
                offlineBudgetMs: advertisedBudget,
              }),
        };
        active.set(key(command), entry);
        prepare(entry);
        await options.daemon
          .acknowledgeCommand(command.id)
          .catch(
            journalRejection("runner-runtime.step.acknowledgeCommand", report, command.itemId),
          );
        if (active.size >= concurrency()) break;
      }
    }
    for (const entry of active.values()) {
      if (entry.execution.phase !== "running" && entry.execution.phase !== "publishing") continue;
      if (entry.handover?.pending !== undefined && entry.execution.phase === "running") {
        publishRunnerAnswer(options.spool, entry.execution.id, {
          requestId: runnerHandoverRequestId(entry.handover.sent + 1),
          answer: String(entry.handover.pending),
        });
        entry.handover = { sent: entry.handover.sent + 1 };
      }
      while (
        entry.checkpoints &&
        entry.checkpoints.sent < entry.checkpoints.asked &&
        entry.execution.phase === "running"
      ) {
        publishRunnerAnswer(options.spool, entry.execution.id, {
          requestId: runnerCheckpointRequestId(entry.checkpoints.sent + 1),
          answer: "stop",
        });
        entry.checkpoints.sent++;
      }
      const command = entry.execution.command;
      if (
        entry.execution.phase === "running" &&
        command.type === "run" &&
        command.addRepositories
      ) {
        const added = (entry.repositories ??= { offset: 0, requested: new Set() });
        added.adding ??= answerRepositories(entry)
          .catch(journalRejection("runner-runtime.answerRepositories", report, null))
          .finally(() => {
            added.adding = undefined;
          });
      }
      entry.delivering ??= advance(entry).finally(() => {
        entry.delivering = undefined;
      });
    }
    await settle(
      [...active.values()].map((entry) => entry.delivering),
      options.deliveryWaitMs ?? 1_000,
    );
  }
  async function checkWorkerStall(entry: Active) {
    if (entry.execution.phase !== "running") return;
    const id = entry.execution.id;
    const at = monotonic();
    if (entry.preserveUntil === undefined) {
      const marker = workerFile(id, "agent-state.txt")?.toString();
      if (!marker?.startsWith("exited:")) {
        entry.agentExit = undefined;
        return;
      }
      if (entry.agentExit?.marker !== marker) entry.agentExit = { marker, at };
    }
    if (
      at <
        (entry.preserveUntil ??
          Math.max(entry.agentExit?.at ?? at, entry.lastEventAt ?? 0) + WORKER_STALL_MS) ||
      workerFile(entry.execution.id, "result.json")
    )
      return;
    if (
      entry.preserveUntil === undefined &&
      entry.execution.command.type === "run" &&
      broker.resume &&
      broker.alive?.(entry.execution.id) !== false
    ) {
      entry.preserveUntil = at + 2 * RUNNER_HANDOVER_LIMIT_MS;
      const resume = broker.resume.bind(broker);
      entry.resuming = (async () => {
        await bounded(stopCall(id));
        check(entry);
        if (workerFile(id, "result.json")) return;
        publishRunnerAnswer(options.spool, id, {
          requestId: RUNNER_PRESERVE_STALLED_ID,
          answer: "yes",
        });
        await resume(id);
      })();
      try {
        await entry.resuming;
      } catch (error) {
        journalCaught(error, "runner-runtime.preserveStalled", entry.execution.command.itemId);
        throw new WorkerStalled("could not start stalled worker preservation");
      } finally {
        entry.resuming = undefined;
      }
      return;
    }
    throw new WorkerStalled("the agent exited and its worker sent no events for ten minutes");
  }
  async function advance(entry: Active) {
    try {
      await entry.restoring;
      if (journal.hasResult(entry.execution.id)) {
        retire(entry);
        await deliverResult(entry.execution);
        return;
      }
      await checkWorkerStall(entry);
      if ((entry.deliveryRetry?.at ?? 0) > monotonic()) return;
      await deliver(entry);
      if (!(await resumeIfCrashed(entry))) await complete(entry);
      entry.deliveryRetry = undefined;
    } catch (error) {
      journalCaught(error, "runner-runtime.advance.deliver", entry.execution.command.itemId);
      const checks = entry.execution.command.type === "checks";
      if (error instanceof RemoteFailure) {
        const tries = (entry.deliveryRetry?.tries ?? 0) + 1;
        entry.deliveryRetry = {
          tries,
          at: monotonic() + Math.min(60_000, 1000 * 2 ** Math.min(tries - 1, 6)),
        };
        return checks ? undefined : report(error);
      }
      if (error instanceof RunnerRequestError) report(error);
      const refused = journal.publication(entry.execution.id) !== undefined && fencedRefusal(error);
      await interrupt(
        entry,
        error instanceof RunnerRequestError && checks
          ? `${error.message} ${error.reason ?? ""}`.trim()
          : error instanceof Error
            ? error.message
            : "runner error",
        !refused,
        false,
        error instanceof WorkerOutOfMemory
          ? "out_of_memory"
          : error instanceof WorkerStalled
            ? "worker_stalled"
            : undefined,
      ).catch(
        journalRejection(
          "runner-runtime.advance.interrupt",
          report,
          entry.execution.command.itemId,
        ),
      );
    }
  }
  for (const { execution, refused } of recovering) {
    const entry: Active = {
      execution,
      abort: new AbortController(),
      deadline: 0,
      accountedAt: monotonic(),
      idleMs: 0,
      workMs: 0,
      workLimitMs: 0,
    };
    active.set(key(execution.command), entry);
    void interrupt(
      entry,
      "the runner restarted; stopping its worker",
      false,
      !refused,
      broker.alive?.(execution.id) === false ? "worker_stalled" : undefined,
    ).catch(journalRejection("runner-runtime.recover.interrupt", report, execution.command.itemId));
  }
  const sweep = async () => {
    const leftover = (await broker.sweep?.()) ?? 0;
    if (leftover)
      report(new Error(`Runner stopped ${leftover} processes left by earlier executions`));
  };
  if (recovering.length)
    void Promise.allSettled([...active.values()].map((entry) => entry.stopped))
      .then(sweep)
      .catch(journalRejection("runner-runtime.recover.sweep", report, null));
  else await sweep();
  const unconfirmed = new Set(
    historical.flatMap((execution) => [execution.id, execution.command.runId]),
  );
  const reconciling = (async () => {
    for (const execution of historical) {
      if (closed) return;
      try {
        await confirmStop(execution);
      } catch (error) {
        journalCaught(error, "runner-runtime.reconcile.stop", execution.command.itemId);
        return;
      }
      journal.confirmTermination(execution.command);
      unconfirmed.delete(execution.id);
      unconfirmed.delete(execution.command.runId);
    }
  })();
  const heartbeat = setInterval(() => {
    void pulse().catch(journalRejection("runner-runtime.openRunnerRuntime.pulse", report, null));
  }, 15_000);
  const watchdog = setInterval(() => {
    for (const entry of active.values()) {
      holdOffline(entry);
      if (expired(entry))
        void interrupt(entry, LEASE_PASSED, true).catch(
          journalRejection(
            "runner-runtime.openRunnerRuntime.interrupt",
            report,
            entry.execution.command.itemId,
          ),
        );
      else if (
        entry.execution.phase === "preparing" &&
        !preparationExpired(entry) &&
        entry.execution.command.expiresAt <= now()
      )
        void interrupt(entry, "command expired before the worker started", true).catch(
          journalRejection(
            "runner-runtime.openRunnerRuntime.interrupt",
            report,
            entry.execution.command.itemId,
          ),
        );
    }
  }, 250);
  return {
    workerLogs: {
      root: join(options.root, "workers"),
      finished(id: string) {
        let phase: string | undefined;
        try {
          phase = journal.execution(id)?.phase;
        } catch {
          return undefined;
        }
        if (phase === undefined) return undefined;
        return ["complete", "interrupted"].includes(phase) && !broker.alive?.(id);
      },
    },
    holds: () => [
      ...unconfirmed,
      ...[...active.values()].flatMap(({ execution }) => [execution.id, execution.command.runId]),
    ],
    status: () => {
      const entry = active.values().next().value;
      return {
        active: entry
          ? {
              executionId: entry.execution.id,
              commandId: entry.execution.command.id,
              phase: entry.execution.phase,
            }
          : null,
        cleanup: journal
          .cleanups()
          .map((cleanup) => ({ ...cleanup, degraded: cleanup.failures > 0 })),
      };
    },
    tick() {
      if (closed) return Promise.reject(new Error("Runner runtime is closed"));
      ticking ??= step().finally(() => {
        ticking = undefined;
      });
      return ticking;
    },
    stop() {
      stopping ??= (async () => {
        closed = true;
        closing.abort();
        clearInterval(heartbeat);
        clearInterval(watchdog);
        const cleanup = Promise.allSettled(
          [...active.values()].map((entry) => interrupt(entry, "runner stopping")),
        );
        const draining = Promise.allSettled([
          cleanup,
          reconciling,
          ticking,
          pulsing,
          ...resultDeliveries.values(),
          ...[...active.values()].flatMap((entry) => [entry.task, entry.delivering]),
        ]);
        /* Invariant: Return after a bounded shutdown without erasing unresolved cleanup. Keep the
         * journal open until callbacks settle; a new process restores the same rows.
         */
        void draining.then(() => journal.close());
        await settle([draining]);
        await settle(
          [...active.values()].flatMap((entry) => [closeCode(entry), closeHostRead(entry)]),
        );
      })();
      return stopping;
    },
  };
}
