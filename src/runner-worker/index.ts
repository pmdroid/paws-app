import { checkoutInputs, targetEnvironments } from "./secrets";
import { AgentExitUnconfirmed } from "../process";
import { accountSafeEvent } from "./account-events";
import { sessionFor, type AgentSessionSupport } from "../plugins";
import {
  FULL,
  prepareOpenCodeExecution,
  SessionStorageFull,
  storageFull,
  type OpenCodeExecution,
} from "./opencode-execution";
import { exportSession, importSession } from "./session-commands";
import { describeRunnerFailure } from "../runner-failure";
import { agentProgramReady, RUNNER_AGENTS_BASE } from "../runner-runtime";
import { RUNTIME_FILES } from "../runtimes";
import { journal as writeJournal, journalCaught, startPhaseClock } from "../journal";
import {
  createLivePreviewSystem,
  startLivePreview,
  type LivePreview,
  type LivePreviewSystem,
  type NetworkLoader,
} from "../live-preview";
import {
  commandAgentPackage,
  externalProvider,
  redactAgentText,
  RunnerResultSchema,
  RunnerTestPermitAnswerSchema,
  testLaneWaitReason,
  redactGitHubTokens,
  redactedJson,
  legacyAgent,
  requireRunnerAgent,
  isRunnerToken,
  agentCredentialReturnContext,
  sealForRunner,
  type RunnerResult,
  type RunnerPluginAgentTarget,
  type OpenRouterRoute,
} from "../runner-protocol";
import { checkoutPatterns, exclusionPatterns } from "../worktree-checkout";
import {
  checkoutPolicyFiles,
  anyPathMatches,
  createCloseoutSession,
  createReviewCommandRunner,
  type CloseoutSessionEvent,
  type EarlierFinding,
  reviewInstructions,
  runReviewCommand,
} from "../closeout-spec";
import {
  closeSync,
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  readdirSync,
  readFileSync,
  constants,
  fchmodSync,
  fchownSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  lstatSync,
  openSync,
  writeFileSync,
  renameSync,
  rmSync,
  rmdirSync,
  unlinkSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname, join, isAbsolute } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { missingToolchainQuestion } from "./toolchain";
import {
  refreshOpenCodeReturn,
  collectOpenCodeCredential,
  followOpenCodeRenewals,
  googleAiPlanAllowance,
  googleAiPlanModel,
  migrateOpenCodeDatabase,
  placeOpenCodeCredential,
  readOpenCodeVersion,
  usesGoogleAiPlan,
} from "./opencode-credential";
import { setTimeout as delay } from "node:timers/promises";
import {
  createUpdateLimiter,
  REPLIES_PER_TURN,
  REPLY_MAX_LENGTH,
  validateCandidateAttribution,
  excludeInputs,
  INPUT_DIRECTORY,
  assertDescendsFromAny,
  candidateBases,
  checkpointStart,
  CHECKPOINT_COMMIT_MESSAGE,
  ArtifactRejectedError,
  commitCheckpoint,
  commitPolicyMessage,
  snapshotWorktree,
  FOLLOW_UP_INTERRUPTION,
  createAcpPromptLifecycle,
  git,
  installCodexRunHome,
  runAgent,
  runWithShellRecovery,
  accountHomeEnv,
  AccountRedaction,
  agentAccessProfile,
  nativeAccountValues,
  accountAgentEnv,
  accountSecretValues,
  checkRoutedWorkspace,
  routedBaseEnv,
  minimalAgentEnv,
  reconstructAcpPrompt,
  currentRequest,
  recoverAcpConversation,
  materializeImplementationSkills,
  type AcpEvent,
  type CloseoutCarry,
  type RunAgentOptions,
  type RunAgentResult,
  decodePolicyFiles,
  decodePolicyChunk,
  providerCliPath,
  type PolicyFilesLoad,
  withoutGitHubReadPrompt,
  resolveOpencodeCommand,
} from "../acp";
import {
  shareAgentConfigFolders,
  shareRunnerWorkRoot,
  createRunnerResultDirectory,
  openRunnerAccountHome,
  executionAccount,
  providerSignInReady,
  runnerAccountHome,
  ISSUE_VM_MARKER,
  RUNNER_ACCOUNT_HOMES,
  returnRunnerAgentCredentials,
  runnerAccountCache,
  runnerAgentCredentials,
  codexAccountTurn,
  onTmpfs,
  writeReturnedCredentials,
  openRunnerCheckoutToGroup,
  openRunnerRunStatesToGroup,
  readRunnerJob,
  readRunnerJobInputs,
  type RunnerJobInputs,
  runnerRepositoryBlobsPath,
  runnerRepositoryBundlePath,
  runnerSessionBundlePath,
  runnerTaskRepositoryPath,
  runnerHelperRepositories,
  RunnerJobSchema,
  sharedDirectoryAllowed,
  type RunnerAccountOwners,
  type RunnerJob,
  type RunnerResults,
  type RunnerSpool,
} from "../runner-execution";
import {
  readRunnerAnswer,
  runnerFollowUpRequestId,
  runnerHandoverRequestId,
  RUNNER_PRESERVE_STALLED_ID,
  runnerCheckpointRequestId,
  runnerCheckpointPublishedId,
  RUNNER_CODE_ADDRESS_ID,
  runnerGitHubReadId,
  runnerGitHubReadFailedId,
  GITHUB_READ_TOKENS_PER_TURN,
} from "../runner-answers";
import { openGitHubReadConfig, type GitHubReadConfig, type GitHubReadSource } from "./github-read";
import {
  installRuntimes,
  prependRuntimePath,
  RUNNER_BIN_DIR,
  runnerMiseDirectories,
  withAgentBin,
  withoutRunnerBin,
} from "../runner-mise";
import {
  checkDeveloperLogin,
  claudeLimits,
  claudeUsageLimits,
  codexLimits,
  readClaudeRateLimits,
  readCodexRateLimits,
  type AgentLimit,
  type RateLimitReader,
  type LoginCommandRunner,
} from "../install";
import {
  RUNNER_ARTIFACT_COUNT_LIMIT,
  RunnerArtifactSchema,
  RunnerEventSchema,
  parseRecallRequest,
  parseRememberOperations,
  RunnerHelperResultSchema,
  RUNNER_PROBE_DIRECTORY,
  type RunnerProbeResult,
  RUNNER_SKILL_FOLDERS,
  AGENT_SIGNED_OUT,
  GITHUB_READ_CONFIRM_MS,
  GITHUB_READ_FAILURES,
  HOST_TOOL_LIMITS,
  HostToolArgumentsSchema,
  RUNNER_HELPER_REPOSITORIES,
  RunnerRepositoryNameSchema,
  type GitHubReadFailure,
  type HostToolDefinitions,
  type RunnerArtifact,
  type RunnerCommand,
  type ProviderCapability,
  sameProvider,
  type RunnerEvent,
  type RunnerHandoverFailure,
  type RunnerInstalledRuntime,
  type RunnerRecallRequest,
  type RunnerRememberOperation,
} from "../runner-protocol";
import { checkoutProbeWorktree, probeOutcome } from "./probe-checkout";

import { AGENT_SESSION_MAX_BYTES } from "../agent-sessions";
import { excludeRunnerInputs } from "./input-exclude";
import { agentWaitTracker } from "./agent-wait";
import { runTool, type ToolTransport } from "./tool";
import { runBrowser } from "./browser";
import { assertIsolatedCheckGuest } from "./isolated-guest";
import { compactAcpEvent } from "./compact";
import { fillMissingObjects, MissingObjectsError } from "./missing-objects";
import {
  SESSION_BUNDLE_FILE,
  SESSION_METADATA_FILE,
  SessionTooLargeError,
  writeFileSessionBundle,
} from "./session-snapshot";
import {
  removeRestoredSession,
  restoreFileSessionBundle,
  SessionIntegrityError,
  type RestoredAgentSession,
} from "./session-restore";

export {
  compactAcpEvent,
  SESSION_BUNDLE_FILE,
  SESSION_METADATA_FILE,
  writeFileSessionBundle,
  restoreFileSessionBundle,
};

export interface RunnerWorkerOptions {
  job: RunnerJob;
  repositoryBundle?: string;
  repositoryBlobs?: string;
  repositorySnapshot?: string;
  sessionBundle?: string;
  openCodeExecution?: OpenCodeExecution;
  inputs?: RunnerJobInputs;
  outputDirectory: string;
  workRoot: string;
  home: string;
  resultsGid: number;
  owners?: RunnerAccountOwners;
  signal?: AbortSignal;
  runAgent?: (options: RunAgentOptions) => Promise<RunAgentResult>;
  launch?: Pick<RunAgentOptions, "command" | "args" | "env">;
  answer?: (requestId: string, signal: AbortSignal) => Promise<{ answer: string }>;
  helperRepositories?: () => readonly HelperRepository[];
  followUp?: (sequence: number, signal: AbortSignal) => Promise<string>;
  loginCommand?: LoginCommandRunner;
  codexRateLimits?: RateLimitReader;
  claudeRateLimits?: RateLimitReader;
  resume?: boolean;
  preserveStalled?: boolean;
  skills?: string;
  mise?: { path?: string; timeoutMs?: number };
  providerCli?: (cli: "claude" | "codex") => string;
  /* Invariant: Session rules from the runner installation, never from the server. */
  sessionSupport?: (agent: string) => AgentSessionSupport | undefined;
  sessionProgram?: string;
  sessionCommandMs?: number;
  sessionSnapshotMaxBytes?: number;
  /* Invariant: Resolves once Paws asks for the `sequence`th handover of this run, with the time
   * (ms since the epoch) by which that handover must finish.
   */
  handover?: (sequence: number, signal: AbortSignal) => Promise<{ deadline: number }>;
  handoverStepTimeoutMs?: number;
  checkpoint?: (sequence: number, signal: AbortSignal) => Promise<void>;
  checkpointPublished?: (sequence: number) => string | null;
  checkpointIntervalMs?: number;
  livePreviewSystem?: LivePreviewSystem;
  loadNetwork?: NetworkLoader;
  codeAddress?: () => string | undefined;
  githubRead?: GitHubReadSource;
  githubReadFailures?: () => readonly GitHubReadFailure[];
  githubReadConfirmMs?: number;
  toolTransport?: ToolTransport;
}

export const CHECKPOINT_INTERVAL_MS = 20 * 60_000;

export { CHECKPOINT_COMMIT_MESSAGE };

export const HANDOVER_STEP_TIMEOUT_MS = 60_000;

export const CONVERSATION_RESULT_MARGIN_MS = 30_000;

const CONVERSATION_PREAMBLE =
  "A person wrote about this item. This turn is read-only: read the checkout and answer with the reply tool. Edits, commits and pushes are refused. Call start_work only when the person asked for a change or agreed to one; it ends this turn, and a work turn resumes this session with edits allowed. Its plan holds at most 4,000 characters: summarize what you will change and point at the person's messages instead of quoting them. Never claim to have changed code in this turn.";

const START_WORK_GRACE_MS = 500;

export const HANDOVER_COMMIT_MESSAGE =
  "Save work in progress to hand the session to another runner";

export const QUESTION_COMMIT_MESSAGE = "Save work in progress while the team answers a question";

const QUESTION_TOOL_GRACE_MS = 2_000;

export const RESUME_PROMPT =
  "The agent process stopped unexpectedly. Check git status and the workspace, then continue where you left off.";

function noFollowUp(_sequence: number, signal: AbortSignal): Promise<string> {
  return new Promise((_, reject) =>
    signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
  );
}

export async function runWithFollowUps(
  agent: RunAgentOptions,
  next: (sequence: number, signal: AbortSignal) => Promise<string>,
  runner: (options: RunAgentOptions) => Promise<RunAgentResult> = runAgent,
): Promise<RunAgentResult> {
  const lifecycle = createAcpPromptLifecycle([], runner);
  let prompt = agent.prompt;
  const notify = agent.closeoutCheckResults === "notify";
  let carry: CloseoutCarry | undefined = notify ? {} : undefined;
  let sequence = 1;
  for (;;) {
    const waiting = new AbortController();
    const signal = agent.signal ? AbortSignal.any([waiting.signal, agent.signal]) : waiting.signal;
    const turn = lifecycle.prompt({ ...agent, prompt, ...(carry ? { closeoutCarry: carry } : {}) });
    const delivery = async () => {
      for (;;) {
        const text = await next(sequence, signal);
        sequence++;
        if (text.trim()) return text;
      }
    };
    const message = delivery().then(
      (text) => ({ text }),
      (caughtError1) => {
        journalCaught(caughtError1, "runner-worker.runWithFollowUps.next", null);
        return null;
      },
    );
    const first = await Promise.race([turn.then((result) => ({ result })), message]);
    if (first === null || "result" in first) {
      waiting.abort();
      const { checkResults, ...result } = first?.result ?? (await turn);
      if (result.interrupted && result.stopReason !== "cancelled" && !agent.signal?.aborted) {
        if (notify) carry = {};
        continue;
      }
      if (checkResults && !agent.signal?.aborted) {
        writeJournal(
          `item ${agent.itemId} run ${agent.runId} follow_up source=check_results bytes=${Buffer.byteLength(checkResults)}`,
        );
        prompt = checkResults;
        continue;
      }
      return result;
    }
    writeJournal(
      `item ${agent.itemId} run ${agent.runId} interrupt source=follow_up sequence=${sequence - 1} followUpBytes=${Buffer.byteLength(first.text)}`,
    );
    await lifecycle.interrupt(first.text);
    if (notify) carry = {};
    prompt = first.text;
  }
}

export function remoteCloseoutPolicy(
  emit: (event: {
    type: "closeout_policy";
    requestId: string;
    offset?: number;
    hash?: string;
    includeRulecheckMode: true;
  }) => void,
  answer: (requestId: string, signal: AbortSignal) => Promise<{ answer: string }>,
  signal: AbortSignal,
  now: () => number = Date.now,
): RemoteCloseoutPolicy {
  let cached: { at: number; value: PolicyFilesLoad } | undefined;
  let inflight: Promise<PolicyFilesLoad> | undefined;
  let generation = 0;
  const load = async () => {
    if (cached && now() - cached.at <= REMOTE_POLICY_REUSE_MS) return cached.value;
    if (inflight) return inflight;
    const started = generation;
    const fetching: Promise<PolicyFilesLoad> = fetchRemotePolicy().finally(() => {
      if (inflight === fetching) inflight = undefined;
    });
    inflight = fetching;
    const value = await fetching;
    if (value.ok && started === generation) cached = { at: now(), value };
    return value;
  };
  return Object.assign(load, {
    invalidate() {
      generation++;
      cached = undefined;
      inflight = undefined;
    },
  });

  async function fetchRemotePolicy(): Promise<PolicyFilesLoad> {
    try {
      let content = "";
      let hash: string | undefined;
      let total: number | undefined;
      do {
        const requestId = randomUUID();
        emit({
          type: "closeout_policy",
          requestId,
          offset: content.length,
          includeRulecheckMode: true,
          ...(hash ? { hash } : {}),
        });
        const response = (await answer(requestId, signal)).answer;
        const chunk = decodePolicyChunk(response);
        if (!chunk) {
          const result = decodePolicyFiles(response);
          return content.length === 0 || !result.ok
            ? result
            : { ok: false, message: "Paws sent an invalid Closeout policy chunk" };
        }
        if (
          chunk.offset !== content.length ||
          (hash !== undefined && chunk.hash !== hash) ||
          (total !== undefined && chunk.total !== total) ||
          chunk.offset + chunk.data.length > chunk.total
        )
          return { ok: false, message: "Paws sent an invalid Closeout policy chunk" };
        hash = chunk.hash;
        total = chunk.total;
        content += chunk.data;
      } while (content.length < total);
      if (createHash("sha256").update(content).digest("hex") !== hash)
        return { ok: false, message: "Paws sent an invalid Closeout policy chunk" };
      return decodePolicyFiles(content);
    } catch (error) {
      signal.throwIfAborted();
      journalCaught(error, "runner-worker.remoteCloseoutPolicy.emit", null);
      return {
        ok: false,
        unavailable: true,
        message: `Paws could not provide the Closeout policy: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
}

const REMOTE_POLICY_REUSE_MS = 5 * 60_000;

export type RemoteCloseoutPolicy = (() => Promise<PolicyFilesLoad>) & { invalidate(): void };

export function remoteTestPermit(
  emit: (event: RunnerWorkerEvent) => void,
  answer: NonNullable<RunnerWorkerOptions["answer"]>,
  beginWait: ReturnType<typeof agentWaitTracker>["begin"],
  recordCloseout: (event: CloseoutSessionEvent, testPermit?: boolean) => void,
  retry: (ms: number, signal: AbortSignal) => Promise<void> = (ms, signal) =>
    delay(ms, undefined, { signal }),
): NonNullable<RunAgentOptions["withTestPermit"]> {
  let tail = Promise.resolve();
  return (check, resources, signal, run) => {
    const next = tail.then(async () => {
      signal.throwIfAborted();
      let finished = false;
      try {
        const runner = hostname();
        const endWait = beginWait({
          kind: "test_permit",
          title: testLaneWaitReason(runner).slice(0, 256),
        });
        try {
          let shown: string | undefined;
          for (;;) {
            signal.throwIfAborted();
            const requestId = randomUUID();
            emit({ type: "test_permit", requestId, checkId: check.id, ...resources });
            const permit = RunnerTestPermitAnswerSchema.parse(
              JSON.parse((await answer(requestId, signal)).answer),
            );
            if (permit.granted) break;
            const reason = testLaneWaitReason(runner, null, permit.holder);
            if (shown !== reason) {
              emit({ type: "progress", text: `${check.id}: ${reason}`, notice: true });
              shown = reason;
            }
            await retry(permit.retryAfterMs, signal);
          }
        } finally {
          endWait();
        }
        signal.throwIfAborted();
        return await run((event) => {
          const release = event.type === "finished";
          recordCloseout(event, release);
          finished ||= release;
        });
      } finally {
        if (!finished)
          recordCloseout(
            {
              ...check,
              type: "finished",
              state: "cancelled",
              exitCode: null,
              timedOut: false,
              durationMs: 0,
              stdout: "",
              stderr: "",
              truncated: false,
            },
            true,
          );
      }
    });
    tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
}

export function remoteCiRerun(
  emit: (event: { type: "ci_rerun"; requestId: string; reason: string }) => void,
  answer: (requestId: string, signal: AbortSignal) => Promise<{ answer: string }>,
  signal: AbortSignal,
): (reason: string) => Promise<string> {
  return async (reason) => {
    const requestId = randomUUID();
    emit({ type: "ci_rerun", requestId, reason });
    return decodeHostAnswer((await answer(requestId, signal)).answer, "CI re-run");
  };
}

export function remoteRemember(
  emit: (event: {
    type: "remember";
    requestId: string;
    operations: readonly RunnerRememberOperation[];
  }) => void,
  answer: (requestId: string, signal: AbortSignal) => Promise<{ answer: string }>,
  signal: AbortSignal,
): (operations: unknown) => Promise<string> {
  return async (value) => {
    const parsed = parseRememberOperations(value);
    if (!parsed.ok) throw new Error(parsed.error);
    const requestId = randomUUID();
    emit({ type: "remember", requestId, operations: parsed.operations });
    return decodeHostAnswer((await answer(requestId, signal)).answer, "remember");
  };
}

export function remoteRecall(
  emit: (event: { type: "recall"; requestId: string } & RunnerRecallRequest) => void,
  answer: (requestId: string, signal: AbortSignal) => Promise<{ answer: string }>,
  signal: AbortSignal,
): (request: unknown) => Promise<string> {
  return async (value) => {
    const parsed = parseRecallRequest(value);
    if (!parsed.ok) throw new Error(parsed.error);
    const requestId = randomUUID();
    emit({ type: "recall", requestId, ...parsed.request });
    return decodeHostAnswer((await answer(requestId, signal)).answer, "recall");
  };
}

export function commandTools(
  command: RunnerCommand,
  emit: Parameters<typeof remoteTools>[1],
  answer: Parameters<typeof remoteTools>[2] | undefined,
  signal: AbortSignal | undefined,
): Pick<RunAgentOptions, "hostTools"> {
  if (
    (command.type !== "run" && command.type !== "review" && command.type !== "task") ||
    !command.tools ||
    !answer
  )
    return {};
  return {
    hostTools: remoteTools(
      command.tools,
      emit,
      answer,
      signal ?? new AbortController().signal,
      HOST_TOOL_LIMITS.callsPerCommand,
    ),
  };
}

type HelperRepository = { repository: string; commit: string; path: string };

function withoutWriteBits(path: string): void {
  const info = lstatSync(path);
  if (info.isSymbolicLink()) return;
  if (info.isDirectory()) for (const name of readdirSync(path)) withoutWriteBits(join(path, name));
  chmodSync(path, info.mode & 0o7555);
}

export function commandRepositories(
  command: RunnerCommand,
  emit: (event: { type: "repository"; requestId: string; repository: string }) => void,
  answer: Parameters<typeof remoteTools>[2] | undefined,
  signal: AbortSignal | undefined,
  worktree: string,
  published: (() => readonly HelperRepository[]) | undefined,
): { addRepository?: NonNullable<RunAgentOptions["addRepository"]>; preload(): void } {
  const copied = new Map<string, string>();
  const run = command.type === "run";
  const copy = (added: HelperRepository) => {
    const target = join(worktree, "repositories", added.repository);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    cpSync(added.path, target, { recursive: true, force: false, errorOnExist: true });
    if (run) withoutWriteBits(target);
    copied.set(added.repository, added.commit);
  };
  const done = (repository: string) => ({
    text: `Added at ${run ? join(worktree, "repositories", repository) : `repositories/${repository}`} (commit ${copied.get(repository)}).`,
  });
  const consult = command.type === "helper" && command.purpose === "consult";
  const preloaded = consult ? command.repositories : [];
  if (
    (command.type === "run" ? !command.addRepositories : !preloaded) ||
    (!answer && !consult) ||
    !published
  )
    return { preload() {} };
  const preload = () => {
    for (const added of published())
      if (preloaded?.includes(added.repository) && !copied.has(added.repository)) copy(added);
  };
  if (consult || !answer) return { preload };
  const asked = new Set<string>();
  return {
    preload,
    async addRepository(input) {
      const parsed = RunnerRepositoryNameSchema.safeParse(input);
      if (!parsed.success) return { text: "Pass repository as owner/name.", isError: true };
      const repository = parsed.data;
      const refused = { text: `Paws could not add ${repository}.`, isError: true };
      if (copied.has(repository)) return done(repository);
      if (
        !asked.has(repository) &&
        new Set([...asked, ...copied.keys()]).size >= RUNNER_HELPER_REPOSITORIES
      )
        return refused;
      asked.add(repository);
      const requestId = randomUUID();
      emit({ type: "repository", requestId, repository });
      let decoded: { path?: unknown; commit?: unknown; error?: unknown };
      try {
        decoded = JSON.parse(
          (await answer(requestId, signal ?? new AbortController().signal)).answer,
        );
      } catch (error) {
        journalCaught(error, "runner-worker.addRepository.answer", null);
        return refused;
      }
      if (typeof decoded.error === "string") return { text: decoded.error, isError: true };
      const added = published().find(
        (entry) =>
          entry.repository === repository &&
          entry.commit === decoded.commit &&
          entry.path === decoded.path,
      );
      if (!added) return refused;
      try {
        copy(added);
      } catch (error) {
        journalCaught(error, "runner-worker.addRepository.copy", null);
        return refused;
      }
      return done(repository);
    },
  };
}

export function remoteTools(
  definitions: HostToolDefinitions,
  emit: (event: {
    type: "tool";
    requestId: string;
    name: string;
    arguments: Record<string, unknown>;
  }) => void,
  answer: (requestId: string, signal: AbortSignal) => Promise<{ answer: string }>,
  signal: AbortSignal,
  limit: number = HOST_TOOL_LIMITS.callsPerCommand,
): NonNullable<RunAgentOptions["hostTools"]> {
  let calls = 0;
  return {
    definitions,
    async call(name, args) {
      if (!definitions.some((tool) => tool.name === name))
        return { text: "That tool is not available.", isError: true };
      if (Buffer.byteLength(JSON.stringify(args) ?? "") > HOST_TOOL_LIMITS.argumentBytes)
        return {
          text: `The arguments exceed ${HOST_TOOL_LIMITS.argumentBytes} bytes.`,
          isError: true,
        };
      const parsed = HostToolArgumentsSchema.safeParse(args);
      if (!parsed.success) return { text: "The arguments must be a JSON object.", isError: true };
      if (++calls > limit)
        return {
          text: `This run already made ${limit} tool calls.`,
          isError: true,
        };
      const requestId = randomUUID();
      emit({ type: "tool", requestId, name, arguments: parsed.data });
      let decoded: { text?: unknown; isError?: unknown };
      try {
        decoded = JSON.parse((await answer(requestId, signal)).answer) as typeof decoded;
      } catch {
        return { text: "Paws sent an invalid tool answer.", isError: true };
      }
      if (typeof decoded.text !== "string")
        return { text: "Paws sent an invalid tool answer.", isError: true };
      return decoded.isError === true
        ? { text: decoded.text, isError: true }
        : { text: decoded.text };
    },
  };
}

function decodeHostAnswer(response: string, what: string): string {
  let decoded: { answer?: unknown; error?: unknown };
  try {
    decoded = JSON.parse(response) as { answer?: unknown; error?: unknown };
  } catch {
    throw new Error(`Paws sent an invalid ${what} answer`);
  }
  if (typeof decoded.error === "string") throw new Error(decoded.error);
  if (typeof decoded.answer !== "string") throw new Error(`Paws sent an invalid ${what} answer`);
  return decoded.answer;
}

export type RunnerWorkerEvent =
  | { type: "closeout_output"; sha256: string }
  | {
      type: "closeout_policy";
      requestId: string;
      offset?: number;
      hash?: string;
      includeRulecheckMode?: true;
    }
  | { type: "test_permit"; requestId: string; checkId: string; cpus: number; memory_gb: number }
  | { type: "ci_rerun"; requestId: string; reason: string }
  | { type: "remember"; requestId: string; operations: readonly RunnerRememberOperation[] }
  | ({ type: "recall"; requestId: string } & RunnerRecallRequest)
  | { type: "tool"; requestId: string; name: string; arguments: Record<string, unknown> }
  | { type: "repository"; requestId: string; repository: string }
  | { type: "acp"; event: AcpEvent }
  | {
      type: "question";
      previewReview?: { head: string; checks: string[] };
      requestId: string;
      question: string;
      context?: string;
      options: readonly unknown[];
    }
  | { type: "artifact"; requestId: string; artifact: RunnerArtifact }
  | Extract<
      RunnerEvent,
      {
        type:
          | "plan"
          | "pull_request"
          | "progress"
          | "reply"
          | "closeout"
          | "hook_failed"
          | "github_read_failed"
          | "session_restore"
          | "handover"
          | "handover_interrupted"
          | "agent_wait_started"
          | "agent_wait_ended"
          | "checkpoint"
          | "preview";
      }
    >;

export interface RunnerWorkerResult {
  executionId: string;
  commandId: string;
  run: Omit<RunAgentResult, "usage"> &
    Pick<RunnerResult, "usage" | "missingObjects" | "toolReport"> & { agentLimits?: AgentLimit[] };
  candidateSha?: string;
  reviewText?: string;
  text?: string;
  replies?: string[];
  startWork?: string;
  probe?: RunnerProbeResult;
  login?: {
    agent: string;
    authenticated: boolean;
    method: "subscription" | "api_key" | "other" | "none";
  };
}

const usageSchema = RunnerResultSchema.shape.usage.unwrap().shape;

function reportedUsage(
  usage: RunAgentResult["usage"],
  sessionCost: unknown,
  sessionId: string | undefined,
): RunnerResult["usage"] {
  const tokens = usageSchema.tokens.safeParse({
    input: usage?.inputTokens,
    output: usage?.outputTokens,
    total: usage?.totalTokens,
    ...(usage?.thoughtTokens !== undefined ? { thought: usage.thoughtTokens } : {}),
    ...(usage?.cachedReadTokens !== undefined ? { cachedRead: usage.cachedReadTokens } : {}),
    ...(usage?.cachedWriteTokens !== undefined ? { cachedWrite: usage.cachedWriteTokens } : {}),
  });
  const cost = usageSchema.cost.unwrap().strip().safeParse(sessionCost);
  if (!tokens.success && !cost.success) return undefined;
  const session = usageSchema.sessionId.safeParse(sessionId);
  return {
    ...(tokens.success ? { tokens: tokens.data } : {}),
    ...(cost.success ? { cost: cost.data } : {}),
    ...(session.success && session.data !== undefined ? { sessionId: session.data } : {}),
  };
}

const ACTIVITY_JOURNAL_LIMIT = 15 * 1024 * 1024;

function outputFile(directory: string, name: string, resultsGid: number): number {
  const fd = openSync(
    join(directory, name),
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o640,
  );
  try {
    fchownSync(fd, process.getuid!(), resultsGid);
    fchmodSync(fd, 0o640);
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function replaceOutputFile(
  options: { outputDirectory: string; resultsGid: number },
  name: string,
  contents: string,
): void {
  const stagingName = `.${name}-${randomUUID()}.tmp`;
  const stagingPath = join(options.outputDirectory, stagingName);
  try {
    const fd = outputFile(options.outputDirectory, stagingName, options.resultsGid);
    try {
      writeFileSync(fd, contents);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(stagingPath, join(options.outputDirectory, name));
  } finally {
    rmSync(stagingPath, { force: true });
  }
}

function returnSealed(
  options: { outputDirectory: string; resultsGid: number },
  home: string,
  executionId: string,
  sealed: string,
): void {
  if (onTmpfs(home)) writeReturnedCredentials(home, executionId, sealed);
  else replaceOutputFile(options, "credentials.json", sealed);
}

function createJournal(options: { outputDirectory: string; resultsGid: number }): number {
  const journalName = `.events-${randomUUID()}.tmp`;
  const journalPath = join(options.outputDirectory, journalName);
  let journal: number | undefined;
  try {
    journal = outputFile(options.outputDirectory, journalName, options.resultsGid);
    fsyncSync(journal);
    renameSync(journalPath, join(options.outputDirectory, "events.jsonl"));
    const directory = openSync(options.outputDirectory, constants.O_RDONLY | constants.O_DIRECTORY);
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
    return journal;
  } catch (error) {
    if (journal !== undefined) closeSync(journal);
    throw error;
  } finally {
    rmSync(journalPath, { force: true });
  }
}

function appendJournal(directory: string): number {
  rmSync(join(directory, "candidate.bundle"), { force: true });
  return openSync(
    join(directory, "events.jsonl"),
    constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW,
  );
}

function turnEnded(run: RunAgentResult, conversationLimit: boolean): string {
  return [
    run.exitSignal
      ? `The agent process was killed by ${run.exitSignal}.`
      : run.exitCode !== undefined
        ? `The agent process exited with code ${run.exitCode}.`
        : undefined,
    conversationLimit
      ? "Paws stopped it at the conversation's time limit."
      : run.timeLimitMs !== undefined
        ? `Paws stopped it at its time limit of ${spoken(run.timeLimitMs)}.`
        : undefined,
    run.durationMs !== undefined ? `The turn ran ${spoken(run.durationMs)}.` : undefined,
  ]
    .filter(Boolean)
    .join(" ");
}

function spoken(ms: number): string {
  const seconds = Math.round(ms / 1000);
  const parts = [
    [Math.floor(seconds / 3600), "hour"],
    [Math.floor(seconds / 60) % 60, "minute"],
    [seconds < 60 ? seconds : 0, "second"],
  ] as const;
  const said = parts
    .filter(([count]) => count > 0)
    .map(([count, unit]) => `${count} ${unit}${count === 1 ? "" : "s"}`);
  return said.length > 0 ? said.join(" ") : "0 seconds";
}

/* Why: Removes an earlier command's checkout of the same run, so the new one is never merged into
 * it.
 */
function addedRepositoriesRoot(workRoot: string, executionId: string): string {
  return join(workRoot, ".paws", "runs", executionId);
}

function removeLeftoverCheckout(path: string): void {
  let info;
  try {
    info = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid!())
    throw new Error("Unsafe runner workspace");
  function remove(entry: string): void {
    const entryInfo = lstatSync(entry);
    if (!entryInfo.isDirectory()) return unlinkSync(entry);
    /* Security: Agents may leave read-only folders; never follow a link while making them
     * removable.
     */
    chmodSync(entry, 0o700);
    for (const name of readdirSync(entry)) remove(join(entry, name));
    rmdirSync(entry);
  }
  remove(path);
}

/* Invariant: Bundles the agent session a run's turn used into the output directory, with a description the runner runtime uploads. A bundle over the cap is skipped with a notice. Any other failure is logged without contents and never fails the run. */
async function snapshotAgentSession(
  options: RunnerWorkerOptions,
  executionId: string,
  agent: string,
  session: {
    sessionId: string;
    workspacePath: string;
    commitSha: string;
    turn: number;
  },
  emit: (event: RunnerWorkerEvent) => void,
  redact?: (text: string) => string,
): Promise<void> {
  const support = (options.sessionSupport ?? sessionFor)(agent);
  if (!support) return;
  const stagingName = `.session-${randomUUID()}.tmp`;
  const stagingPath = join(options.outputDirectory, stagingName);
  try {
    if (redact && redact(session.sessionId) !== session.sessionId) return;
    options.openCodeExecution?.clean();
    const fd = outputFile(options.outputDirectory, stagingName, options.resultsGid);
    let bundle: Awaited<ReturnType<typeof writeFileSessionBundle>>;
    try {
      const target = {
        home: options.home,
        sessionId: session.sessionId,
        output: fd,
        maxBytes: Math.min(
          options.sessionSnapshotMaxBytes ?? AGENT_SESSION_MAX_BYTES,
          AGENT_SESSION_MAX_BYTES,
        ),
        ...(redact ? { redact } : {}),
      };
      const input = { ...target, cwd: session.workspacePath };
      bundle =
        support.kind === "files"
          ? await writeFileSessionBundle(support, input)
          : await exportSession(options, support, input);
      options.signal?.throwIfAborted();
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (!bundle) {
      console.warn(JSON.stringify({ event: "agent_session_snapshot_missing", executionId }));
      return;
    }
    renameSync(stagingPath, join(options.outputDirectory, SESSION_BUNDLE_FILE));
    replaceOutputFile(
      options,
      SESSION_METADATA_FILE,
      JSON.stringify({
        agent,
        ...session,
        sizeBytes: bundle.sizeBytes,
        sha256: bundle.sha256,
      }),
    );
    console.warn(
      JSON.stringify({
        event: "agent_session_snapshot",
        executionId,
        files: bundle.files.length,
        refused: bundle.refused,
        sizeBytes: bundle.sizeBytes,
      }),
    );
  } catch (error) {
    if (error instanceof SessionTooLargeError) {
      console.warn(JSON.stringify({ event: "agent_session_snapshot_too_large", executionId }));
      try {
        emit({
          type: "progress",
          text: `The ${agent[0]!.toUpperCase() + agent.slice(1)} session is too large to save for a move.`,
          notice: true,
        });
      } catch (caught) {
        journalCaught(caught, "runner-worker.snapshotAgentSession.notice", null);
      }
      return;
    }
    console.warn(JSON.stringify({ event: "agent_session_snapshot_failed", executionId }));
  } finally {
    rmSync(stagingPath, { force: true });
  }
}

function resumedSession(directory: string): string | undefined {
  let sessionId: string | undefined;
  for (const line of readFileSync(join(directory, "events.jsonl"), "utf8").split("\n")) {
    if (!line) continue;
    try {
      const entry = JSON.parse(line) as { type?: string; event?: AcpEvent };
      if (entry.type === "acp" && entry.event?.type === "session_started")
        sessionId = entry.event.sessionId;
    } catch (caughtError1) {
      journalCaught(caughtError1, "runner-worker.resumedSession.parse", null);
    }
  }
  return sessionId;
}

export function reviewCommandEnv(
  agent: "claude" | "codex",
  env: NodeJS.ProcessEnv,
  route?: OpenRouterRoute,
): NodeJS.ProcessEnv {
  if (
    route &&
    (!env.HOME || agent !== "codex" || !env.CODEX_HOME || env.MODEL_PROVIDER !== "openrouter")
  )
    throw new Error("OpenRouter review requires an isolated Codex account");
  return env.HOME ? { ...env, ...accountAgentEnv(agent, env.HOME, route) } : env;
}

async function reviewCommandTurn(input: {
  route?: OpenRouterRoute;
  redaction: AccountRedaction;
  agent: "claude" | "codex";
  model: string;
  effort?: string;
  base: string;
  head: string;
  brief?: string;
  earlier?: readonly EarlierFinding[];
  worktree: string;
  executable: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal?: AbortSignal;
  onText: (text: string) => void;
  onCost: (cost: NonNullable<NonNullable<RunnerResult["usage"]>["cost"]>) => void;
}): Promise<RunAgentResult> {
  let env: NodeJS.ProcessEnv;
  try {
    if (input.route) checkRoutedWorkspace(input.agent, input.worktree);
    env = reviewCommandEnv(input.agent, input.env, input.route);
    input.redaction.remember([
      env.CLAUDE_CODE_OAUTH_TOKEN ?? "",
      env.ANTHROPIC_API_KEY ?? "",
      env.OPENAI_API_KEY ?? "",
    ]);
  } catch (error) {
    journalCaught(error, "runner-worker.reviewCommandTurn.token", null);
    return {
      role: "reviewer",
      stopReason: "error",
      errorMessage: error instanceof Error ? error.message : "The agent sign-in is unreadable",
      timedOut: false,
      cancelled: false,
      authRequired: true,
      agentExited: true,
    };
  }
  const outcome = await runReviewCommand(
    createReviewCommandRunner({
      env,
      timeoutMs: input.timeoutMs,
      ...(input.signal ? { signal: input.signal } : {}),
    }),
    {
      redact: (text) => input.redaction.text(text),
      refresh: () => input.redaction.refresh?.(),
      agent: input.agent,
      model: input.model,
      ...(input.effort !== undefined ? { effort: input.effort } : {}),
      command: input.executable,
      base: input.base,
      head: input.head,
      cwd: input.worktree,
      instructions: reviewInstructions({
        ...(input.brief ? { brief: input.brief } : {}),
        ...(input.earlier ? { earlier: input.earlier } : {}),
      }),
    },
  );
  if (outcome.usage?.cost) input.onCost(outcome.usage.cost);
  const cancelled = input.signal?.aborted === true;
  const ended = {
    role: "reviewer" as const,
    identity: input.route
      ? { ...outcome.producer, provider: input.route.method, model: input.route.model }
      : outcome.producer,
    ...(outcome.usage?.tokens ? { usage: outcome.usage.tokens } : {}),
    ...(outcome.producer.session ? { sessionId: outcome.producer.session } : {}),
    timedOut: false,
    cancelled,
    authRequired: !outcome.ok && AGENT_SIGNED_OUT.test(outcome.reason),
    agentExited: true,
  };
  if (cancelled) return { ...ended, stopReason: "cancelled", errorMessage: "Review cancelled" };
  if (!outcome.ok) return { ...ended, stopReason: "error", errorMessage: outcome.reason };
  const findings = outcome.findings.map((finding) => ({
    ...input.redaction.record(finding, true),
    severity: finding.severity,
  }));
  input.onText(JSON.stringify(findings));
  return { ...ended, stopReason: "end_turn" };
}

const SNAPSHOT_REFS = "refs/paws/snapshot";

async function partialSnapshotClone(
  bundle: string,
  blobs: string,
  worktree: string,
  invokeGit: (args: string[]) => Promise<string>,
): Promise<void> {
  await invokeGit(["-c", "core.hooksPath=/dev/null", "init", "-q", "--", worktree]);
  for (const [key, value] of [
    ["core.repositoryformatversion", "1"],
    ["extensions.partialClone", "origin"],
    ["remote.origin.url", "/nonexistent/paws-snapshot-has-no-remote"],
    ["remote.origin.promisor", "true"],
    ["remote.origin.partialclonefilter", "blob:none"],
  ] as const)
    await invokeGit(["-C", worktree, "config", key, value]);
  const pack = join(worktree, ".git", "objects", "pack", "snapshot.pack");
  copyFileSync(blobs, pack, constants.COPYFILE_EXCL);
  chmodSync(pack, 0o400);
  await invokeGit(["-C", worktree, "index-pack", pack]);
  writeFileSync(join(worktree, ".git", "objects", "pack", "snapshot.promisor"), "", {
    flag: "wx",
    mode: 0o400,
  });
  await invokeGit([
    "-C",
    worktree,
    "fetch",
    "-q",
    "--no-tags",
    "--",
    bundle,
    `+refs/heads/*:${SNAPSHOT_REFS}/*`,
  ]);
}

function refuseSignIn(
  options: Pick<RunnerWorkerOptions, "outputDirectory" | "resultsGid" | "resume">,
  executionId: string,
  command: Exclude<RunnerJob["command"], { type: "checks" }>,
  errorMessage?: string,
  authRequired = true,
): RunnerWorkerResult {
  const agent = command.type === "login_check" ? command.agent : command.profile.agent;
  const result: RunnerWorkerResult = {
    executionId,
    commandId: command.id,
    run: {
      role: command.type === "review" ? "reviewer" : "implementer",
      stopReason: "error",
      errorMessage: errorMessage ?? `No signed-in ${agent} account on this runner`,
      cancelled: false,
      timedOut: false,
      authRequired,
      agentExited: false,
    },
  };
  if (command.type === "login_check")
    result.login = { agent, authenticated: false, method: "none" };
  closeSync(options.resume ? appendJournal(options.outputDirectory) : createJournal(options));
  replaceOutputFile(options, "result.json", JSON.stringify(result));
  return result;
}

export async function executeRunnerCommand(
  options: RunnerWorkerOptions,
): Promise<RunnerWorkerResult> {
  const job = RunnerJobSchema.parse(options.job);
  const command = job.command;
  if (process.getuid?.() === 0) throw new Error("Runner agents must run as a non-root user");
  const agentPackage = commandAgentPackage(command);
  // Invariant: A package's own program also reads and writes its sessions and database.
  const packageProgram = agentPackage && options.launch?.command;
  if (packageProgram) options = { ...options, sessionProgram: packageProgram };
  const openCodeProgram = () => packageProgram || resolveOpencodeCommand().command;
  const checks = command.type === "checks";
  if (checks) {
    const expiry = AbortSignal.timeout(
      Math.max(0, Math.min(2_147_483_647, command.expiresAt - Date.now())),
    );
    options = {
      ...options,
      signal: options.signal ? AbortSignal.any([options.signal, expiry]) : expiry,
    };
  }
  const repository = command.type === "run" || command.type === "review" || checks;
  const task = command.type === "task";
  const talk = command.type === "helper" ? command.conversation : undefined;
  const probeWrite = command.type === "helper" ? command.probe : undefined;
  let probeMain: string | undefined;
  const phase =
    (repository || task) && options.resume !== true
      ? startPhaseClock({
          ids: {
            item: command.itemId,
            run: "runId" in command ? command.runId : job.executionId,
            execution: job.executionId,
          },
          startedAt: command.issuedAt,
        })
      : () => {};
  phase("worker");
  let failurePhase = "checkout";
  const enterPhase = (name: string) => {
    failurePhase = name;
    replaceOutputFile(options, "phase.txt", name);
    console.warn(JSON.stringify({ event: "worker_phase", phase: name }));
  };
  if (
    ![options.outputDirectory, options.workRoot, options.home].every(isAbsolute) ||
    (options.skills !== undefined && !isAbsolute(options.skills)) ||
    !Number.isSafeInteger(options.resultsGid) ||
    options.resultsGid < 0 ||
    (repository || probeWrite !== undefined) !== (options.repositoryBundle !== undefined) ||
    (options.repositoryBlobs !== undefined && !repository) ||
    (task && command.repository !== undefined) !== (options.repositorySnapshot !== undefined)
  )
    throw new Error("Invalid runner worker configuration");
  const provider = externalProvider(command);
  if (!checks && !provider) {
    const id = command.type === "login_check" ? command.agent : command.profile.agent;
    if (!legacyAgent(id))
      return refuseSignIn(options, job.executionId, command, "Unknown agent on this runner: " + id);
  }
  const binding = executionAccount(command);
  const route = binding?.account.route;
  if (route && (!job.credentials || options.resume || options.preserveStalled))
    throw new Error("OpenRouter requires a fresh managed credential");
  if (
    !checks &&
    (command.type === "login_check" ? command.agent : command.profile.agent) === "grok"
  )
    return refuseSignIn(
      options,
      job.executionId,
      command,
      "Grok is no longer supported by this runner.",
    );
  if (!binding && !checks) return refuseSignIn(options, job.executionId, command);
  if (
    binding &&
    (command.type === "probe" || command.type === "login_check") &&
    !existsSync(runnerAccountHome(options.home, binding.account))
  )
    return refuseSignIn(options, job.executionId, command);
  const home = binding
    ? openRunnerAccountHome(options.home, binding.account, binding.agent, {
        provider,
        ...(options.owners ? { owners: options.owners } : {}),
      })
    : options.workRoot;
  let temporary = options.openCodeExecution;
  const issueVm = existsSync(ISSUE_VM_MARKER);
  const issueOpenCode = !!temporary || (issueVm && binding?.agent === "opencode");
  let credentialsReturned = false;
  let exitPending = false;
  let codexTurn: ReturnType<typeof codexAccountTurn> | undefined;
  const codexFailure = new Error("Codex sign-in return or cleanup could not be verified");
  const handoffFailure = new Error("OpenCode sign-in return or cleanup could not be verified");

  let placedOpenCode: string | null = null;
  let stopFollowing: (() => void) | undefined;
  const googlePlan = !!binding && usesGoogleAiPlan(home, binding.agent);
  const returnCredentials = () => {
    stopFollowing?.();
    stopFollowing = undefined;
    const recipient = job.credentials?.certificate;
    if (exitPending || credentialsReturned || !recipient || !binding) return;
    credentialsReturned = true;
    try {
      temporary?.clean();
      if (!temporary && placedOpenCode !== null) collectOpenCodeCredential(home, placedOpenCode);
      returnRunnerAgentCredentials(home, binding.agent, job.executionId, (files) => {
        codexTurn?.renew(files);
        if (temporary && placedOpenCode !== null)
          refreshOpenCodeReturn(files, temporary.directory, placedOpenCode);
        const sealed = sealForRunner(
          recipient,
          JSON.stringify(files),
          agentCredentialReturnContext(job.executionId),
        );
        if (issueOpenCode) {
          if (!onTmpfs(home)) throw handoffFailure;
          writeReturnedCredentials(home, job.executionId, sealed, true);
        } else returnSealed(options, home, job.executionId, sealed);
      });
      temporary?.finish();
      codexTurn?.close();
      codexTurn = undefined;
    } catch (error) {
      if (codexTurn) throw codexFailure;
      if (issueOpenCode) {
        throw handoffFailure;
      }
      journalCaught(
        error,
        "runner-worker.returnCredentials",
        "itemId" in command ? command.itemId : null,
      );
    }
  };
  for (const agentFolder of checks ? [] : [".codex", ".claude", ".grok"]) {
    const folder = join(home, agentFolder);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const info = lstatSync(folder);
    const self = process.getuid?.();
    if (info.uid === self && options.owners && self !== options.owners.runnerUid) {
      if (info.mode & 0o007) chmodSync(folder, 0o770);
    } else if (info.uid === self) chmodSync(folder, 0o700);
    else if (
      !info.isDirectory() ||
      !options.owners ||
      !sharedDirectoryAllowed(info, {
        owners: [options.owners.runnerUid],
        gid: options.owners.agentGid,
        mode: 0o770,
      })
    )
      throw new Error("Agent provider folder is not shared with the agent group");
  }
  /* Invariant: A run's Codex home links each entry of `.codex`; a missing `sessions` folder would
   * leave the rollout in that run's own folder, where the turn-end snapshot can't find it.
   */
  if (!checks) {
    mkdirSync(join(home, ".codex", "sessions"), { recursive: true, mode: 0o700 });
    options.signal?.throwIfAborted();
  }
  for (const [name, kind] of [
    ...(options.resume ? [] : [["events.jsonl", "journal"] as const]),
    ["result.json", "result"] as const,
  ]) {
    try {
      lstatSync(join(options.outputDirectory, name));
      throw new Error(`Runner ${kind} already exists`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      journalCaught(
        error,
        "runner-worker.executeRunnerCommand.lstatSync",
        "itemId" in command ? command.itemId : null,
        "optional file may be absent",
      );
    }
  }
  const resumed = options.resume === true;
  const resumedId = resumed && !checks ? resumedSession(options.outputDirectory) : undefined;
  if (!resumed) {
    const claim = outputFile(options.outputDirectory, ".worker-claim", options.resultsGid);
    try {
      fsyncSync(claim);
    } finally {
      closeSync(claim);
    }
  }
  if (!checks) replaceOutputFile(options, "agent-state.txt", "starting");
  // Invariant: Even a failed checkout returns credentials. Recover and verify any pending rotation first.
  if (job.credentials && binding?.agent === "codex" && !provider) {
    // Invariant: A retry can restore the original sign-in after a newer return was already sealed.
    if (
      runnerAgentCredentials(options.home).readReturned?.(binding.account, job.executionId) ||
      lstatSync(join(options.outputDirectory, "credentials.json"), { throwIfNoEntry: false })
    )
      throw codexFailure;
    codexTurn = codexAccountTurn(
      home,
      job.executionId,
      !!(options.preserveStalled || options.resume),
    );
  }
  const eventJournal = resumed ? appendJournal(options.outputDirectory) : createJournal(options);
  let journalSize = fstatSync(eventJournal).size;
  let activityOmitted = false;
  const updates = createUpdateLimiter();
  const replies = new Map<string, number>();
  const sentReplies: string[] = [];
  let startWorkPlan: string | undefined;
  const workStart = new AbortController();
  let githubRead: GitHubReadConfig | undefined;
  let checkout: string | undefined;
  let runTemp: string | undefined;
  const redaction = new AccountRedaction();
  const envByTarget = targetEnvironments(command, options.inputs?.inputFiles ?? []);
  const runValues = Object.values(envByTarget).flatMap((env) => Object.values(env));
  redaction.remember(runValues);
  redaction.resetOnTool = !!talk;
  // Security: A short account value must not obscure a longer GitHub token prefix.
  if (command.type === "run" && command.githubRead)
    redaction.beforeText = (text) => redactGitHubTokens(text, githubRead?.tokens());
  const sessionRedactor = () =>
    command.type === "run" && command.githubRead
      ? (text: string) => redactGitHubTokens(redaction.bytes(text), githubRead?.tokens())
      : redaction.active
        ? (text: string) => redaction.bytes(text)
        : undefined;
  function emit(event: RunnerWorkerEvent): void {
    const stamped = { ...accountSafeEvent(event, redaction), t: new Date().toISOString() };
    const line = `${command.type === "run" && command.githubRead ? redactedJson(stamped, githubRead?.tokens()) : JSON.stringify(stamped)}\n`;
    const length = Buffer.byteLength(line);
    if (event.type === "acp" && journalSize + length > ACTIVITY_JOURNAL_LIMIT) {
      if (activityOmitted) return;
      activityOmitted = true;
      emit({
        type: "progress",
        text: "The run's event journal is nearly full. Later agent activity is omitted.",
      });
      return;
    }
    if (length > 262_144 || journalSize + length > 16_777_216)
      throw new Error("Runner event journal exceeds size limit");
    writeFileSync(eventJournal, line);
    fsyncSync(eventJournal);
    journalSize += length;
  }
  function recordCloseout(progress: CloseoutSessionEvent, testPermit = false): void {
    if (journalSize > 8_388_608 && !testPermit) return;
    const parsed = RunnerEventSchema.safeParse({
      type: "closeout",
      progress: testPermit && progress.type === "finished" ? { ...progress, testPermit } : progress,
    });
    if (!parsed.success || parsed.data.type !== "closeout") return;
    if (parsed.data.progress.type !== "output") return emit(parsed.data);
    const snapshot = redactedJson(accountSafeEvent(parsed.data, redaction), githubRead?.tokens());
    replaceOutputFile(options, "closeout-output.json", snapshot);
    emit({ type: "closeout_output", sha256: createHash("sha256").update(snapshot).digest("hex") });
  }
  function finishResult(contents: string): void {
    replaceOutputFile(
      options,
      "result.json",
      runValues.length ? redactedJson(JSON.parse(contents), runValues) : contents,
    );
    const directory = openSync(
      options.outputDirectory,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
  }
  const workerFailure = (
    name: string,
    error: unknown,
    ended?: string,
    secrets: readonly string[] | null = [],
  ) => {
    // Security: Without the original keys, even a short failure detail may reveal them.
    if (secrets === null) return `Run failed during ${name}: the agent sign-in is unreadable.`;
    redaction.remember(secrets);
    const message = redactGitHubTokens(
      redaction.text(error instanceof Error ? error.message : String(error)),
      githubRead?.tokens(),
    );
    const cause = describeRunnerFailure(new Error(message), githubRead?.tokens() ?? [], true);
    const exact = [...(githubRead?.tokens() ?? []), ...secrets];
    const redacted = redactAgentText(message, exact).trim();
    if (cause === "Error." && ended === undefined && redacted) {
      const nameFromError =
        error instanceof Error
          ? error.name === "Error"
            ? error.constructor.name
            : error.name
          : "";
      const errorClass =
        redactAgentText(redaction.text(nameFromError), exact).replace(/\s+/g, " ").trim() ||
        "Error";
      const detail = `${errorClass}: ${redacted}`;
      writeJournal(`runner failure unclassified ${detail.replace(/\s+/g, " ")}`);
      return `Run failed during ${name}: ${detail}`.slice(
        0,
        RunnerResultSchema.shape.errorMessage.unwrap().maxLength ?? undefined,
      );
    }
    const said = redacted
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, /attribution rejected/.test(message) ? 2000 : 500)
      .replace(/[^.!?]$/, "$&.");
    const kept = said.replace(/[.!?]$/, "") === cause.replace(/[.!?]$/, "") ? "" : said;
    return `Run failed during ${name}: ${[
      ended === undefined && !/attribution rejected/.test(message)
        ? cause
        : cause === "Error."
          ? said
          : `${cause} ${kept}`.trim(),
      ended,
    ]
      .filter(Boolean)
      .join(" ")}`;
  };
  const agentKeys = (keysHome: string, agents = ["claude", "codex", "opencode"]) => {
    try {
      if (!binding) return [];
      return [
        ...(route ? [binding.agent] : agents).flatMap((name) =>
          accountSecretValues(accountAgentEnv(name, keysHome, route)),
        ),
        ...nativeAccountValues(home, binding.agent),
        ...(keysHome === home ? [] : nativeAccountValues(keysHome, binding.agent)),
      ];
    } catch {
      return null;
    }
  };
  let skillsRoot: string | undefined;
  let preview: Promise<LivePreview | null> | undefined;
  const previewStart = new AbortController();
  try {
    enterPhase("checkout");
    if (checks && command.browser) assertIsolatedCheckGuest(ISSUE_VM_MARKER);
    if (checks && command.tool?.stage) {
      if (options.toolTransport?.dedicatedIssueVm) {
        if (!options.toolTransport.dedicatedIssueVm())
          throw new Error("This isolated check requires a dedicated issue VM.");
      } else {
        assertIsolatedCheckGuest(ISSUE_VM_MARKER);
      }
    }
    if (
      issueVm &&
      (issueOpenCode ||
        (process.getuid?.() === options.owners?.agentUid &&
          options.owners?.agentUid !== options.owners?.runnerUid &&
          existsSync(join(options.home, RUNNER_ACCOUNT_HOMES))))
    ) {
      if (issueOpenCode && !job.credentials?.certificate)
        throw new Error("Missing OpenCode sign-in recipient");
      temporary = await prepareOpenCodeExecution(
        options.home,
        options.owners,
        job.executionId,
        issueOpenCode,
      );
      if (temporary) options = { ...options, openCodeExecution: temporary };
    }
    options.signal?.throwIfAborted();
    if (!task) {
      shareRunnerWorkRoot(options.workRoot, options.owners);
      if (!checks && options.owners && process.env.HOME)
        shareAgentConfigFolders(process.env.HOME, options.owners, { report: false });
    }
    const worktree = join(
      options.workRoot,
      command.type === "run" ? command.runId : (talk?.runId ?? job.executionId),
    );
    if (checks || (command.type === "run" && !resumed)) removeLeftoverCheckout(worktree);
    if (!task) checkout = worktree;
    if (task) {
      const directory = openSync(
        worktree,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      try {
        const owners = options.owners ?? {
          runnerUid: process.getuid!(),
          agentGid: process.getgid!(),
        };
        const rule = { owners: [owners.runnerUid], gid: owners.agentGid, mode: 0o770 };
        if (!sharedDirectoryAllowed(fstatSync(directory), rule))
          throw new Error("Unsafe runner task workspace");
      } finally {
        closeSync(directory);
      }
      if (options.repositorySnapshot && !resumed) {
        const repositoryPath = join(worktree, "repository");
        cpSync(options.repositorySnapshot, repositoryPath, {
          recursive: true,
          force: false,
          errorOnExist: true,
        });
        function makeWritable(path: string): void {
          const info = lstatSync(path);
          if (info.isDirectory()) {
            chmodSync(path, 0o700);
            for (const name of readdirSync(path)) makeWritable(join(path, name));
          } else if (info.isFile()) chmodSync(path, 0o600 | (info.mode & 0o111));
          else throw new Error("Invalid runner repository entry");
        }
        makeWritable(repositoryPath);
      }
    }
    const env = {
      PATH: "/usr/bin:/bin",
      HOME: home,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
    };
    const invokeGit = (args: string[]) => git(args, { env, signal: options.signal });
    let restoredCheckpoint = false;
    if (resumed && !checks) {
      if (!lstatSync(worktree).isDirectory()) throw new Error("Runner workspace is missing");
    } else if (repository) {
      for (const path of [options.repositoryBundle!, options.repositoryBlobs]) {
        if (path === undefined) continue;
        const bundle = openSync(
          path,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
        try {
          const info = fstatSync(bundle);
          if (!info.isFile() || info.size === 0 || info.size > 536_870_912)
            throw new Error("Invalid runner repository bundle");
        } finally {
          closeSync(bundle);
        }
      }
      if (options.repositoryBlobs)
        await partialSnapshotClone(
          options.repositoryBundle!,
          options.repositoryBlobs,
          worktree,
          invokeGit,
        );
      else
        await invokeGit([
          "-c",
          "core.hooksPath=/dev/null",
          "clone",
          "--no-checkout",
          "--",
          options.repositoryBundle!,
          worktree,
        ]);
      const base = (
        await invokeGit([
          "-C",
          worktree,
          "rev-parse",
          "--verify",
          `${command.repository.baseSha}^{commit}`,
        ])
      ).trim();
      if (base !== command.repository.baseSha) throw new Error("Runner repository base mismatch");
      await invokeGit(["-C", worktree, "config", "core.hooksPath", "/dev/null"]);
      await invokeGit([
        "-C",
        worktree,
        "symbolic-ref",
        "HEAD",
        `refs/heads/paws/${job.executionId}`,
      ]);
      await invokeGit(["-C", worktree, "update-ref", "HEAD", base]);
      options.signal?.throwIfAborted();
      await checkoutPatterns(
        worktree,
        exclusionPatterns(command.repository.checkoutExclusions ?? []),
        env,
      );
      options.signal?.throwIfAborted();
      if (!options.repositoryBlobs) await invokeGit(["-C", worktree, "remote", "remove", "origin"]);
      const main = command.repository.mainSha ?? base;
      if (
        (await invokeGit(["-C", worktree, "rev-parse", "--verify", `${main}^{commit}`])).trim() !==
        main
      )
        throw new Error("Runner repository main mismatch");
      await invokeGit(["-C", worktree, "update-ref", "refs/remotes/origin/main", main]);
      const restore = command.type === "run" ? command.restoreCheckpoint : undefined;
      if (restore) {
        if (
          (
            await invokeGit(["-C", worktree, "rev-parse", "--verify", `${restore.sha}^{commit}`])
          ).trim() !== restore.sha
        )
          throw new Error("Runner checkpoint is missing");
        const start = await checkpointStart(
          (args) => invokeGit(["-C", worktree, ...args]),
          restore.sha,
          command.repository.mainSha ? [base, command.repository.mainSha] : [base],
        );
        await invokeGit(["-C", worktree, "read-tree", "-u", "--reset", restore.sha]);
        await invokeGit(["-C", worktree, "reset", "-q", start]);
        restoredCheckpoint = true;
      }
      if (options.repositoryBlobs)
        for (const ref of (
          await invokeGit(["-C", worktree, "for-each-ref", "--format=%(refname)", SNAPSHOT_REFS])
        )
          .split("\n")
          .filter(Boolean))
          await invokeGit(["-C", worktree, "update-ref", "-d", ref]);
    } else if (probeWrite) {
      probeMain = await checkoutProbeWorktree(options.repositoryBundle!, worktree, invokeGit);
    } else if (talk) {
      let info;
      try {
        info = lstatSync(worktree);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        throw new Error("The item's checkout is not on this runner", { cause: error });
      }
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Unsafe runner workspace");
    } else if (!task) {
      mkdirSync(worktree, { mode: 0o700 });
    }
    if (repository) await excludeInputs(worktree, INPUT_DIRECTORY);
    const repositories = commandRepositories(
      command,
      emit,
      options.answer,
      options.signal,
      command.type === "run" ? addedRepositoriesRoot(options.workRoot, job.executionId) : worktree,
      options.helperRepositories,
    );
    try {
      repositories.preload();
    } catch (error) {
      journalCaught(error, "runner-worker.preload", null);
    }
    let inputFiles = options.inputs?.inputFiles ?? [];
    if (command.type === "run" || command.type === "review" || command.type === "task") {
      const descriptors = command.inputFiles ?? [];
      const preparedPrompt = options.inputs?.prompt ?? command.prompt;
      const promptBytes = Buffer.from(preparedPrompt);
      if (
        inputFiles.length !== descriptors.length ||
        inputFiles.some(
          (file, index) =>
            file.path !== descriptors[index]!.path ||
            file.mimeType !== descriptors[index]!.mimeType ||
            file.bytes.length !== descriptors[index]!.sizeBytes ||
            createHash("sha256").update(file.bytes).digest("hex") !== descriptors[index]!.sha256,
        ) ||
        (command.promptContext
          ? promptBytes.length !== command.promptContext.sizeBytes ||
            createHash("sha256").update(promptBytes).digest("hex") !==
              command.promptContext.sha256 ||
            promptBytes.toString("utf8") !== preparedPrompt
          : preparedPrompt !== command.prompt)
      )
        throw new Error("Runner input contents are required");
      if (command.type === "run" && command.skillsInputId !== undefined) {
        skillsRoot = materializeImplementationSkills(
          inputFiles[command.skillsInputId]!.bytes,
          options.workRoot,
        );
      }
      if (command.type === "run") inputFiles = checkoutInputs(command, inputFiles);
      await excludeRunnerInputs(
        worktree,
        inputFiles.map((file) => file.path),
      );
      for (const file of resumed ? [] : inputFiles) {
        const parts = file.path.split("/");
        let parent = worktree;
        for (const part of parts.slice(0, -1)) {
          parent = join(parent, part);
          try {
            mkdirSync(parent, { mode: 0o700 });
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
            journalCaught(
              error,
              "runner-worker.executeRunnerCommand.mkdirSync",
              command.itemId,
              "path may already exist",
            );
          }
          const info = lstatSync(parent);
          if (!info.isDirectory() || info.isSymbolicLink())
            throw new Error("Unsafe runner input workspace");
        }
        writeFileSync(join(worktree, file.path), file.bytes, { flag: "wx", mode: 0o600 });
      }
    }
    /* Security: Runtime declarations come from trusted main. Carry its configuration into an
     * older candidate on retry too, but preserve configuration edited by the agent or checkpoint.
     */
    if (
      repository &&
      command.type !== "review" &&
      !(checks && (command.tool || command.browser)) &&
      command.repository.mainSha &&
      (checks || !resumed)
    ) {
      const main = command.repository.mainSha;
      const ancestor = (await invokeGit(["-C", worktree, "merge-base", "HEAD", main])).trim();
      const changed = (
        await invokeGit([
          "-C",
          worktree,
          "diff",
          "--name-only",
          ancestor,
          main,
          "--",
          ...RUNTIME_FILES,
        ])
      )
        .trim()
        .split("\n")
        .filter(Boolean);
      for (const file of changed) {
        const local = await invokeGit([
          "-C",
          worktree,
          "diff",
          "--name-only",
          ancestor,
          "--",
          file,
        ]);
        const dirty = await invokeGit(["-C", worktree, "status", "--porcelain", "--", file]);
        if (local.trim() || dirty.trim()) continue;
        await invokeGit([
          "-C",
          worktree,
          "restore",
          "--source",
          main,
          "--staged",
          "--worktree",
          "--",
          file,
        ]);
      }
    }
    if (checks && command.tool?.stage?.requiresFullHistory) {
      // Security: Hydrate only signed candidate/base history via the already-authorized Git relay.
      // Security: No remote from repository config, credentials or relay address enters the scanner sandbox.
      try {
        const head = command.repository.baseSha;
        const base = command.repository.mainSha ?? head;
        if (
          (await invokeGit(["-C", worktree, "rev-parse", "--is-shallow-repository"])).trim() !==
          "false"
        )
          throw new Error("Shallow history");
        const complete = (commit: string, bases: string[]) =>
          fillMissingObjects({
            worktree,
            head: commit,
            bases,
            remoteUrl: options.codeAddress?.(),
            env,
            verifyComplete: true,
            ...(options.signal ? { signal: options.signal } : {}),
          });
        for (const commit of new Set([base, head])) {
          const tree = (await invokeGit(["-C", worktree, "rev-parse", commit + "^{tree}"])).trim();
          if (!/^[a-f0-9]{40}$/.test(tree)) throw new Error("Tree unavailable");
          await complete(tree, []);
        }
        if (base !== head) await complete(head, [base]);
      } catch {
        throw new Error(
          "The check requires complete candidate history; the Git relay could not supply it.",
        );
      }
    }
    if (checks && command.tool?.stage?.on === "base") {
      const base = command.repository.mainSha ?? command.repository.baseSha;
      await invokeGit(["-C", worktree, "checkout", "--detach", base]);
    }
    phase("checkout");
    enterPhase("mise");
    const installed =
      options.preserveStalled ||
      (checks && (command.tool !== undefined || command.browser !== undefined))
        ? { binPaths: [] }
        : await installCommandRuntimes(command, job.executionId, options, emit);
    phase("mise");
    if (installed.failure !== undefined) throw new RuntimeInstallFailure(installed.failure);
    if (checks && (command.tool || command.browser)) {
      enterPhase("tool");
      runTemp = join(options.workRoot, ".paws", "runs", job.executionId, "tmp");
      mkdirSync(runTemp, { recursive: true, mode: 0o700 });
      const name = command.browser ? "browser" : command.tool!.name;
      const started = Date.now();
      if (command.browser) {
        assertIsolatedCheckGuest(ISSUE_VM_MARKER);
        const expected = command.browser.head;
        if (command.browser.on === "base")
          await invokeGit(["-C", worktree, "checkout", "--detach", expected]);
        if ((await invokeGit(["-C", worktree, "rev-parse", "HEAD"])).trim() !== expected)
          throw new Error("Browser candidate commit mismatch");
      }
      const ran = command.browser
        ? {
            bytes: await runBrowser(command.browser, worktree, options.signal!),
            exitCode: 0,
            durationMs: Date.now() - started,
            stderrTail: "",
          }
        : await runTool({
            tool: command.tool!,
            cwd: worktree,
            store: join(options.home, ".paws-tools"),
            temporary: runTemp,
            signal: options.signal!,
            ...options.toolTransport,
          });
      options.signal!.throwIfAborted();
      if (
        command.browser &&
        ((await invokeGit(["-C", worktree, "rev-parse", "HEAD"])).trim() !== command.browser.head ||
          (
            await invokeGit(["-C", worktree, "status", "--porcelain", "--untracked-files=no"])
          ).trim())
      )
        throw new Error("Browser candidate changed while it was being checked");
      const { bytes, ...report } = ran;
      const output = RunnerArtifactSchema.parse({
        id: randomUUID(),
        path: `${name}.out`,
        displayName: `${name}.out`,
        mimeType: "application/octet-stream",
        sizeBytes: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        attachToIssue: false,
      });
      const file = outputFile(
        options.outputDirectory,
        `artifact-${output.id}.bytes`,
        options.resultsGid,
      );
      try {
        writeFileSync(file, bytes);
        fsyncSync(file);
      } finally {
        closeSync(file);
      }
      emit({ type: "artifact", requestId: output.id, artifact: output });
      const result: RunnerWorkerResult = {
        executionId: job.executionId,
        commandId: command.id,
        run: {
          role: "implementer",
          stopReason: "end_turn",
          cancelled: false,
          timedOut: false,
          authRequired: false,
          agentExited: true,
          toolReport: { name, ...report, output },
        },
      };
      finishResult(JSON.stringify(result));
      return result;
    }
    if (checks) {
      enterPhase("closeout");
      const signal = options.signal!;
      const closeout = createCloseoutSession(worktree, {
        policy: () =>
          checkoutPolicyFiles(worktree, command.repository.mainSha ?? command.repository.baseSha),
        signal,
        checkEnv: envByTarget.checks,
        builtinRulecheck: true,
        testRetries: command.testRetries,
        rulesFirst: command.closeoutRulesFirst,
        fromCi: command.fromCi,
        carried: command.carried,
        focus: command.closeoutFocus,
        ...(command.closeoutRoute
          ? { route: { ...command.closeoutRoute, review: "security" } }
          : {}),
        pullRequest: async () => command.pullRequestDraft,
        basePath: withAgentBin("/usr/local/bin:/usr/bin:/bin"),
        rulecheckFallbackPath: RUNNER_BIN_DIR,
        runtimeBinPaths: installed.binPaths,
        onProgress: recordCloseout,
      });
      const rawReport = await closeout.runRemaining(command.rulecheckMode);
      const closeoutReport = runValues.length
        ? JSON.parse(redactedJson(rawReport, runValues))
        : rawReport;
      signal.throwIfAborted();
      const result: RunnerWorkerResult = {
        executionId: job.executionId,
        commandId: command.id,
        run: {
          role: "implementer",
          stopReason: "end_turn",
          cancelled: false,
          timedOut: false,
          authRequired: false,
          agentExited: true,
          closeoutReport,
        },
      };
      finishResult(JSON.stringify(result));
      return result;
    }
    if (!binding) throw new Error("Runner agent account is missing");
    const homeEnv = accountHomeEnv(
      home,
      runnerAccountCache(options.home, home, issueVm || issueOpenCode, job.executionId),
    );
    let reviewText = "";
    let agentLimits: AgentLimit[] = [];
    let tokens = 0;
    let sessionCost: unknown;
    let eventFailure: Error | undefined;
    let artifactsPublished = 0;
    const remotePolicy =
      command.type === "run" && options.answer
        ? remoteCloseoutPolicy(emit, options.answer, options.signal ?? new AbortController().signal)
        : undefined;
    const mise = runnerMiseDirectories(options.home);
    // Invariant: A package never borrows the runner's own review tool.
    const providerCli =
      options.providerCli ??
      (agentPackage ? undefined : (cli: "claude" | "codex") => providerCliPath(cli));
    /* Security: The runner's own bin folder (its Bun, mise, launchers) never reaches the task.
     * Paws starts those by absolute path; a repo that needs Bun declares it in mise.toml.
     */
    const agentEnv = (route ? routedBaseEnv : minimalAgentEnv)({
      PATH: "/usr/local/bin:/usr/bin:/bin",
      ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}),
      ...options.launch?.env,
      ...homeEnv,
      MISE_DATA_DIR: mise.dataDir,
      MISE_CACHE_DIR: mise.cacheDir,
    });
    agentEnv.PATH = withoutRunnerBin(agentEnv.PATH);
    runTemp = join(task ? worktree : options.workRoot, ".paws", "runs", job.executionId, "tmp");
    mkdirSync(runTemp, { recursive: true, mode: 0o700 });
    Object.assign(agentEnv, { TMPDIR: runTemp, TMP: runTemp, TEMP: runTemp }, temporary?.env);
    if (codexTurn && command.type === "review" && command.reviewCommand)
      Object.assign(
        agentEnv,
        await installCodexRunHome({
          runDirectory: runTemp,
          sourceEnv: agentEnv,
          codexTurnHome: codexTurn.directory,
          openRouterModel: route?.model,
        }),
      );
    if (command.type === "run" && command.githubRead && options.githubRead)
      githubRead = openGitHubReadConfig(
        join(options.workRoot, `.gh-${command.runId}`),
        options.githubRead,
        undefined,
        GITHUB_READ_TOKENS_PER_TURN,
        {
          read: () => options.githubReadFailures?.() ?? [],
          report: (reason) => emit({ type: "github_read_failed", reason }),
        },
      );
    const readDelivered =
      command.type === "run" && command.githubRead && !resumed
        ? ((await githubRead?.delivered(
            options.githubReadConfirmMs ?? GITHUB_READ_CONFIRM_MS,
            options.signal,
          )) ?? false)
        : true;
    /* Invariant: The runner's agent tools (its `gh`) go last, after the runtime bin folders
     * Closeout prepends. The worker may inherit unrelated runtimes; session resumes must use the
     * same explicit base as a fresh agent turn.
     */
    const closeoutBasePath = withAgentBin(agentEnv.PATH);
    agentEnv.PATH = withAgentBin(prependRuntimePath(installed.binPaths, agentEnv.PATH));
    if (installed.binPaths.length) agentEnv.PAWS_RUNTIME_PATH = installed.binPaths.join(":");
    else delete agentEnv.PAWS_RUNTIME_PATH;
    const toolchainQuestion =
      command.type === "run" && !options.preserveStalled
        ? missingToolchainQuestion(worktree, agentEnv.PATH ?? "")
        : undefined;
    const given =
      repository || task || command.type === "helper"
        ? (options.inputs?.prompt ?? command.prompt)
        : "Check agent connection.";
    const prompt = readDelivered ? given : withoutGitHubReadPrompt(given);
    const conversationPrompt = talk ? `${CONVERSATION_PREAMBLE}\n\n${prompt}` : undefined;
    if (resumed && !options.preserveStalled)
      emit({ type: "progress", text: "The agent restarted after a crash." });
    /* Invariant: A moved run unpacks its saved session at the same paths before the agent starts.
     * Paws learns once whether the agent loaded it; otherwise the run starts a new session.
     */
    const restoreRequest =
      command.type === "run" &&
      (!resumed || temporary) &&
      command.profile.agent === command.restoreSession?.agent
        ? command.restoreSession
        : undefined;
    let restored: RestoredAgentSession | undefined;
    let storageExceeded = false;
    let loadConfirmed = false;
    let restoreReported = false;
    const reportRestore = (
      outcome:
        | { restored: true }
        | { restored: false; reason: "download" | "integrity" | "unpack" | "load" },
    ) => {
      if (restoreReported) return;
      restoreReported = true;
      if (!outcome.restored && restored) removeRestoredSession(home, restored);
      emit({ type: "session_restore", ...outcome });
    };
    if (restoreRequest) {
      const support = (options.sessionSupport ?? sessionFor)(restoreRequest.agent);
      if (!support) reportRestore({ restored: false, reason: "unpack" });
      else if (
        support.kind === "commands" &&
        agentPackage &&
        ![agentPackage.version, ...(agentPackage.program.sessionVersions ?? [])].includes(
          restoreRequest.agentVersion,
        )
      )
        reportRestore({ restored: false, reason: "load" });
      else if (!options.sessionBundle) reportRestore({ restored: false, reason: "download" });
      else
        try {
          const source = {
            bundle: options.sessionBundle,
            home,
            sessionId: restoreRequest.sessionId,
            sizeBytes: restoreRequest.sizeBytes,
            sha256: restoreRequest.sha256,
          };
          const target = { ...source, cwd: worktree };
          restored =
            support.kind === "files"
              ? await restoreFileSessionBundle(support, target)
              : await importSession(options, support, target);
        } catch (error) {
          storageExceeded = error instanceof SessionStorageFull;
          console.warn(
            JSON.stringify({
              event: "agent_session_restore_failed",
              executionId: job.executionId,
              message: error instanceof Error ? error.message : String(error),
            }),
          );

          if (storageExceeded)
            emit({
              type: "progress",
              notice: true,
              text: "The saved OpenCode session exceeded the remaining temporary storage on the VM.",
            });
          reportRestore({
            restored: false,
            reason: error instanceof SessionIntegrityError ? "integrity" : "unpack",
          });
        }
      phase("session_restore");
    }
    if (temporary && !temporary.hasRoom()) throw new Error(FULL);
    if (!options.preserveStalled)
      placedOpenCode = await placeOpenCodeCredential(
        home,
        binding.agent,
        () => migrateOpenCodeDatabase(openCodeProgram(), home, agentEnv),
        () => readOpenCodeVersion(openCodeProgram(), temporary ? agentEnv : undefined),
        temporary?.directory,
      );
    if (placedOpenCode !== null || (googlePlan && !options.preserveStalled))
      stopFollowing = followOpenCodeRenewals(home, temporary?.directory ?? home, (error) =>
        journalCaught(error, "runner-worker.followOpenCodeRenewals", null),
      );

    const toolCalls = new Map<string, { askTeam: boolean }>();
    const waits = agentWaitTracker(emit);
    const withTestPermit =
      options.answer && command.type === "run"
        ? remoteTestPermit(emit, options.answer, waits.begin, recordCloseout)
        : undefined;
    let waitingForAnswer = 0;
    const safePoint = () =>
      [...toolCalls.values()].every((call) => call.askTeam && waitingForAnswer > 0);
    const questionEnd = new AbortController();
    let turnFinished = false;
    const endAfterQuestion = async () => {
      const grace = Date.now() + QUESTION_TOOL_GRACE_MS;
      for (;;) {
        const running = [...toolCalls.values()].some((call) => !call.askTeam || Date.now() < grace);
        if (turnFinished || !running) break;
        await delay(50);
      }
      writeJournal(
        `item ${agent.itemId} run ${agent.runId} interrupt source=question_end followUp=none`,
      );
      questionEnd.abort(FOLLOW_UP_INTERRUPTION);
    };
    const fallbackPrompt =
      temporary && restoreRequest && command.type === "run"
        ? `Recovery note for a fresh session: ${storageExceeded ? "the saved session exceeded the remaining temporary storage. " : ""}Continue from the saved commit ${command.restoreCheckpoint?.sha ?? command.repository.baseSha}. Inspect the workspace and verify the previous work before editing.\n\n${prompt}`
        : prompt;
    const earlierSession =
      command.type === "run"
        ? restoreRequest
          ? restored && restoreRequest.sessionId
          : temporary
            ? undefined
            : command.resumeSessionId
        : temporary
          ? undefined
          : talk?.resumeSessionId;
    const agent: RunAgentOptions = {
      ...options.launch,
      route,
      requireProviderSession: !!provider,
      ...(temporary
        ? {
            openCodeHome: temporary.directory,
            onSessionLoaded() {
              loadConfirmed = true;
            },
          }
        : {}),
      hostAccess:
        !provider &&
        !(
          command.type === "helper" &&
          ["repository_summary", "probe_distill", "probe_write", "consult"].includes(
            command.purpose,
          )
        ),
      ...(command.type === "helper" && command.purpose === "probe_distill" ? { sandbox: {} } : {}),
      ...(probeWrite ? { sandbox: { writable: RUNNER_PROBE_DIRECTORY } } : {}),
      skillsRoot,
      ...(options.skills && (repository || task)
        ? {
            agentSkills: {
              claude: options.skills,
              codex: join(options.skills, RUNNER_SKILL_FOLDERS.codex),
            },
          }
        : {}),
      ...(command.type === "run" && command.hooks?.length ? { workspaceHooks: command.hooks } : {}),
      env: agentEnv,
      agentSecretEnv: envByTarget.agent,
      accountRedaction: redaction,
      ...(codexTurn ? { codexTurnHome: codexTurn.directory } : {}),
      ...(command.type === "run" && command.githubRead
        ? { serializeTranscript: (record: unknown) => redactedJson(record, githubRead?.tokens()) }
        : {}),
      ...(githubRead ? { ghConfigDir: githubRead.directory } : {}),
      ...(installed.binPaths.length ? { runtimeBinPaths: installed.binPaths } : {}),
      closeoutBasePath,
      checkpointEnv: env,
      commitPolicy: command.type === "run" ? command.commitPolicy : undefined,
      commitIdentityAtPublish: true,
      ...(command.type === "run" && command.repository.mainSha
        ? { mainSha: command.repository.mainSha }
        : {}),
      ...(remotePolicy ? { closeoutPolicy: remotePolicy } : {}),
      checkpointIdentity: command.type === "run" ? command.checkpointBot : undefined,
      checkpointExcludePaths: inputFiles.map((file) => file.path),
      profile:
        command.type === "login_check"
          ? { agent: requireRunnerAgent(command.agent), model: null }
          : googlePlan
            ? {
                ...command.profile,
                agent: requireRunnerAgent(command.profile.agent),
                model: googleAiPlanModel(command.profile.model),
              }
            : {
                ...command.profile,
                agent: provider ? "codex" : requireRunnerAgent(command.profile.agent),
              },
      role: command.type === "review" ? "reviewer" : "implementer",
      readOnly:
        command.type === "task"
          ? command.purpose !== "artifact"
          : command.type !== "run" && !probeWrite,
      checkpoint: command.type === "run" && command.checkpoint !== false,
      closeoutStopLimits: command.type === "run" ? command.closeoutStopLimits : undefined,
      ...(command.type === "run" && command.closeoutCheckResults
        ? { closeoutCheckResults: command.closeoutCheckResults }
        : {}),
      ...(command.type === "run" && command.closeoutRulesFirst ? { closeoutRulesFirst: true } : {}),
      ...(command.type === "run" ? { fromCi: command.fromCi, carried: command.carried } : {}),
      ...(command.type === "run" && command.closeoutFocus
        ? { closeoutFocus: command.closeoutFocus }
        : {}),
      ...(command.type === "run" && command.closeoutRoute
        ? { closeoutRoute: command.closeoutRoute }
        : {}),
      ...(command.type === "run" && command.pullRequestDraft
        ? { pullRequestDraft: command.pullRequestDraft }
        : {}),
      ...(command.type === "run" && command.suggestedFindings?.length
        ? { suggestedFindings: command.suggestedFindings }
        : {}),
      ...(command.type === "run" && command.reviewFindings?.length
        ? { reviewFindings: command.reviewFindings }
        : {}),
      ...(command.type === "run" && command.ciRerun && options.answer
        ? {
            ciRerun: remoteCiRerun(
              emit,
              options.answer,
              options.signal ?? new AbortController().signal,
            ),
          }
        : {}),
      ...(command.type === "run" && command.remember && options.answer
        ? {
            remember: remoteRemember(
              emit,
              options.answer,
              options.signal ?? new AbortController().signal,
            ),
          }
        : {}),
      ...(command.type === "run" && command.recall && options.answer
        ? {
            recall: remoteRecall(
              emit,
              options.answer,
              options.signal ?? new AbortController().signal,
            ),
          }
        : {}),
      ...commandTools(command, emit, options.answer, options.signal),
      ...(repositories.addRepository ? { addRepository: repositories.addRepository } : {}),
      captureReply: command.type === "review" || command.type === "helper",
      prepareOnly: !repository && command.type !== "helper" && !task,
      itemId: repository || task ? command.itemId : (talk?.itemId ?? job.executionId),
      runId: job.executionId,
      prompt:
        resumed && !temporary
          ? RESUME_PROMPT
          : (conversationPrompt ??
            (earlierSession
              ? `This continues your earlier session in a fresh checkout at ${worktree}, which holds the latest commit.\n\n${currentRequest(prompt)}`
              : fallbackPrompt)),
      ...(earlierSession && (!resumed || temporary)
        ? {
            resume: {
              sessionId: earlierSession,
              replayPrompt: conversationPrompt ?? fallbackPrompt,
            },
          }
        : {}),
      ...(resumed && !temporary
        ? {
            resume: {
              sessionId: resumedId ?? "",
              replayPrompt: reconstructAcpPrompt(RESUME_PROMPT, [
                { kind: "request", body: prompt },
                ...(await recoverAcpConversation(join(options.outputDirectory, "events.jsonl"))),
              ]),
            },
          }
        : {}),
      inputFiles: inputFiles.map((file) => ({ ...file, path: join(worktree, file.path) })),
      worktreePath: worktree,
      pawsRoot: join(task ? worktree : options.workRoot, ".paws"),
      home,
      signal: options.signal,
      onEvent(event) {
        if (event.type === "session_started") phase("agent_session");
        if (event.type === "session_update" && event.update.sessionUpdate === "tool_call")
          phase("first_tool_call");
        try {
          if (
            event.type === "session_update" &&
            (event.update.sessionUpdate === "tool_call" ||
              event.update.sessionUpdate === "tool_call_update")
          ) {
            const { status, toolCallId } = event.update;
            if (status === "completed" || status === "failed") toolCalls.delete(toolCallId);
            else if (event.update.sessionUpdate === "tool_call" || status) {
              const named = `${event.update.title ?? ""} ${JSON.stringify(event.update["_meta"] ?? {})}`;
              toolCalls.set(toolCallId, {
                askTeam: toolCalls.get(toolCallId)?.askTeam || named.includes("ask_team"),
              });
            }
          }
          if (restored && restoreRequest && event.type === "session_started")
            reportRestore(
              (!temporary || loadConfirmed) && event.sessionId === restoreRequest.sessionId
                ? { restored: true }
                : { restored: false, reason: "load" },
            );
          if (talk && event.type === "session_update" && event.update.sessionUpdate === "tool_call")
            reviewText = "";
          if (
            (command.type === "review" || command.type === "helper") &&
            event.type === "session_update" &&
            event.update.sessionUpdate === "agent_message_chunk" &&
            event.update.content.type === "text"
          ) {
            reviewText += event.update.content.text;
            if (command.type === "helper") RunnerHelperResultSchema.shape.text.parse(reviewText);
            else if (Buffer.byteLength(reviewText) > 524_288)
              throw new Error("Runner response exceeds size limit");
          }
          if (event.type === "session_update" && event.update.sessionUpdate === "usage_update") {
            const limits = claudeLimits(event.update["_meta"]?.["_claude/rateLimit"]);
            if (limits.length) agentLimits = limits;
            tokens = Math.max(tokens, event.update.used ?? 0);
            const cost = event.update.cost;
            if (cost != null)
              sessionCost = route?.agent === "claude" && cost.amount > 0 ? undefined : cost;
          }
          emit({ type: "acp", event: compactAcpEvent(event) });
          waits.observe(event);
          if (event.type === "hook_failed") {
            const parsed = RunnerEventSchema.safeParse(event);
            if (parsed.success && parsed.data.type === "hook_failed") emit(parsed.data);
          }
          if (event.type === "progress" && !event.messageChunk) {
            const parsed = RunnerEventSchema.safeParse({ type: "progress", text: event.text });
            if (
              parsed.success &&
              parsed.data.type === "progress" &&
              updates.take(job.executionId).posted
            )
              emit(parsed.data);
          }
        } catch (error) {
          eventFailure = error instanceof Error ? error : new Error(String(error));
          throw error;
        }
      },
      publishArtifact: (
        task ? command.purpose === "artifact" || command.publishArtifacts === true : repository
      )
        ? {
            async publish(snapshot, context) {
              if (!options.answer) throw new Error("Runner artifact publication is unavailable");
              if (artifactsPublished >= RUNNER_ARTIFACT_COUNT_LIMIT)
                throw new ArtifactRejectedError(
                  `publish_artifact allows ${RUNNER_ARTIFACT_COUNT_LIMIT} artifacts per run and this run has used all ${RUNNER_ARTIFACT_COUNT_LIMIT}; 0 slots are left. ${snapshot.path} was not published. Link the artifacts you already published instead.`,
                );
              const bytes = Buffer.from(await snapshot.bytes.arrayBuffer());
              context.signal.throwIfAborted();
              const artifact = RunnerArtifactSchema.parse({
                id: randomUUID(),
                path: snapshot.path,
                displayName: snapshot.displayName,
                mimeType: snapshot.mimeType,
                sizeBytes: snapshot.sizeBytes,
                sha256: snapshot.sha256,
                attachToIssue: context.request?.attachToIssue ?? false,
                ...(context.evidence ? { evidence: context.evidence } : {}),
              });
              if (
                runValues.some((value) => Buffer.from(bytes).includes(value)) ||
                bytes.length !== artifact.sizeBytes ||
                createHash("sha256").update(bytes).digest("hex") !== artifact.sha256
              )
                throw new Error("Runner artifact snapshot changed");
              const file = outputFile(
                options.outputDirectory,
                `artifact-${artifact.id}.bytes`,
                options.resultsGid,
              );
              try {
                writeFileSync(file, bytes);
                fsyncSync(file);
              } finally {
                closeSync(file);
              }
              emit({ type: "artifact", requestId: artifact.id, artifact });
              artifactsPublished++;
              const reply = await options.answer(artifact.id, context.signal);
              context.signal.throwIfAborted();
              const publication = JSON.parse(reply.answer) as {
                url?: unknown;
                error?: unknown;
                note?: unknown;
              };
              if (typeof publication.error === "string")
                throw new ArtifactRejectedError(publication.error);
              if (typeof publication.url !== "string")
                throw new Error("Runner artifact publication response is invalid");
              remotePolicy?.invalidate();
              const slots = `${RUNNER_ARTIFACT_COUNT_LIMIT - artifactsPublished} of ${RUNNER_ARTIFACT_COUNT_LIMIT} artifact slots are left in this run.`;
              return {
                url: publication.url,
                note: typeof publication.note === "string" ? `${publication.note} ${slots}` : slots,
              };
            },
          }
        : undefined,
      updatePlan:
        command.type === "run" || command.type === "task"
          ? {
              async update(steps) {
                const parsed = RunnerEventSchema.safeParse({ type: "plan", steps });
                if (!parsed.success || parsed.data.type !== "plan")
                  throw new Error("update_plan requires 1 to 16 steps with content and status");
                emit(parsed.data);
              },
            }
          : undefined,
      ...(withTestPermit ? { withTestPermit } : {}),
      closeoutProgress: command.type === "run" ? { record: recordCloseout } : undefined,
      pullRequest:
        command.type === "run"
          ? {
              async update(description) {
                const parsed = RunnerEventSchema.safeParse({
                  type: "pull_request",
                  ...description,
                });
                if (!parsed.success || parsed.data.type !== "pull_request")
                  throw new Error("open_pull_request requires a title and a body");
                emit(parsed.data);
              },
            }
          : undefined,
      postUpdate:
        command.type === "run" || command.type === "task"
          ? {
              async post(text) {
                const parsed = RunnerEventSchema.safeParse({ type: "progress", text });
                if (!parsed.success || parsed.data.type !== "progress")
                  throw new Error("post_update needs text of 1 to 500 characters");
                const allowed = updates.take(job.executionId);
                if (allowed.posted) emit(parsed.data);
                return allowed;
              },
            }
          : undefined,
      reply:
        command.type === "run" || talk
          ? {
              async post(text) {
                const parsed = RunnerEventSchema.safeParse({ type: "reply", text });
                if (!parsed.success || parsed.data.type !== "reply")
                  throw new Error(`reply needs text of 1 to ${REPLY_MAX_LENGTH} characters`);
                const sent = replies.get(job.executionId) ?? 0;
                if (sent >= REPLIES_PER_TURN)
                  return {
                    posted: false as const,
                    reason: `at most ${REPLIES_PER_TURN} replies per turn`,
                  };
                replies.set(job.executionId, sent + 1);
                if (talk) sentReplies.push(parsed.data.text);
                emit(parsed.data);
                return { posted: true as const };
              },
            }
          : undefined,
      startWork: talk
        ? {
            async start(plan) {
              startWorkPlan ??= plan;
              void delay(START_WORK_GRACE_MS).then(() => {
                writeJournal(
                  `item ${agent.itemId} run ${agent.runId} interrupt source=start_work followUp=none`,
                );
                workStart.abort(FOLLOW_UP_INTERRUPTION);
              });
            },
          }
        : undefined,
      askTeam:
        command.type === "helper"
          ? undefined
          : {
              async ask(request, context) {
                if (!options.answer) throw new Error("Runner question channel is unavailable");
                if (request.context && request.context.length > 16_384)
                  throw new Error(
                    "ask_team context must be at most 16384 characters. Shorten it and ask again.",
                  );
                const requestId = randomUUID();
                emit({
                  type: "question",
                  requestId,
                  question: request.question,
                  ...(request.context ? { context: request.context } : {}),
                  options: request.options ?? [],
                });
                waitingForAnswer++;
                try {
                  const answer = await options.answer(requestId, context.signal);
                  if (command.type === "run" && command.questionEndsTurn) void endAfterQuestion();
                  return answer;
                } finally {
                  waitingForAnswer--;
                }
              },
            },
    };
    const launch = options.runAgent ?? runAgent;
    const checkedLaunch = async (input: RunAgentOptions) => {
      if (!codexTurn) return launch(input);
      if (route) checkRoutedWorkspace(route.agent, input.worktreePath);
      exitPending = true;
      const result = await launch(input);
      if (!result.agentExited) throw codexFailure;
      exitPending = false;
      return result;
    };
    const runner =
      command.type === "run"
        ? (input: RunAgentOptions) =>
            runWithShellRecovery(
              input,
              {
                notice: (text) => emit({ type: "progress", text, notice: true }),
                log: (detection) =>
                  console.warn(
                    JSON.stringify({
                      event: "agent_shell_broken",
                      executionId: job.executionId,
                      ...detection,
                    }),
                  ),
              },
              checkedLaunch,
            )
        : command.type === "review" && command.reviewCommand
          ? async (input: RunAgentOptions): Promise<RunAgentResult> => {
              const { base, brief, earlier } = command.reviewCommand!;
              const known = await invokeGit([
                "-C",
                worktree,
                "cat-file",
                "-e",
                `${base}^{commit}`,
              ]).then(
                () => true,
                (caughtError) => {
                  journalCaught(caughtError, "runner-worker.reviewCommand.base", command.itemId);
                  return false;
                },
              );
              if (!known)
                return {
                  role: "reviewer",
                  stopReason: "error",
                  errorMessage: `The review base ${base} is not in the run's checkout`,
                  timedOut: false,
                  cancelled: false,
                  authRequired: false,
                  agentExited: true,
                };
              const agentName = command.profile.agent === "codex" ? "codex" : "claude";
              if (!providerCli)
                return {
                  role: "reviewer",
                  stopReason: "error",
                  errorMessage: `The installed ${agentName} package has no review tool for this machine`,
                  timedOut: false,
                  cancelled: false,
                  authRequired: false,
                  agentExited: true,
                };
              emit({
                type: "progress",
                text:
                  agentName === "codex"
                    ? `Running codex exec review of ${base.slice(0, 7)}..${command.repository.baseSha.slice(0, 7)}.`
                    : `Running Claude /code-review ${base.slice(0, 7)}..${command.repository.baseSha.slice(0, 7)}.`,
              });
              return reviewCommandTurn({
                route,
                redaction,
                agent: agentName,
                model: command.profile.model!,
                ...(command.profile.effort !== undefined ? { effort: command.profile.effort } : {}),
                base,
                head: command.repository.baseSha,
                ...(brief ? { brief } : {}),
                ...(earlier ? { earlier } : {}),
                worktree,
                executable: providerCli(agentName),
                env: input.env ?? agentEnv,
                timeoutMs: input.signal
                  ? 2_147_483_647
                  : Math.max(1, command.expiresAt - Date.now()),
                ...(input.signal ? { signal: input.signal } : {}),
                onText: (text) => {
                  reviewText = text;
                },
                onCost: (cost) => {
                  sessionCost = cost;
                },
              });
            }
          : checkedLaunch;
    const runCommand = command.type === "run" ? command : undefined;
    const stepTimeout = options.handoverStepTimeoutMs ?? HANDOVER_STEP_TIMEOUT_MS;
    const bounded = async <T>(step: string, work: (signal: AbortSignal) => Promise<T>) => {
      const timeout = AbortSignal.timeout(stepTimeout);
      const signal = AbortSignal.any([timeout, ...(options.signal ? [options.signal] : [])]);
      return await Promise.race([
        work(signal),
        new Promise<never>((_, reject) =>
          signal.addEventListener(
            "abort",
            () => reject(new Error(`The handover ${step} took longer than ${stepTimeout} ms`)),
            { once: true },
          ),
        ),
      ]);
    };
    const watchHandover = (interrupt: AbortController, watch: AbortSignal) =>
      (async (): Promise<boolean> => {
        for (let sequence = 1; ; sequence++) {
          const { deadline } = await options.handover!(sequence, watch);
          while (!safePoint() && Date.now() < deadline)
            await delay(50, undefined, { signal: watch });
          if (safePoint() && Date.now() < deadline) {
            writeJournal(
              `item ${runCommand!.itemId} run ${runCommand!.runId} interrupt source=handover`,
            );
            interrupt.abort(FOLLOW_UP_INTERRUPTION);
            return true;
          }
          console.warn(
            JSON.stringify({ event: "handover_timed_out", executionId: job.executionId }),
          );
          emit({ type: "handover", handedOver: false, reason: "timeout" });
        }
      })().catch((error: unknown) => {
        if (!watch.aborted)
          journalCaught(error, "runner-worker.executeRunnerCommand.handover", runCommand!.itemId);
        return false;
      });
    const prepareHandover = async (turn: RunAgentResult): Promise<RunnerHandoverFailure | null> => {
      try {
        await bounded("commit", (signal) =>
          commitCheckpoint(
            worktree,
            runCommand!.commitPolicy
              ? commitPolicyMessage(HANDOVER_COMMIT_MESSAGE, runCommand!.commitPolicy)
              : HANDOVER_COMMIT_MESSAGE,
            signal,
            undefined,
            env,
            inputFiles.map((file) => file.path),
            runCommand!.commitPolicy?.bot ?? runCommand!.checkpointBot,
          ),
        );
      } catch (error) {
        journalCaught(
          error,
          "runner-worker.executeRunnerCommand.handoverCommit",
          runCommand!.itemId,
        );
        return "commit";
      }
      if (!options.preserveStalled)
        for (const name of [SESSION_METADATA_FILE, SESSION_BUNDLE_FILE])
          rmSync(join(options.outputDirectory, name), { force: true });
      const sessionAgent = runCommand!.profile.agent;
      try {
        if (!turn.sessionId) throw new Error("The agent reported no session to save");
        const sessionId = turn.sessionId;
        redaction.refresh?.();
        await bounded("snapshot", async (signal) =>
          snapshotAgentSession(
            { ...options, home, signal },
            job.executionId,
            sessionAgent,
            {
              sessionId,
              workspacePath: worktree,
              commitSha: (await invokeGit(["-C", worktree, "rev-parse", "HEAD"])).trim(),
              turn: runCommand!.generation,
            },
            emit,
            sessionRedactor(),
          ),
        );
        if (!existsSync(join(options.outputDirectory, SESSION_METADATA_FILE)))
          throw new Error("The agent session snapshot was not written");
        return null;
      } catch (error) {
        journalCaught(
          error,
          "runner-worker.executeRunnerCommand.handoverSnapshot",
          runCommand!.itemId,
        );
        if (!options.preserveStalled)
          for (const name of [SESSION_METADATA_FILE, SESSION_BUNDLE_FILE])
            rmSync(join(options.outputDirectory, name), { force: true });
        return "snapshot";
      }
    };
    let checkpointed: string | undefined = restoredCheckpoint ? "restored" : undefined;
    let checkpointedSha: string | undefined;
    const published = new Set<string>();
    let acknowledged = 0;
    const wasPublished = (sha: string | undefined) => {
      if (!options.checkpointPublished) return true;
      for (let pushed = options.checkpointPublished(acknowledged + 1); pushed;) {
        published.add(pushed);
        acknowledged++;
        pushed = options.checkpointPublished(acknowledged + 1);
      }
      return sha !== undefined && published.has(sha);
    };
    let checkpointing: Promise<boolean> = Promise.resolve(true);
    const checkpointWorktree = async (reason: "stop" | "interval") => {
      const run = runCommand!;
      try {
        const snapshot = (always: boolean) =>
          snapshotWorktree(
            worktree,
            run.commitPolicy
              ? commitPolicyMessage(CHECKPOINT_COMMIT_MESSAGE, run.commitPolicy)
              : CHECKPOINT_COMMIT_MESSAGE,
            env,
            inputFiles.map((file) => file.path),
            run.commitPolicy?.bot ?? run.checkpointBot,
            always,
          );
        let saved = await snapshot(false);
        const key = `${saved.head}:${saved.tree}`;
        /* Why: Only an interval skips what this turn already emitted: its push may have failed,
         * so a stop always publishes the worktree as it is.
         */
        if (reason === "interval" && key === checkpointed && wasPublished(checkpointedSha))
          return true;
        if (saved.sha === run.repository.baseSha) {
          if (checkpointed === undefined) {
            if (reason === "stop") {
              const tracked = await invokeGit(["-C", worktree, "ls-files", "-v", "-z"]);
              const hidden = tracked
                .split("\0")
                .some(
                  (entry) =>
                    /^[a-z] /.test(entry) ||
                    (entry.startsWith("S ") && existsSync(join(worktree, entry.slice(2)))),
                );
              if (hidden) throw new Error("The index hides files that may hold unsaved work");
              emit({ type: "checkpoint", reason });
            }
            return true;
          }
          /* Why: A worktree back at the base replaces the earlier checkpoint with a WIP commit of
           * it, so a restart does not bring back what the agent discarded.
           */
          saved = await snapshot(true);
        }
        const name = `checkpoint-${saved.sha}.bundle` as const;
        const path = join(options.outputDirectory, name);
        const ref = `refs/paws/checkpoint-${randomUUID()}`;
        if (!existsSync(path)) {
          await invokeGit(["-C", worktree, "update-ref", ref, saved.sha]);
          try {
            closeSync(outputFile(options.outputDirectory, name, options.resultsGid));
            const bases = [
              run.repository.baseSha,
              ...(run.repository.mainSha ? [run.repository.mainSha] : []),
            ];
            await fillMissingObjects({
              worktree,
              head: saved.sha,
              bases,
              remoteUrl: options.codeAddress?.(),
              env,
              signal: options.signal,
            });
            await invokeGit([
              "-C",
              worktree,
              "bundle",
              "create",
              path,
              ref,
              ...bases.map((base) => `^${base}`),
            ]);
            const bundle = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
            try {
              const info = fstatSync(bundle);
              if (!info.isFile() || info.size > 536_870_912)
                throw new Error("Runner checkpoint exceeds size limit");
              fchownSync(bundle, process.getuid!(), options.resultsGid);
              fchmodSync(bundle, 0o640);
              fsyncSync(bundle);
            } finally {
              closeSync(bundle);
            }
          } catch (error) {
            rmSync(path, { force: true });
            throw error;
          } finally {
            await invokeGit(["-C", worktree, "update-ref", "-d", ref]);
          }
        }
        checkpointed = key;
        checkpointedSha = saved.sha;
        emit({ type: "checkpoint", reason, sha: saved.sha });
        return true;
      } catch (error) {
        journalCaught(error, "runner-worker.executeRunnerCommand.checkpoint", run.itemId);
        if (reason === "stop")
          emit({ type: "checkpoint", reason, dropped: "The runner could not save the worktree." });
        return false;
      }
    };
    const checkpoint = (reason: "stop" | "interval") =>
      (checkpointing = checkpointing.then(() => checkpointWorktree(reason)));
    const watchCheckpoints = (watch: AbortSignal, halt: AbortController, turnDone: Promise<void>) =>
      Promise.allSettled([
        (async () => {
          for (;;) {
            await delay(options.checkpointIntervalMs ?? CHECKPOINT_INTERVAL_MS, undefined, {
              signal: watch,
            });
            await checkpoint("interval");
          }
        })(),
        (async () => {
          if (!options.checkpoint) return;
          await options.checkpoint(1, watch);
          writeJournal(
            `item ${runCommand!.itemId} run ${runCommand!.runId} interrupt source=stop_checkpoint`,
          );
          halt.abort(FOLLOW_UP_INTERRUPTION);
          await turnDone;
          await checkpoint("stop");
        })(),
      ]);
    const interrupt = new AbortController();
    const watch = new AbortController();
    const handover =
      runCommand && options.handover && toolchainQuestion === undefined && !options.preserveStalled
        ? watchHandover(interrupt, watch.signal)
        : undefined;
    const halt = new AbortController();
    let endTurn!: () => void;
    const turnDone = new Promise<void>((resolve) => (endTurn = resolve));
    const checkpoints =
      runCommand &&
      runCommand.checkpoint !== false &&
      toolchainQuestion === undefined &&
      !options.preserveStalled
        ? watchCheckpoints(watch.signal, halt, turnDone)
        : undefined;
    const questionEndsTurn = runCommand?.questionEndsTurn === true;
    const lifetime = new AbortController();
    const lifetimeTimer =
      talk && !options.signal
        ? setTimeout(
            () => lifetime.abort(),
            Math.max(0, command.expiresAt - Date.now() - CONVERSATION_RESULT_MARGIN_MS),
          )
        : undefined;
    let agentProcess = 0;
    agent.onAgentProcessState = (state) => {
      if (state === "running") agentProcess++;
      try {
        replaceOutputFile(options, "agent-state.txt", `${state}:${agentProcess}`);
      } catch (error) {
        journalCaught(error, "runner-worker.agentProcessState", runCommand?.itemId ?? null);
      }
    };
    const current: RunAgentOptions =
      handover || checkpoints || questionEndsTurn || talk
        ? {
            ...agent,
            signal: AbortSignal.any([
              ...(talk ? [lifetime.signal, workStart.signal] : []),
              ...(handover ? [interrupt.signal] : []),
              ...(checkpoints ? [halt.signal] : []),
              ...(questionEndsTurn ? [questionEnd.signal] : []),
              ...(options.signal ? [options.signal] : []),
            ]),
          }
        : agent;
    if (runCommand?.livePreview && toolchainQuestion === undefined && !options.preserveStalled)
      preview = startLivePreview({
        preview: runCommand.livePreview,
        loadNetwork: options.loadNetwork,
        secretEnv: envByTarget.preview,
        runner: runCommand.runnerId,
        worktree,
        signal: previewStart.signal,
        path: agentEnv.PATH ?? "/usr/local/bin:/usr/bin:/bin",
        system:
          options.livePreviewSystem ??
          createLivePreviewSystem({ lockDirectory: join(options.workRoot, ".paws-preview") }),
        emit(event) {
          try {
            emit(event);
          } catch (error) {
            journalCaught(error, "runner-worker.livePreview.emit", runCommand.itemId);
          }
        },
      }).catch((error: unknown) => {
        journalCaught(error, "runner-worker.livePreview.start", runCommand.itemId);
        return null;
      });
    if (toolchainQuestion) {
      if (!options.answer) throw new Error("Runner question channel is unavailable");
      /* Invariant: Restoring a checkpoint leaves its edits dirty over HEAD. Save them before the
       * question can end this turn; a commit failure must not publish the older HEAD.
       */
      await bounded("commit", (signal) =>
        commitCheckpoint(
          worktree,
          runCommand!.commitPolicy
            ? commitPolicyMessage(QUESTION_COMMIT_MESSAGE, runCommand!.commitPolicy)
            : QUESTION_COMMIT_MESSAGE,
          signal,
          undefined,
          env,
          inputFiles.map((file) => file.path),
          runCommand!.commitPolicy?.bot ?? runCommand!.checkpointBot,
        ),
      );
      const requestId = randomUUID();
      emit({ type: "question", requestId, question: toolchainQuestion, options: [] });
      await options.answer(requestId, options.signal ?? new AbortController().signal);
    }
    enterPhase("agent");
    const rememberAccount = () => {
      codexTurn?.remember((folder) => redaction.remember(nativeAccountValues(folder, "codex")));
      const keysHome = agentEnv.HOME ?? home;
      const values = agentKeys(keysHome, [binding.agent]);
      if (values) redaction.remember(values);
      else {
        // Security: Preserve the fixed launcher's own validation error but never ignore an unreadable native store.
        redaction.remember(nativeAccountValues(home, binding.agent));
        if (keysHome !== home) redaction.remember(nativeAccountValues(keysHome, binding.agent));
      }
    };
    redaction.refresh = rememberAccount;
    rememberAccount();
    const turn: RunAgentResult = options.preserveStalled
      ? {
          role: "implementer",
          stopReason: "error",
          failureReason: "worker_stalled",
          sessionId: resumedId,
          cancelled: false,
          timedOut: false,
          authRequired: false,
          agentExited: true,
        }
      : toolchainQuestion !== undefined
        ? {
            role: agent.role,
            stopReason: "end_turn",
            cancelled: false,
            timedOut: false,
            authRequired: false,
            agentExited: false,
          }
        : (runCommand || task) && (options.followUp || runCommand?.closeoutCheckResults)
          ? await runWithFollowUps(current, options.followUp ?? noFollowUp, runner).finally(endTurn)
          : await runner(current).finally(endTurn);
    rememberAccount();
    if (!(command.type === "review" && command.reviewCommand))
      reviewText = redaction.text(reviewText);
    const { usage: promptUsage, ...initialRun } = redaction.turn(turn);
    let run = initialRun;
    if (
      temporary &&
      (storageFull(new Error(run.errorMessage)) ||
        (run.stopReason === "error" && !temporary.hasRoom()))
    )
      run.errorMessage = FULL;
    endTurn();
    turnFinished = true;
    waits.stop();
    /* Invariant: A turn halted for a stop leaves its work in the stop checkpoint, never in a
     * candidate.
     */
    if (halt.signal.aborted) run = { ...run, cancelled: true, interrupted: false };
    clearTimeout(lifetimeTimer);
    if (lifetime.signal.aborted && !options.signal?.aborted)
      run = { ...run, stopReason: "timeout", timedOut: true, cancelled: false, interrupted: false };
    else if (workStart.signal.aborted && !options.signal?.aborted)
      run = { ...run, stopReason: "end_turn", cancelled: false, interrupted: false };
    watch.abort();
    const interrupted = (await handover) === true;
    // Invariant: A checkpoint in progress finishes before the turn's own commit and result.
    await checkpoints;
    await checkpointing;
    if (
      questionEnd.signal.aborted &&
      !interrupted &&
      !halt.signal.aborted &&
      !options.signal?.aborted &&
      run.interrupted &&
      run.agentExited
    ) {
      await bounded("commit", (signal) =>
        commitCheckpoint(
          worktree,
          runCommand!.commitPolicy
            ? commitPolicyMessage(QUESTION_COMMIT_MESSAGE, runCommand!.commitPolicy)
            : QUESTION_COMMIT_MESSAGE,
          signal,
          undefined,
          env,
          inputFiles.map((file) => file.path),
          runCommand!.commitPolicy?.bot ?? runCommand!.checkpointBot,
        ),
      ).catch((error: unknown) =>
        journalCaught(
          error,
          "runner-worker.executeRunnerCommand.questionCommit",
          runCommand!.itemId,
        ),
      );
      run = { ...run, stopReason: "end_turn", cancelled: false, interrupted: false };
    }
    if (
      runCommand &&
      runCommand.checkpoint !== false &&
      run.agentExited &&
      !options.signal?.aborted &&
      !halt.signal.aborted &&
      !interrupted &&
      !questionEnd.signal.aborted &&
      !run.timedOut &&
      (run.stopReason === "cancelled" ||
        run.interrupted ||
        (run.stopReason === "error" && /^Error\.?$/.test(run.errorMessage ?? "")))
    ) {
      writeJournal(
        `item ${runCommand.itemId} run ${runCommand!.runId} interrupt source=unsolicited_agent`,
      );
      const saved = await checkpoint("stop");
      run = saved
        ? { ...run, stopReason: "cancelled", cancelled: true, interrupted: true }
        : {
            ...run,
            stopReason: "error",
            cancelled: false,
            interrupted: false,
            errorMessage:
              "The interrupted turn could not save its stop checkpoint; automatic restart is unsafe.",
          };
    }
    let handoverReady = false;
    let handoverFailure: RunnerHandoverFailure | null = null;
    if (interrupted && (!run.agentExited || options.signal?.aborted))
      console.warn(JSON.stringify({ event: "handover_skipped", executionId: job.executionId }));
    else if (interrupted || options.preserveStalled) {
      emit({ type: "handover_interrupted" });
      handoverFailure = await prepareHandover(run);
      handoverReady = handoverFailure === null;
    }
    const failHandover = (failure: RunnerHandoverFailure) => {
      handoverFailure = failure;
      run = { ...run, cancelled: false, interrupted: true, handoverFailure: failure };
    };
    if (handoverFailure) failHandover(handoverFailure);
    if (restored) reportRestore({ restored: false, reason: "load" });
    if (eventFailure) throw eventFailure;
    if (command.type === "review" && Buffer.byteLength(reviewText) > 524_288)
      throw new Error("Runner response exceeds size limit");
    if (
      ((run.stopReason === "error" && run.errorMessage) || run.timedOut) &&
      !(command.type === "review" && command.reviewCommand)
    ) {
      run.errorMessage = workerFailure(
        "agent",
        new Error(
          pluginStopMessage(
            run.errorMessage ?? "",
            command.type === "run" ? command.provider?.program?.program.limitPhrases : undefined,
          ),
        ),
        turnEnded(run, lifetime.signal.aborted && !options.signal?.aborted),
        agentKeys(agentEnv.HOME ?? home),
      );
      writeJournal(
        `execution ${job.executionId} agent turn failed: ${run.errorMessage.replace(/\s+/g, " ")}`,
      );
    }
    enterPhase("verify");
    const usage =
      command.type === "probe" || command.type === "login_check"
        ? undefined
        : reportedUsage(promptUsage, sessionCost, run.sessionId);
    const reportedRun = usage ? { ...run, usage } : run;
    const result: RunnerWorkerResult = {
      executionId: job.executionId,
      commandId: command.id,
      run: reportedRun,
    };
    if (command.type === "helper") result.text = reviewText;
    if (probeWrite && !run.errorMessage)
      try {
        probeMain ??= (
          await invokeGit(["-C", worktree, "rev-parse", "--verify", "refs/remotes/origin/main"])
        ).trim();
        result.probe = await probeOutcome({
          worktree,
          fetched: probeMain,
          path: probeWrite.path,
          text: reviewText,
          git: invokeGit,
        });
      } catch (error) {
        run.errorMessage = workerFailure(
          "verify",
          error,
          undefined,
          agentKeys(agentEnv.HOME ?? home),
        );
      }
    if (sentReplies.length) result.replies = sentReplies.map((text) => redaction.text(text));
    if (startWorkPlan) result.startWork = redaction.text(startWorkPlan);
    if (command.type === "login_check") {
      const loginEnv = {
        ...agentEnv,
        ...(codexTurn
          ? { ...accountAgentEnv("codex", home), CODEX_HOME: codexTurn.directory }
          : {}),
        ...(command.agent === "claude" ? accountAgentEnv("claude", home) : {}),
      };
      const checked =
        providerCli && (command.agent === "claude" || command.agent === "codex")
          ? await checkDeveloperLogin({
              cli: command.agent,
              executable: providerCli(command.agent),
              env: loginEnv,
              run: options.loginCommand,
            })
          : null;
      if (codexTurn) rememberAccount();
      const authenticated =
        run.stopReason === "end_turn" &&
        !run.authRequired &&
        !run.errorMessage &&
        (checked?.loggedIn ?? Boolean(run.identity));
      if (authenticated && providerCli && command.agent === "codex")
        agentLimits = codexLimits(
          await (options.codexRateLimits ?? readCodexRateLimits)(
            loginEnv,
            providerCli("codex"),
          ).catch((caughtError2) => {
            if (caughtError2 instanceof AgentExitUnconfirmed) throw caughtError2;
            journalCaught(caughtError2, "runner-worker.executeRunnerCommand.providerCli", null);
            return null;
          }),
        );
      if (authenticated && providerCli && command.agent === "claude")
        agentLimits = claudeUsageLimits(
          await (options.claudeRateLimits ?? readClaudeRateLimits)(
            loginEnv,
            providerCli("claude"),
          ).catch((caughtError2) => {
            if (caughtError2 instanceof AgentExitUnconfirmed) throw caughtError2;
            journalCaught(caughtError2, "runner-worker.executeRunnerCommand.claudeUsage", null);
            return null;
          }),
        );
      result.login = {
        agent: command.agent,
        authenticated,
        method: !authenticated
          ? "none"
          : checked?.authMethod === "api_key" || checked?.authMethod === "api_key_helper"
            ? "api_key"
            : checked?.authMethod === "claude.ai" || checked?.authMethod === "oauth_token"
              ? "subscription"
              : "other",
      };
    }
    const allowance = googlePlan ? googleAiPlanAllowance(run.errorMessage, Date.now()) : null;
    if (allowance) agentLimits = [allowance];
    if (agentLimits.length) result.run = { ...result.run, agentLimits };
    if (tokens > 0) result.run = { ...result.run, tokens };
    const clean = run.stopReason === "end_turn" && !run.errorMessage;
    const wip = !clean && command.type === "run" && !run.cancelled;
    const recordCandidate = async () => {
      if (command.type !== "run" && command.type !== "review") return;
      const sha = (await invokeGit(["-C", worktree, "rev-parse", "HEAD"])).trim();
      if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error("Invalid runner candidate commit");
      const bases = await candidateBases(
        (args) => invokeGit(["-C", worktree, ...args]),
        command.repository.baseSha,
      );
      if (command.repository.mainSha) bases.push(command.repository.mainSha);
      await assertDescendsFromAny((args) => invokeGit(["-C", worktree, ...args]), bases, sha);
      if (command.type === "run") {
        if (command.commitPolicy)
          await validateCandidateAttribution(
            worktree,
            bases,
            sha,
            command.commitPolicy,
            env,
            options.signal,
            [],
            true,
          );
        result.candidateSha = sha;
        if (sha !== command.repository.baseSha) {
          const candidatePath = join(options.outputDirectory, "candidate.bundle");
          if (options.preserveStalled) rmSync(candidatePath, { force: true });
          const fd = outputFile(options.outputDirectory, "candidate.bundle", options.resultsGid);
          closeSync(fd);
          const excluded = bases.filter((base) => base !== sha);
          await fillMissingObjects({
            worktree,
            head: sha,
            bases: excluded,
            remoteUrl: options.codeAddress?.(),
            env,
            signal: options.signal,
          });
          await invokeGit([
            "-C",
            worktree,
            "bundle",
            "create",
            candidatePath,
            "HEAD",
            ...excluded.map((base) => `^${base}`),
          ]);
          const candidate = openSync(candidatePath, constants.O_RDONLY | constants.O_NOFOLLOW);
          try {
            const info = fstatSync(candidate);
            if (!info.isFile() || info.size > 536_870_912)
              throw new Error("Runner candidate exceeds size limit");
            fchownSync(candidate, process.getuid!(), options.resultsGid);
            fchmodSync(candidate, 0o640);
            fsyncSync(candidate);
          } finally {
            closeSync(candidate);
          }
        }
      } else result.reviewText = reviewText;
    };
    enterPhase("push");
    if (
      !handoverReady &&
      repository &&
      (run.agentExited || toolchainQuestion !== undefined) &&
      clean
    )
      await recordCandidate();
    else if (repository && run.agentExited && wip && !handoverReady) {
      await (
        options.preserveStalled ? bounded("publication", recordCandidate) : recordCandidate()
      ).catch((caughtError3) => {
        journalCaught(
          caughtError3,
          "runner-worker.executeRunnerCommand.recordCandidate",
          command.itemId,
        );
        delete result.candidateSha;
      });
      if (command.type === "run" && result.candidateSha === command.repository.baseSha)
        delete result.candidateSha;
    } else if (command.type === "run" && handoverReady) {
      try {
        await bounded("publication", () => recordCandidate());
        if (result.candidateSha === command.repository.baseSha) delete result.candidateSha;
        result.run = { ...result.run, cancelled: false, interrupted: false, handedOver: true };
        emit({ type: "handover", handedOver: true });
      } catch (error) {
        journalCaught(
          error,
          "runner-worker.executeRunnerCommand.handoverPublication",
          command.itemId,
        );
        delete result.candidateSha;
        failHandover("publication");
        result.run = { ...result.run, ...run };
      }
    }
    if (
      command.type === "run" &&
      command.livePreview?.checks?.length &&
      result.candidateSha &&
      preview &&
      options.answer &&
      !options.signal?.aborted
    ) {
      const live = await preview;
      const head = result.candidateSha;
      const changed = (
        await invokeGit([
          "-C",
          worktree,
          "diff",
          "--name-only",
          "-z",
          command.repository.mainSha ?? command.repository.baseSha,
          head,
        ])
      )
        .split("\0")
        .filter(Boolean);
      const ids = command.livePreview.checks
        .filter((c) => !c.paths?.length || anyPathMatches(c.paths, changed, c.except))
        .map((c) => c.id);
      if (live && ids.length) {
        const requestId = randomUUID();
        emit({
          type: "question",
          question: "Approve the live preview for commit " + head + " in Paws.",
          options: [],
          previewReview: { checks: ids, head },
          requestId,
        });
        const cancel = new AbortController();
        const signal = AbortSignal.any([
          cancel.signal,
          ...(options.signal ? [options.signal] : []),
        ]);
        try {
          await Promise.race([live.stopped, options.answer(requestId, signal)]);
        } finally {
          cancel.abort();
        }
      }
    }
    if (command.type === "run" && handoverFailure) {
      console.warn(
        JSON.stringify({
          event: "handover_failed",
          executionId: job.executionId,
          reason: handoverFailure,
        }),
      );
      emit({ type: "handover", handedOver: false, reason: handoverFailure });
    }
    const handedOver = result.run.handedOver === true;
    if (command.type === "run" && !handedOver && !options.preserveStalled)
      for (const name of [SESSION_METADATA_FILE, SESSION_BUNDLE_FILE])
        rmSync(join(options.outputDirectory, name), { force: true });
    if (
      command.type === "run" &&
      !handedOver &&
      run.agentExited &&
      !run.cancelled &&
      run.stopReason !== "cancelled" &&
      run.stopReason !== "error" &&
      run.sessionId &&
      !options.signal?.aborted
    )
      await snapshotAgentSession(
        { ...options, home },
        job.executionId,
        command.profile.agent,
        {
          sessionId: run.sessionId,
          workspacePath: worktree,
          commitSha: result.candidateSha ?? command.repository.baseSha,
          turn: command.generation,
        },
        emit,
        sessionRedactor(),
      );
    const serialized = JSON.stringify(
      command.type === "helper"
        ? {
            ...result,
            run: RunnerHelperResultSchema.omit({
              executionId: true,
              commandId: true,
              text: true,
              replies: true,
              startWork: true,
              probe: true,
            })
              .strip()
              .parse(reportedRun),
          }
        : result,
    );
    const redacted =
      command.type === "run" && command.githubRead
        ? redactGitHubTokens(serialized, githubRead?.tokens())
        : serialized;
    if (Buffer.byteLength(redacted) > 1_048_576)
      throw new Error("Runner result exceeds size limit");
    returnCredentials();
    finishResult(redacted);
    return result;
  } catch (error) {
    if (error instanceof AgentExitUnconfirmed) {
      exitPending = true;
      throw error;
    }
    if (exitPending || error === codexFailure) throw codexFailure;
    if (error === handoffFailure) throw handoffFailure;
    const full =
      issueOpenCode &&
      (storageFull(error) ||
        (error instanceof Error && error.message === FULL) ||
        temporary?.hasRoom() === false);
    const installFailure = error instanceof RuntimeInstallFailure;
    if (
      !checks &&
      !full &&
      !installFailure &&
      ((!repository && !task) || failurePhase === "checkout" || failurePhase === "mise")
    )
      throw error;
    const result: RunnerWorkerResult = {
      executionId: job.executionId,
      commandId: command.id,
      run: {
        role: command.type === "review" ? "reviewer" : "implementer",
        stopReason: "error",
        errorMessage: full
          ? FULL
          : installFailure
            ? error.message
            : workerFailure(failurePhase, error, undefined, checks ? [] : agentKeys(home)),
        ...(error instanceof MissingObjectsError
          ? { missingObjects: { commit: error.commit, objects: error.objects.slice(0, 100) } }
          : {}),
        cancelled: false,
        timedOut: false,
        authRequired: false,
        agentExited: true,
      },
    };
    returnCredentials();
    finishResult(JSON.stringify(result));
    return result;
  } finally {
    returnCredentials();
    githubRead?.close();
    previewStart.abort();
    await (await preview)?.stop("run_ended");
    if (skillsRoot) rmSync(skillsRoot, { recursive: true, force: true });
    if (runTemp) rmSync(runTemp, { recursive: true, force: true });
    if (command.type === "run")
      try {
        removeLeftoverCheckout(
          join(addedRepositoriesRoot(options.workRoot, job.executionId), "repositories"),
        );
      } catch (error) {
        journalCaught(error, "runner-worker.removeAddedRepositories", command.itemId);
      }
    if (options.owners && process.getuid?.() !== options.owners.runnerUid) {
      if (checkout) openRunnerCheckoutToGroup(checkout);
      openRunnerRunStatesToGroup(options.workRoot);
    }
    closeSync(eventJournal);
  }
}

class RuntimeInstallFailure extends Error {}

async function installCommandRuntimes(
  command: RunnerJob["command"],
  executionId: string,
  options: RunnerWorkerOptions,
  emit: (event: RunnerWorkerEvent) => void,
): Promise<{ failure?: string; binPaths: string[] }> {
  const runtimes =
    command.type === "run" ||
    command.type === "review" ||
    command.type === "task" ||
    command.type === "checks"
      ? (command.runtimes ?? [])
      : [];
  if (!runtimes.length) return { binPaths: [] };
  const result = await installRuntimes({
    runtimes,
    home: options.home,
    ...(options.mise?.path ? { mise: options.mise.path } : {}),
    ...(options.mise?.timeoutMs !== undefined ? { timeoutMs: options.mise.timeoutMs } : {}),
    signal: options.signal,
    notice: (text) => emit({ type: "progress", text, notice: true }),
  });
  const labels = runtimes.map((runtime) => `${runtime.tool}@${runtime.version}`);
  console.warn(
    JSON.stringify({
      event: "runtime_install",
      executionId,
      runtimes: labels,
      durationMs: result.durationMs,
      ok: result.ok,
      ...(result.ok
        ? {}
        : {
            runtime: `${result.runtime.tool}@${result.runtime.version}`,
            stage: result.stage,
            message: result.message,
          }),
    }),
  );
  // Why: Installs run in order and stop at the first failure, so the ones before it are installed.
  const report: RunnerInstalledRuntime[] = result.ok
    ? runtimes.map((runtime) => ({ ...runtime, status: "installed" }))
    : [
        ...runtimes
          .slice(
            0,
            Math.max(
              0,
              runtimes.findIndex(
                (runtime) =>
                  runtime.tool === result.runtime.tool &&
                  runtime.version === result.runtime.version,
              ),
            ),
          )
          .map((runtime) => ({ ...runtime, status: "installed" as const })),
        { ...result.runtime, status: "failed", error: result.message.slice(0, 500) },
      ];
  try {
    replaceOutputFile(options, "runtimes.json", JSON.stringify(report));
  } catch (error) {
    journalCaught(
      error,
      "runner-worker.installCommandRuntimes.replaceOutputFile",
      "itemId" in command ? command.itemId : null,
    );
  }
  if (!result.ok) return { failure: result.message.slice(0, 500), binPaths: [] };
  // Why: Paws names the runtimes in its start line, so a successful install posts nothing more.
  return { binPaths: result.binPaths };
}

export function pluginStopMessage(message: string, phrases: readonly string[] = []) {
  const lower = message.toLowerCase();
  return phrases.some((phrase) => lower.includes(phrase.toLowerCase()))
    ? "usage limit reached. " + message
    : message;
}

function installedProgram(
  program: RunnerPluginAgentTarget | undefined,
  host: { base: string; status: string } | undefined,
) {
  if (!program || !agentProgramReady(program, host)) return;
  // Security: A package for a built-in agent starts with that agent's fixed arguments only.
  const access = agentAccessProfile(program.agent);
  if (access && !Bun.deepEquals([...access.args], program.program.args)) return;
  const base = host?.base ?? RUNNER_AGENTS_BASE;
  const review = join(base, "plugin-review-bin", program.agent);
  return {
    command: join(base, "plugin-bin", program.agent),
    args: program.program.args,
    auth: undefined,
    ...(program.review && existsSync(review) ? { review } : {}),
  };
}

export async function runRunnerWorker(options: {
  loadNetwork?: NetworkLoader;
  pluginInstallation?: { base: string; status: string };
  // Security: Only the local installation can supply the executable and its sign-in mode.
  providerIntegration?: {
    provider: ProviderCapability;
    auth: "access-only" | "api-key";
    command: string;
    args: string[];
  };
  executionId: string;
  spool: RunnerSpool;
  results: RunnerResults;
  workRoot: string;
  home: string;
  signal?: AbortSignal;
  resume?: boolean;
  skills?: string;
}): Promise<RunnerWorkerResult> {
  if (process.getuid?.() === 0 || process.getuid?.() !== options.results.agentUid)
    throw new Error("Runner worker identity is invalid");
  const spool = options.spool;
  const owners = {
    runnerUid: spool.runnerUid,
    agentGid: spool.agentGid,
    agentUid: options.results.agentUid,
  };
  const job = readRunnerJob(spool, options.executionId);
  const outputDirectory = createRunnerResultDirectory(options.results, options.executionId);
  const binding = executionAccount(job.command);
  const provider = externalProvider(job.command);
  const packaged =
    commandAgentPackage(job.command) ??
    (provider?.runnerIntegrationId === "plugin" ? provider.program : undefined);
  const program = packaged && installedProgram(packaged, options.pluginInstallation);
  const plugin = provider?.runnerIntegrationId === "plugin";
  const installed = plugin || !provider ? program : options.providerIntegration;
  const missingSignIn = `No sign-in for ${binding?.agent} account ${binding?.account.accountId}: sign in under Settings › Agent accounts in Paws`;
  // Why: An update can replace the program between placing a turn and starting it. That is no missing sign-in, so Paws starts the turn again.
  const programMissing = (packaged || plugin) && !program;
  let signInError: string | undefined;
  if (programMissing)
    signInError = `The installed ${packaged?.agent ?? provider?.providerId} program is not ready, or asks for more than Paws allows.`;
  else if (provider) {
    const { program: _program, settingsSnapshotId: _settings, ...identity } = provider;
    const held = plugin ? identity : options.providerIntegration?.provider;
    if (
      !installed ||
      !held ||
      !sameProvider(provider, held) ||
      !isAbsolute(installed.command) ||
      job.credentials
    )
      signInError = "This runner cannot receive sign-in credentials for plugin agents yet.";
    else if (
      !binding ||
      !(installed.auth ? [installed.auth] : (["api-key", "access-only"] as const)).some((auth) =>
        providerSignInReady(options.home, binding.account, owners, {
          provider: held,
          auth,
          publicFields: {},
        }),
      )
    )
      signInError = "Plugin agent sign-in unavailable. Sign in again.";
  } else if (binding && !job.credentials) {
    signInError = missingSignIn;
  }
  if (signInError && job.command.type !== "checks")
    return refuseSignIn(
      { outputDirectory, resultsGid: options.results.resultsGid, resume: options.resume },
      job.executionId,
      job.command,
      signInError,
      !programMissing,
    );
  return executeRunnerCommand({
    job,
    loadNetwork: options.loadNetwork,
    ...(installed ? { launch: { command: installed.command, args: installed.args } } : {}),
    ...(packaged && program && "review" in program && program.review
      ? { providerCli: () => program.review! }
      : {}),
    inputs: readRunnerJobInputs(spool, options.executionId),
    ...(job.command.type === "run" || job.command.type === "review" || job.command.type === "checks"
      ? {
          repositoryBundle: runnerRepositoryBundlePath(spool, options.executionId),
          repositoryBlobs: runnerRepositoryBlobsPath(spool, options.executionId),
          ...(job.command.type !== "checks"
            ? { sessionBundle: runnerSessionBundlePath(spool, options.executionId) }
            : {}),
          ...(job.command.type === "run" && job.command.addRepositories
            ? { helperRepositories: () => runnerHelperRepositories(spool, options.executionId) }
            : {}),
        }
      : job.command.type === "task" && job.command.repository
        ? { repositorySnapshot: runnerTaskRepositoryPath(spool, options.executionId) }
        : job.command.type === "helper" && job.command.repositories
          ? { helperRepositories: () => runnerHelperRepositories(spool, options.executionId) }
          : job.command.type === "helper" && job.command.purpose === "probe_write"
            ? { repositoryBundle: runnerRepositoryBundlePath(spool, options.executionId) }
            : {}),
    outputDirectory,
    workRoot: job.command.type === "task" ? "/var/lib/paws-agent-tasks" : options.workRoot,
    home: options.home,
    resultsGid: options.results.resultsGid,
    owners,
    signal: options.signal,
    resume: options.resume,
    preserveStalled:
      options.resume &&
      job.command.type === "run" &&
      readRunnerAnswer(spool, options.executionId, RUNNER_PRESERVE_STALLED_ID)?.answer === "yes",
    ...(options.skills ? { skills: options.skills } : {}),
    async answer(requestId, signal) {
      while (true) {
        signal.throwIfAborted();
        const answer = readRunnerAnswer(spool, options.executionId, requestId);
        if (answer) return { answer: answer.answer };
        await delay(250, undefined, { signal });
      }
    },
    ...(job.command.type === "run"
      ? {
          async handover(sequence: number, signal: AbortSignal) {
            const requestId = runnerHandoverRequestId(sequence);
            for (;;) {
              const request = readRunnerAnswer(spool, options.executionId, requestId);
              if (request) return { deadline: Number(request.answer) };
              await delay(250, undefined, { signal });
            }
          },
          codeAddress: () =>
            readRunnerAnswer(spool, options.executionId, RUNNER_CODE_ADDRESS_ID)?.answer,
          githubRead(sequence: number) {
            const published = readRunnerAnswer(
              spool,
              options.executionId,
              runnerGitHubReadId(sequence),
              { logMissing: false },
            );
            if (!published) return null;
            const value = JSON.parse(published.answer) as { token?: unknown; expiresAt?: unknown };
            if (!isRunnerToken(value.token)) throw new Error("Runner GitHub read token is invalid");
            return { token: value.token, expiresAt: Number(value.expiresAt) };
          },
          githubReadFailures() {
            return GITHUB_READ_FAILURES.filter((_, index) =>
              readRunnerAnswer(spool, options.executionId, runnerGitHubReadFailedId(index + 1)),
            );
          },
          checkpointPublished(sequence: number) {
            return (
              readRunnerAnswer(spool, options.executionId, runnerCheckpointPublishedId(sequence))
                ?.answer ?? null
            );
          },
          async checkpoint(sequence: number, signal: AbortSignal) {
            const requestId = runnerCheckpointRequestId(sequence);
            while (!readRunnerAnswer(spool, options.executionId, requestId))
              await delay(250, undefined, { signal });
          },
        }
      : {}),
    async followUp(sequence, signal) {
      while (true) {
        signal.throwIfAborted();
        const message = readRunnerAnswer(
          spool,
          options.executionId,
          runnerFollowUpRequestId(sequence),
        );
        if (message) return message.answer;
        await delay(250, undefined, { signal });
      }
    },
  });
}
