import { childArgs } from "../assets";
import { journal, journalCaught } from "../journal";
import { parseRemainingSubIssues, type RemainingPart } from "../core";
import { createServer, type Server, type Socket } from "node:net";
import { chmod, mkdir, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServerStdio } from "@agentclientprotocol/sdk";
import type { AgentRole } from "./adapters";
import type {
  AcpEventOrigin,
  HostToolResult,
  HostTools,
  ReviewFindingGroup,
  RunAgentOptions,
  SuggestedFindingLine,
} from "./types";
import {
  artifactMimeType,
  ArtifactRejectedError,
  DEFAULT_MAX_ARTIFACT_BYTES,
  evidenceByteLimit,
  snapshotArtifactFile,
  type ArtifactEvidence,
  type ArtifactLimits,
  type PublishArtifactHook,
  type PublishArtifactRequest,
} from "./artifacts";
export {
  decodePolicyFiles,
  encodePolicyFiles,
  encodePolicyChunk,
  decodePolicyChunk,
} from "../closeout-spec";
export type { PolicyFilesLoad } from "../closeout-spec";
import {
  createCloseoutSession,
  workspacePolicyFiles,
  type CloseoutFocus,
  type CloseoutRoute,
  type CloseoutSession,
  type CloseoutSessionEvent,
  type PolicyFilesLoad,
  type PullRequestDraft,
} from "../closeout-spec";
import {
  CLOSEOUT_FINISH_ALLOW,
  DEFAULT_CLOSEOUT_UNAVAILABLE,
  DEFAULT_STOP_HOOK_REFUSALS,
  CLOSEOUT_FINISH_UNAVAILABLE,
  CLOSEOUT_UNAVAILABLE_MESSAGE,
  closeoutFinishLine,
} from "./closeout-hook";
import { git } from "./git";
import { decidePermission, type GuardContext } from "./permissions";

export type AskTeamOption = string | { label?: string; value: string };

export type PlanStepStatus = "pending" | "inProgress" | "completed" | "canceled";

export interface PlanStep {
  content: string;
  status: PlanStepStatus;
}

export interface UpdatePlanHook {
  update(steps: readonly PlanStep[]): Promise<void>;
}

const OPEN_PULL_REQUEST_FIRST = JSON.stringify({
  decision: "block",
  reason:
    "Cannot finish yet. Commit your work, then call open_pull_request with a title and a description. If this task needs no code change, say why and finish.",
});

export interface PullRequestDescription {
  title: string;
  body: string;
  remaining?: readonly RemainingPart[];
  labels?: readonly string[];
}

export interface PullRequestHook {
  update(description: PullRequestDescription): Promise<void>;
}

export interface CloseoutProgressHook {
  record(event: CloseoutSessionEvent): void | Promise<void>;
}

export const REPLY_MAX_LENGTH = 4000;
export const REPLIES_PER_TURN = 5;

type ReplyResult = { posted: true } | { posted: false; reason: string };

export interface ReplyHook {
  post(text: string, origin?: AcpEventOrigin): Promise<ReplyResult>;
}

export const START_WORK_PLAN_MAX_LENGTH = 4000;

/** Ends a conversation turn and queues the item for a work turn on the same session. */
export interface StartWorkHook {
  start(plan: string): Promise<void>;
}
export const POST_UPDATE_INTERVAL_MS = 60_000;

export type PostUpdateResult = { posted: true } | { posted: false; waitSeconds: number };

export interface PostUpdateHook {
  /**
   * Posts the text as a Linear thought, or reports how long until the next update is allowed.
   * An update read from a runner event carries its origin, so a replay posts nothing new.
   */
  post(text: string, origin?: AcpEventOrigin, visible?: boolean): Promise<PostUpdateResult>;
}

/** At most one update per key per interval. */
export function createUpdateLimiter(
  now: () => number = Date.now,
  intervalMs: number = POST_UPDATE_INTERVAL_MS,
): { take(key: string): PostUpdateResult } {
  const last = new Map<string, number>();
  return {
    take(key) {
      const at = now();
      const previous = last.get(key);
      if (previous !== undefined && at - previous < intervalMs)
        return { posted: false, waitSeconds: Math.ceil((previous + intervalMs - at) / 1000) };
      last.set(key, at);
      return { posted: true };
    },
  };
}

/** Question the agent sends. QM-07 turns this into a Linear elicitation. */
export interface AskTeamRequest {
  question: string;
  options?: readonly AskTeamOption[];
  context?: string;
  /**
   * Set by Paws, not the agent: the run's candidate push to `branch` was rejected. `conflicts`
   * names the files where rebasing the candidate onto the moved branch conflicted.
   */
  pushRejected?: { branch: string; conflicts?: readonly string[] };
}

export interface AskTeamResponse {
  answer: string;
}

export interface AskTeamContext {
  itemId: string;
  runId: string;
  role: AgentRole;
  signal: AbortSignal;
}

/**
 * Injected by the host. QM-05 only defines the hook and exposes it to the agent
 * as an MCP tool. The Linear park/resume implementation belongs to QM-07.
 */
export interface AskTeamHook {
  ask(request: AskTeamRequest, context: AskTeamContext): Promise<AskTeamResponse>;
}

export interface AskTeamBridge {
  mcpServer: McpServerStdio;
  finish(): Promise<string>;
  closeoutReport(): Promise<string | undefined>;
  /**
   * In notify mode, the next prompt: results of checks the turn started that the agent has not
   * seen, then the turn-end report. Undefined when there is nothing to send.
   */
  checkResults(report: string | undefined): string | undefined;
  close(): Promise<void>;
}

/**
 * The MCP server runs on the same Bun as Paws. The agent starts it in the task worktree, so Bun
 * must not read that directory's `.env` or `bunfig.toml`.
 */
export function askTeamMcpEntry(): { command: string; args: string[] } {
  return {
    command: process.execPath,
    args: childArgs("ask-team-mcp", fileURLToPath(new URL("./ask-team-mcp.ts", import.meta.url))),
  };
}

/**
 * Local socket the MCP stdio process calls back into.
 * The run timeout is paused around `hook.ask` so a human answer is not cut off.
 */
type BridgeFinish = {
  pullRequestOpened: boolean;
  nudged: boolean;
  draft?: PullRequestDraft;
  unavailable?: { head: string; count: number };
  refusals?: number;
  refusedPending?: string;
};

/**
 * Carries one Closeout session and its stop-hook state from a turn to the prompt that delivers
 * its check results, so results, failed attempts and refusals are not reset between them.
 */
export type CloseoutCarry = {
  session?: CloseoutSession;
  abort?: AbortController;
  finish?: BridgeFinish;
};

type RunningCheck = { status: "running"; check: string; started_at: string };

type CheckState = {
  running: Map<string, RunningCheck>;
  /** Results of checks started in notify mode, in finishing order, not yet sent to the agent. */
  finished: string[];
  /** Notify-mode checks whose result is not in `finished` yet. */
  pending: Set<Promise<unknown>>;
};

export const CHECK_STARTED_NOTIFY = (id: string) =>
  `Started ${id}. Paws will send you the result when it finishes; don't poll. If you have nothing else to do, end your turn.`;

interface HostToolBridgeOptions {
  socketPath: string;
  hook?: AskTeamHook;
  updatePlan?: UpdatePlanHook;
  pullRequest?: PullRequestHook;
  postUpdate?: PostUpdateHook;
  reply?: ReplyHook;
  startWork?: StartWorkHook;
  publishArtifact?: PublishArtifactHook;
  closeoutProgress?: CloseoutProgressHook;
  withTestPermit?: RunAgentOptions["withTestPermit"];
  artifactLimits?: ArtifactLimits;
  context: { itemId: string; runId: string; role: AgentRole; worktreePath?: string };
  closeout?: CloseoutSession;
  closeoutPolicy?: () => Promise<PolicyFilesLoad>;
  ciRerun?: (reason: string) => Promise<string>;
  remember?: (operations: unknown) => Promise<string>;
  recall?: (request: unknown) => Promise<string>;
  hostTools?: HostTools;
  addRepository?: (repository: unknown) => Promise<HostToolResult>;
  /** Installed runtimes' bin dirs, put in front of `PATH` for Closeout checks. */
  runtimeBinPaths?: readonly string[];
  /** `PATH` for Closeout checks before the runtime bin dirs. Defaults to this process's `PATH`. */
  closeoutBasePath?: string;
  /** Tool wait only; execution keeps the check timeout. */
  closeoutWaitMs?: number;
  commandGuard?: GuardContext;
  allowCloseoutRun?: boolean;
  closeoutStopLimits?: RunAgentOptions["closeoutStopLimits"];
  closeoutCheckResults?: RunAgentOptions["closeoutCheckResults"];
  closeoutCarry?: CloseoutCarry;
  closeoutRulesFirst?: boolean;
  fromCi?: readonly string[];
  carried?: readonly string[];
  closeoutFocus?: CloseoutFocus;
  closeoutRoute?: Omit<CloseoutRoute, "review">;
  pullRequestDraft?: PullRequestDraft;
  suggestedFindings?: readonly SuggestedFindingLine[];
  reviewFindings?: readonly ReviewFindingGroup[];
  signal: AbortSignal;
  closeoutSignal?: AbortSignal;
  onAsk?: (question: string) => void | Promise<void>;
  onAnswer?: (question: string, answer: string) => void | Promise<void>;
  onHookStart?: () => void;
  onHookEnd?: () => void;
}

function withSuggested(
  report: string,
  suggested: readonly SuggestedFindingLine[] | undefined,
): string {
  if (!suggested?.length) return report;
  let parsed: unknown;
  try {
    parsed = JSON.parse(report);
  } catch (error) {
    journalCaught(error, "ask-team.withSuggested.parse", null);
    return report;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return report;
  return JSON.stringify({
    ...parsed,
    suggested: suggested.map((finding) => ({
      id: finding.id,
      severity: finding.severity,
      location: finding.location,
      explanation: finding.explanation,
      review: finding.reviewId,
    })),
    suggested_note:
      "Suggested findings did not block and are not checks. Decide on each one in your final message's Finding decisions section.",
  });
}

function withReviewFindings(
  report: string,
  groups: readonly ReviewFindingGroup[] | undefined,
): string {
  if (!groups?.length) return report;
  let parsed: unknown;
  try {
    parsed = JSON.parse(report);
  } catch (error) {
    journalCaught(error, "ask-team.withReviewFindings.parse", null);
    return report;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return report;
  const { required } = parsed as { required?: unknown };
  if (!Array.isArray(required)) return report;
  return JSON.stringify({
    ...parsed,
    required: required.map((entry: unknown) => {
      if (typeof entry !== "object" || entry === null) return entry;
      const { id, kind } = entry as { id?: unknown; kind?: unknown };
      const group = kind === "review" ? groups.find((found) => found.reviewId === id) : undefined;
      return group ? { ...entry, findings: group.lines } : entry;
    }),
  });
}

export async function startAskTeamBridge(options: HostToolBridgeOptions): Promise<AskTeamBridge> {
  options.signal.throwIfAborted();
  await mkdir(dirname(options.socketPath), { recursive: true, mode: 0o700 });
  await unlink(options.socketPath).catch((caughtError1) => {
    journalCaught(
      caughtError1,
      "ask-team.startAskTeamBridge.unlink",
      null,
      "optional file may be absent",
    );
    return undefined;
  });
  const lifetime = new AbortController();
  const carry = options.closeoutCarry;
  // A carried session lives on only while no turn that used it was stopped.
  const reused = carry?.session && carry.abort && !carry.abort.signal.aborted ? carry : undefined;
  const finish: BridgeFinish = reused?.finish ?? {
    pullRequestOpened: false,
    nudged: false,
    ...(options.pullRequestDraft ? { draft: options.pullRequestDraft } : {}),
  };
  const sockets = new Set<Socket>();
  const onAbort = () => {
    lifetime.abort();
    for (const socket of sockets) socket.destroy();
  };
  options.signal.addEventListener("abort", onAbort, { once: true });
  if (options.signal.aborted) onAbort();
  const entry = askTeamMcpEntry();
  const worktreePath = options.context.worktreePath;
  const allowCloseoutRun = options.allowCloseoutRun !== false;
  const closeoutSignal = options.closeoutSignal ?? options.signal;
  const sessionAbort = carry ? (reused?.abort ?? new AbortController()) : undefined;
  if (sessionAbort) {
    const stop = () => sessionAbort.abort();
    if (closeoutSignal.aborted) stop();
    else closeoutSignal.addEventListener("abort", stop, { once: true });
  }
  const closeout = reused
    ? reused.session
    : worktreePath
      ? createCloseoutSession(worktreePath, {
          withTestPermit: options.withTestPermit,
          policy: options.closeoutPolicy ?? (async () => workspacePolicyFiles(worktreePath)),
          signal: sessionAbort?.signal ?? closeoutSignal,
          probeChecks: allowCloseoutRun && options.closeoutPolicy !== undefined,
          ...(options.runtimeBinPaths?.length ? { runtimeBinPaths: options.runtimeBinPaths } : {}),
          ...(options.closeoutBasePath !== undefined ? { basePath: options.closeoutBasePath } : {}),
          ...(options.closeoutRulesFirst ? { rulesFirst: true } : {}),
          fromCi: options.fromCi,
          carried: options.carried,
          ...(options.closeoutFocus ? { focus: options.closeoutFocus } : {}),
          ...(options.closeoutRoute
            ? { route: { ...options.closeoutRoute, review: "security" } }
            : {}),
          pullRequest: async () => finish.draft,
          allowCommand(argv) {
            authorizeCloseout(argv, worktreePath, options.commandGuard);
          },
          ...(options.closeoutProgress
            ? { onProgress: progressListener(options.closeoutProgress) }
            : {}),
        })
      : undefined;
  if (carry && !reused) {
    if (closeout) carry.session = closeout;
    else delete carry.session;
    carry.abort = sessionAbort;
    carry.finish = finish;
  }
  const runningChecks = new Map<string, RunningCheck>();
  const checks: CheckState = { running: runningChecks, finished: [], pending: new Set() };
  const bridge = { ...options, runningChecks, checks, ...(closeout ? { closeout } : {}) };
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    void handleConnection(socket, { ...bridge, signal: lifetime.signal }, finish);
  });
  try {
    await listen(server, options.socketPath);
    await chmod(options.socketPath, 0o600);
    lifetime.signal.throwIfAborted();
  } catch (error) {
    options.signal.removeEventListener("abort", onAbort);
    onAbort();
    server.close();
    await unlink(options.socketPath).catch((caughtError2) => {
      journalCaught(
        caughtError2,
        "ask-team.startAskTeamBridge.unlink",
        null,
        "optional file may be absent",
      );
      return undefined;
    });
    throw error;
  }

  return {
    mcpServer: {
      name: "paws",
      command: entry.command,
      args: entry.args,
      env: [
        { name: "PAWS_ASK_TEAM_SOCKET", value: options.socketPath },
        ...(options.closeoutCheckResults === "notify"
          ? [{ name: "PAWS_CLOSEOUT_CHECK_RESULTS", value: "notify" }]
          : []),
        {
          name: "PAWS_HOST_TOOLS",
          value: [
            options.hook ? "ask_team" : "",
            options.updatePlan ? "update_plan" : "",
            options.publishArtifact ? "publish_artifact" : "",
            options.pullRequest ? "open_pull_request" : "",
            options.postUpdate ? "post_update" : "",
            options.reply ? "reply" : "",
            options.startWork ? "start_work" : "",
            closeout ? "list_checks" : "",
            closeout && allowCloseoutRun ? "run_check" : "",
            options.ciRerun ? "rerun_ci" : "",
            options.remember ? "remember" : "",
            options.recall ? "recall" : "",
            options.addRepository ? "add_repository" : "",
            ...(options.hostTools?.definitions.map((tool) => tool.name) ?? []),
          ]
            .filter(Boolean)
            .join(","),
        },
        ...(options.hostTools?.definitions.length
          ? [
              {
                name: "PAWS_HOST_TOOL_DEFINITIONS",
                value: JSON.stringify(options.hostTools.definitions),
              },
            ]
          : []),
      ],
    },
    finish: () => handleFinish(bridge, finish),
    /** The report that closes the turn. It reuses rule results `list_checks` already has. */
    async closeoutReport() {
      if (!closeout) return undefined;
      await closeout.settled();
      await Promise.all(checks.pending);
      return closeout.report({ probes: true, finish: true });
    },
    checkResults(report) {
      if (checks.finished.length === 0) return undefined;
      const lines = checks.finished.splice(0);
      if (report === undefined) return lines.join("\n");
      let summary = report;
      try {
        summary = JSON.stringify({ ...JSON.parse(report), running: [...runningChecks.values()] });
      } catch (error) {
        journalCaught(error, "ask-team.checkResults.parse", options.context.itemId);
      }
      summary = withSuggested(
        withReviewFindings(summary, options.reviewFindings),
        options.suggestedFindings,
      );
      return `${lines.join("\n")}\n\nlist_checks:\n${summary}`;
    },
    async close() {
      options.signal.removeEventListener("abort", onAbort);
      onAbort();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await unlink(options.socketPath).catch((caughtError3) => {
        journalCaught(caughtError3, "ask-team.close.unlink", null, "optional file may be absent");
        return undefined;
      });
    },
  };
}

type BridgeState = HostToolBridgeOptions & {
  runningChecks: Map<string, RunningCheck>;
  checks?: CheckState;
};

async function handleConnection(
  socket: Socket,
  options: BridgeState,
  finish: BridgeFinish,
): Promise<void> {
  socket.setEncoding("utf8");
  let buffer = "";
  const readLine = () =>
    new Promise<string>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      socket.on("error", onError);
      socket.on("data", (chunk: string) => {
        buffer += chunk;
        if (buffer.length > 65_536) {
          reject(new Error("host tool request too large"));
          socket.destroy();
          return;
        }
        const newline = buffer.indexOf("\n");
        if (newline >= 0) {
          const text = buffer.slice(0, newline);
          socket.off("error", onError);
          resolve(text);
        }
      });
      socket.on("close", () => {
        socket.off("error", onError);
        reject(new Error("host tool socket closed"));
      });
    });

  let id = 0;
  try {
    const line = await readLine();
    const parsed = JSON.parse(line) as {
      id?: number;
      tool?: string;
      arguments?: Record<string, unknown>;
      question?: string;
      options?: readonly AskTeamOption[];
      context?: string;
    };
    id = parsed.id ?? 0;
    options.signal.throwIfAborted();
    const listsChecks = parsed.tool === "list_checks";
    const runsCheck = parsed.tool === "run_check";
    if (runsCheck) delete finish.refusals;
    if (listsChecks || runsCheck) {
      options.onHookStart?.();
      let answer: string;
      try {
        answer = listsChecks
          ? await getCloseoutReport(options)
          : await runCloseoutWithinWait(
              options,
              closeoutId(parsed.arguments ?? {}),
              closeoutModel(parsed.arguments),
            );
        if (listsChecks)
          answer = JSON.stringify({
            ...JSON.parse(answer),
            running: [...options.runningChecks.values()],
          });
        if (listsChecks)
          answer = withSuggested(
            withReviewFindings(answer, options.reviewFindings),
            options.suggestedFindings,
          );
      } finally {
        options.onHookEnd?.();
      }
      socket.end(`${JSON.stringify({ id, answer })}\n`);
      return;
    }
    if (parsed.tool === "closeout_finish") {
      const answer = await handleFinish(options, finish);
      if (!socket.destroyed) socket.end(`${JSON.stringify({ id, answer })}\n`);
      return;
    }
    if (parsed.tool === "rerun_ci") {
      if (!options.ciRerun) throw new Error("rerun_ci is unavailable");
      const reason = parsed.arguments?.reason;
      if (typeof reason !== "string" || !reason.trim() || reason.length > 2000)
        throw new Error("reason must be 1 to 2000 characters");
      options.onHookStart?.();
      let answer: string;
      try {
        answer = await abortable(options.ciRerun(reason.trim()), options.signal);
      } finally {
        options.onHookEnd?.();
      }
      socket.end(`${JSON.stringify({ id, answer })}\n`);
      return;
    }
    if (parsed.tool === "recall") {
      if (!options.recall) throw new Error("recall is unavailable");
      options.onHookStart?.();
      let answer: string;
      try {
        answer = await abortable(options.recall(parsed.arguments ?? {}), options.signal);
      } finally {
        options.onHookEnd?.();
      }
      socket.end(`${JSON.stringify({ id, answer })}\n`);
      return;
    }
    if (parsed.tool === "remember") {
      if (!options.remember) throw new Error("remember is unavailable");
      options.onHookStart?.();
      let answer: string;
      try {
        answer = await abortable(options.remember(parsed.arguments?.operations), options.signal);
      } finally {
        options.onHookEnd?.();
      }
      socket.end(`${JSON.stringify({ id, answer })}\n`);
      return;
    }
    if (parsed.tool === "update_plan") {
      if (!options.updatePlan) throw new Error("update_plan is unavailable");
      const steps = parsePlan(parsed.arguments ?? {});
      await options.updatePlan.update(steps);
      socket.end(`${JSON.stringify({ id, answer: "Plan updated." })}\n`);
      return;
    }
    if (parsed.tool === "open_pull_request") {
      if (!options.pullRequest) throw new Error("open_pull_request is unavailable");
      const draft = parsePullRequest(parsed.arguments ?? {});
      await options.pullRequest.update(draft);
      finish.pullRequestOpened = true;
      finish.draft = draft;
      socket.end(
        `${JSON.stringify({ id, answer: "Saved. Paws opens or updates the pull request with this title and description after Closeout accepts the work." })}\n`,
      );
      return;
    }
    if (parsed.tool === "post_update") {
      if (!options.postUpdate) throw new Error("post_update is unavailable");
      const result = await options.postUpdate.post(parsePostUpdate(parsed.arguments ?? {}));
      socket.end(
        `${JSON.stringify({ id, answer: result.posted ? "Posted." : `Too soon. The next update is allowed in ${result.waitSeconds} seconds.` })}\n`,
      );
      return;
    }
    if (parsed.tool === "reply") {
      if (!options.reply) throw new Error("reply is unavailable");
      const result = await options.reply.post(parseReply(parsed.arguments ?? {}));
      socket.end(
        `${JSON.stringify({ id, answer: result.posted ? "Posted in the Linear conversation." : `Not posted: ${result.reason}` })}\n`,
      );
      return;
    }
    if (parsed.tool === "start_work") {
      if (!options.startWork) throw new Error("start_work is unavailable");
      const plan = parseStartWorkPlan(parsed.arguments ?? {});
      if (plan === null) {
        socket.end(
          `${JSON.stringify({ id, answer: `Not started: plan needs 1 to ${START_WORK_PLAN_MAX_LENGTH} characters. Shorten it and call start_work again, or answer with reply.` })}\n`,
        );
        return;
      }
      await options.startWork.start(plan);
      socket.end(
        `${JSON.stringify({ id, answer: "Work queued. This conversation turn ends now; the work turn resumes this session with edits allowed when a work slot is free." })}\n`,
      );
      return;
    }
    if (parsed.tool === "publish_artifact") {
      if (!options.publishArtifact || !options.context.worktreePath) {
        throw new Error("publish_artifact is unavailable");
      }
      const request = (parsed.arguments ?? {}) as unknown as PublishArtifactRequest;
      const evidenceLimit =
        request.checkId === undefined ? null : evidenceByteLimit(artifactMimeType(request));
      const evidence =
        evidenceLimit === null
          ? undefined
          : await artifactEvidence(
              options.closeout,
              options.context.worktreePath,
              request.checkId,
              options.signal,
            );
      const context = {
        ...options.context,
        request,
        worktreePath: options.context.worktreePath,
        signal: options.signal,
        ...(evidence ? { evidence } : {}),
      };
      const attempt = await options.publishArtifact.begin?.(request, context);
      if (request.attachToIssue !== undefined && typeof request.attachToIssue !== "boolean") {
        throw new Error("attachToIssue must be a boolean");
      }
      const artifact = await snapshotArtifactFile(
        options.context.worktreePath,
        request,
        evidenceLimit === null ? options.artifactLimits : { maxBytes: evidenceLimit },
        options.signal,
      );
      if (
        evidence &&
        evidenceByteLimit(artifact.mimeType) === null &&
        artifact.sizeBytes > (options.artifactLimits?.maxBytes ?? DEFAULT_MAX_ARTIFACT_BYTES)
      )
        throw new Error(
          `artifact exceeds ${options.artifactLimits?.maxBytes ?? DEFAULT_MAX_ARTIFACT_BYTES} bytes`,
        );
      options.signal.throwIfAborted();
      let published;
      try {
        published = await abortable(
          options.publishArtifact.publish(artifact, context),
          options.signal,
        );
      } catch (error) {
        if (error instanceof ArtifactRejectedError) throw error;
        throw new Error("artifact upload failed", { cause: error });
      }
      options.signal.throwIfAborted();
      let url: URL;
      try {
        url = new URL(published.url);
      } catch {
        throw new Error("artifact upload returned an invalid asset URL");
      }
      if (
        !(url.protocol === "https:" || (evidence && url.protocol === "http:")) ||
        url.username ||
        url.password ||
        url.search ||
        url.hash
      ) {
        throw new Error("artifact upload returned an invalid asset URL");
      }
      const name = published.displayName ?? artifact.displayName;
      if (
        typeof name !== "string" ||
        !name.trim() ||
        name.length > 255 ||
        [...name].some(
          (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
        )
      ) {
        throw new Error("artifact upload returned an invalid display name");
      }
      options.signal.throwIfAborted();
      await attempt?.complete();
      const label = name.replace(/[\\[\]]/g, "\\$&");
      const image = artifact.mimeType.startsWith("image/") && !evidence;
      const link = `${image ? "!" : ""}[${label}](<${url.href}>)`;
      const note = typeof published.note === "string" ? published.note.trim() : "";
      socket.end(`${JSON.stringify({ id, answer: note ? `${link}\n\n${note}` : link })}\n`);
      return;
    }
    const addRepository = options.addRepository;
    if (parsed.tool === "add_repository" && addRepository) {
      options.onHookStart?.();
      let result: HostToolResult;
      try {
        result = await abortable(addRepository(parsed.arguments?.repository), options.signal);
      } finally {
        options.onHookEnd?.();
      }
      socket.end(
        `${JSON.stringify(result.isError ? { id, error: result.text } : { id, answer: result.text })}\n`,
      );
      return;
    }
    const hostTools = options.hostTools;
    if (parsed.tool && hostTools?.definitions.some((tool) => tool.name === parsed.tool)) {
      options.onHookStart?.();
      let result: HostToolResult;
      try {
        result = await abortable(
          hostTools.call(parsed.tool, parsed.arguments ?? {}),
          options.signal,
        );
      } finally {
        options.onHookEnd?.();
      }
      socket.end(
        `${JSON.stringify(result.isError ? { id, error: result.text || "The tool failed." } : { id, answer: result.text })}\n`,
      );
      return;
    }
    if (parsed.tool && parsed.tool !== "ask_team") throw new Error("unknown host tool");
    if (!options.hook) throw new Error("ask_team is unavailable");
    const request = parseAsk(parsed.arguments ?? parsed);
    await options.onAsk?.(request.question);
    options.signal.throwIfAborted();
    options.onHookStart?.();
    let response: AskTeamResponse;
    try {
      response = await abortable(
        options.hook.ask(request, { ...options.context, signal: options.signal }),
        options.signal,
      );
    } finally {
      options.onHookEnd?.();
    }
    await options.onAnswer?.(request.question, response.answer);
    socket.end(`${JSON.stringify({ id, answer: response.answer })}\n`);
  } catch (error) {
    journalCaught(error, "ask-team.handleConnection.readLine", null);
    const message = error instanceof Error ? error.message : String(error);
    if (!socket.destroyed) socket.end(`${JSON.stringify({ id, error: message })}\n`);
  }
}

export async function getCloseoutReport({
  closeout,
  signal,
  allowCloseoutRun,
}: Pick<HostToolBridgeOptions, "closeout" | "signal" | "allowCloseoutRun">): Promise<string> {
  const unavailable = { unavailable: true, message: CLOSEOUT_UNAVAILABLE_MESSAGE };
  if (!closeout) return JSON.stringify(unavailable);
  const budget = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
  const partial: { signal: AbortSignal; snapshot?: () => string } = { signal: budget };
  try {
    const work = closeout.report({ progress: true, probes: allowCloseoutRun !== false, partial });
    const report = await abortable(work, budget);
    return JSON.parse(report).unavailable ? JSON.stringify(unavailable) : report;
  } catch (error) {
    signal.throwIfAborted();
    if (budget.aborted)
      return partial.snapshot?.() ?? JSON.stringify({ ...unavailable, partial: true });
    journalCaught(error, "ask-team.getCloseoutReport", null);
    return JSON.stringify(unavailable);
  }
}

/** The stop hook waits 25 seconds; Paws answers within 10. */
const FINISH_ANSWER_MS = 8_000;
const FINISH_FALLBACK_MS = 2_000;

/**
 * The report behind `closeout_finish`, from the results this session already recorded. A new
 * report loads the policy again, a runner round trip that took about 44 seconds under load, so it
 * runs only when nothing is recorded yet. Undefined when no answer for the current head is ready
 * in time.
 */
async function finishReport(
  closeout: CloseoutSession,
  itemId: string,
): Promise<string | undefined> {
  const answer = await within(
    FINISH_ANSWER_MS,
    closeout.recorded().then(async (recorded) => recorded ?? (await closeout.report())),
  );
  if (answer !== undefined) return answer;
  const last = await within(FINISH_FALLBACK_MS, closeout.lastRecorded());
  if (last !== undefined)
    journal(
      `item ${itemId} closeout_finish took over ${FINISH_ANSWER_MS / 1000} seconds: answered from the last recorded Closeout report for this head`,
    );
  return last;
}

async function handleFinish(options: BridgeState, finish: BridgeFinish): Promise<string> {
  options.onHookStart?.();
  try {
    const answer =
      options.closeout && options.allowCloseoutRun !== false
        ? await finishAnswer(
            options.closeout,
            options.context,
            options.signal,
            finish,
            options.closeoutStopLimits,
            options.closeoutCheckResults === "notify" ? options.runningChecks : undefined,
          )
        : CLOSEOUT_FINISH_UNAVAILABLE;
    const needsDraft = options.pullRequest && !finish.pullRequestOpened && !finish.nudged;
    const endedLoop =
      (finish.refusals ?? 0) > (options.closeoutStopLimits?.refusals ?? DEFAULT_STOP_HOOK_REFUSALS);
    if (answer === CLOSEOUT_FINISH_ALLOW && !finish.unavailable && !endedLoop && needsDraft) {
      finish.nudged = true;
      return OPEN_PULL_REQUEST_FIRST;
    }
    return answer;
  } catch (error) {
    delete finish.unavailable;
    journalCaught(error, "ask-team.handleFinish", options.context.itemId);
    return CLOSEOUT_FINISH_UNAVAILABLE;
  } finally {
    options.onHookEnd?.();
  }
}

export async function finishAnswer(
  closeout: CloseoutSession,
  { itemId, worktreePath }: { itemId: string; worktreePath?: string },
  signal: AbortSignal,
  state: Pick<BridgeFinish, "unavailable" | "refusals" | "refusedPending">,
  limits?: RunAgentOptions["closeoutStopLimits"],
  /** Notify mode: checks this turn started that are still running; they don't hold the turn. */
  started?: ReadonlyMap<string, unknown>,
): Promise<string> {
  const report = withoutStarted(await finishReport(closeout, itemId), started);
  const answer = report === undefined ? CLOSEOUT_FINISH_UNAVAILABLE : closeoutFinishLine(report);
  if (report !== undefined && answer !== CLOSEOUT_FINISH_UNAVAILABLE) {
    delete state.unavailable;
    const { pending } = JSON.parse(report) as { pending: string[] };
    const pendingKey = JSON.stringify(pending.toSorted());
    if (state.refusedPending !== pendingKey) delete state.refusals;
    state.refusedPending = pendingKey;
    if (answer === CLOSEOUT_FINISH_ALLOW || pending.length === 0) {
      delete state.refusals;
    } else {
      const refusals = (state.refusals ?? 0) + 1;
      state.refusals = refusals;
      const maxRefusals = limits?.refusals ?? DEFAULT_STOP_HOOK_REFUSALS;
      if (refusals === maxRefusals + 1) {
        journal(
          `item ${itemId} stop hook loop ended after ${maxRefusals} refusals (pending checks: ${pending.join(", ")})`,
        );
      }
      if (refusals > maxRefusals) return CLOSEOUT_FINISH_ALLOW;
    }
    return answer;
  }
  if (!worktreePath) return CLOSEOUT_FINISH_UNAVAILABLE;
  const head = (await git(["rev-parse", "--verify", "HEAD"], { cwd: worktreePath, signal })).trim();
  const count = state.unavailable?.head === head ? state.unavailable.count + 1 : 1;
  state.unavailable = { head, count };
  const maxUnavailable = limits?.unavailable ?? DEFAULT_CLOSEOUT_UNAVAILABLE;
  if (count === maxUnavailable) {
    journal(
      `item ${itemId} closeout_finish unavailable ${maxUnavailable} times at ${head}: letting the turn end; Closeout runs after the turn`,
    );
  }
  return count >= maxUnavailable ? CLOSEOUT_FINISH_ALLOW : CLOSEOUT_FINISH_UNAVAILABLE;
}

function withoutStarted(
  report: string | undefined,
  started: ReadonlyMap<string, unknown> | undefined,
): string | undefined {
  if (report === undefined || !started?.size) return report;
  try {
    const parsed = JSON.parse(report) as { pending?: unknown };
    if (!Array.isArray(parsed.pending)) return report;
    return JSON.stringify({
      ...parsed,
      pending: parsed.pending.filter((id) => typeof id !== "string" || !started.has(id)),
    });
  } catch (error) {
    journalCaught(error, "ask-team.withoutStarted.parse", null);
    return report;
  }
}

/** The value of `work`, or undefined when it takes longer than `ms`. */
async function within<T>(ms: number, work: Promise<T | undefined>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Ties a video or screenshot to the current attempt of a required Closeout check. */
async function artifactEvidence(
  closeout: CloseoutSession | undefined,
  worktreePath: string,
  checkId: unknown,
  signal: AbortSignal,
): Promise<ArtifactEvidence> {
  if (typeof checkId !== "string" || !/^[A-Za-z0-9][\w.-]{0,127}$/.test(checkId))
    throw new Error("checkId must be a Closeout check id from list_checks");
  if (!closeout) throw new Error("checkId needs Closeout, and list_checks is unavailable here");
  let report: { required?: { id?: unknown; failed_attempts?: unknown }[] };
  try {
    report = JSON.parse(await closeout.report());
  } catch {
    throw new Error("Closeout status is unavailable");
  }
  const check = Array.isArray(report.required)
    ? report.required.find((item) => item?.id === checkId)
    : undefined;
  if (!check)
    throw new Error(
      `Closeout check ${checkId} is not required for the current changes. Call list_checks.`,
    );
  const failures = Number.isSafeInteger(check.failed_attempts)
    ? (check.failed_attempts as number)
    : 0;
  let headCommit: string;
  try {
    headCommit = (
      await git(["rev-parse", "--verify", "HEAD^{commit}"], { cwd: worktreePath, signal })
    ).trim();
  } catch {
    throw new Error("The workspace has no commit to attach evidence to");
  }
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(headCommit))
    throw new Error("The workspace has no commit to attach evidence to");
  return { checkId, attempt: failures + 1, headCommit };
}

function oneLine(content: string): boolean {
  return [...content].every((character) => {
    const code = character.charCodeAt(0);
    return code >= 32 && code !== 127;
  });
}

const PLAN_STATUS: Record<string, PlanStepStatus> = {
  pending: "pending",
  inProgress: "inProgress",
  in_progress: "inProgress",
  completed: "completed",
  canceled: "canceled",
  cancelled: "canceled",
};

function parsePlan(value: { steps?: unknown }): PlanStep[] {
  if (!Array.isArray(value.steps) || value.steps.length < 1 || value.steps.length > 16)
    throw new Error("update_plan requires 1 to 16 steps");
  return value.steps.map((step) => {
    if (typeof step !== "object" || step === null || Array.isArray(step))
      throw new Error("update_plan steps require content and status");
    const record = step as Record<string, unknown>;
    if (typeof record.content !== "string" || typeof record.status !== "string")
      throw new Error("update_plan steps require content and status");
    const content = record.content.trim();
    const status = PLAN_STATUS[record.status];
    if (content.length < 1 || content.length > 200 || !oneLine(content) || status === undefined)
      throw new Error(
        "update_plan steps require one line of content and a pending, inProgress, completed, or canceled status",
      );
    return { content, status };
  });
}

export function parsePullRequest(value: {
  title?: unknown;
  body?: unknown;
  remaining?: unknown;
  labels?: unknown;
}): PullRequestDescription {
  if (typeof value.title !== "string" || typeof value.body !== "string")
    throw new Error("open_pull_request requires a title and a body");
  const title = value.title.trim();
  const body = value.body.trim();
  if (title.length < 1 || title.length > 256 || !oneLine(title))
    throw new Error("open_pull_request needs a one-line title of at most 256 characters");
  if (body.length < 1 || body.length > 12_000)
    throw new Error("open_pull_request needs a body of 1 to 12000 characters");
  const remaining = parseRemainingSubIssues(value.remaining);
  const labels = parsePullRequestLabels(value.labels);
  return {
    title,
    body,
    ...(remaining.length ? { remaining } : {}),
    ...(labels.length ? { labels } : {}),
  };
}

function parsePullRequestLabels(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 10)
    throw new Error("open_pull_request labels must be a list of at most 10 labels");
  for (const label of value)
    if (typeof label !== "string" || label.length < 1 || label.length > 50 || !oneLine(label))
      throw new Error("open_pull_request labels must each be one line of 1 to 50 characters");
  return [...new Set<string>(value)];
}

export function parsePostUpdate(value: { text?: unknown }): string {
  if (typeof value.text !== "string") throw new Error("post_update requires text");
  const text = value.text.trim();
  if (text.length < 1 || text.length > 500)
    throw new Error("post_update needs text of 1 to 500 characters");
  return text;
}

function parseReply(value: { text?: unknown }): string {
  if (typeof value.text !== "string") throw new Error("reply requires text");
  const text = value.text.trim();
  if (text.length < 1 || text.length > REPLY_MAX_LENGTH)
    throw new Error(`reply needs text of 1 to ${REPLY_MAX_LENGTH} characters`);
  return text;
}

function parseStartWorkPlan(value: { plan?: unknown }): string | null {
  const plan = typeof value.plan === "string" ? value.plan.trim() : "";
  return plan.length >= 1 && plan.length <= START_WORK_PLAN_MAX_LENGTH ? plan : null;
}

function progressListener(hook: CloseoutProgressHook): (event: CloseoutSessionEvent) => void {
  return (event) => {
    try {
      void Promise.resolve(hook.record(event)).catch((caughtError5) => {
        journalCaught(caughtError5, "ask-team.progressListener.resolve", null);
        return undefined;
      });
    } catch (caughtError6) {
      journalCaught(caughtError6, "ask-team.progressListener.catch", null);
    }
  };
}

function authorizeCloseout(
  argv: readonly string[],
  worktree: string,
  guard: GuardContext | undefined,
): void {
  if (!guard) throw new Error("closeout command is not authorized");
  const decision = decidePermission(
    {
      kind: "execute",
      command: argv[0] ?? "",
      args: [...argv.slice(1)],
      cwd: worktree,
    },
    guard,
  );
  if (!decision.allow) throw new Error(decision.reason);
}

/** The session records completion even after the tool has returned running. */
async function runCloseoutWithinWait(
  options: BridgeState,
  id: string,
  model: string | undefined,
): Promise<string> {
  if (!options.closeout || options.allowCloseoutRun === false)
    throw new Error("run_check is unavailable");
  const existing = options.runningChecks.get(id);
  if (existing) return JSON.stringify(existing);
  const running: RunningCheck = {
    status: "running",
    check: id,
    started_at: new Date().toISOString(),
  };
  options.runningChecks.set(id, running);
  const result = Promise.resolve()
    .then(() => options.closeout!.run(id, model))
    .finally(() => options.runningChecks.delete(id));
  // Observe errors even when the caller has stopped waiting.
  void result.catch((error) => journalCaught(error, "ask-team.runCloseoutWithinWait", null));
  const checks = options.checks;
  if (options.closeoutCheckResults === "notify" && checks) {
    const recorded: Promise<void> = result
      .then(
        (text) => {
          checks.finished.push(
            text.startsWith(`${id} passed.`) ? `${id} passed.` : `${id} failed: ${text}`,
          );
        },
        (error: unknown) => {
          checks.finished.push(
            `${id} failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        },
      )
      .then(() => {
        checks.pending.delete(recorded);
      });
    checks.pending.add(recorded);
    return CHECK_STARTED_NOTIFY(id);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      result,
      new Promise<string>((resolve) => {
        timer = setTimeout(
          () => resolve(JSON.stringify(running)),
          options.closeoutWaitMs ?? 240_000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function closeoutId(value: Record<string, unknown>): string {
  if (typeof value.id !== "string" || value.id.trim().length === 0) {
    throw new Error("run_check requires an id");
  }
  return value.id.trim();
}

function closeoutModel(value: Record<string, unknown> | undefined): string | undefined {
  if (value?.model === undefined) return undefined;
  if (typeof value.model !== "string" || value.model.trim().length === 0) {
    throw new Error("run_check model must be a model id");
  }
  return value.model.trim();
}

function parseAsk(value: {
  question?: string;
  options?: readonly AskTeamOption[];
  context?: string;
}): AskTeamRequest {
  if (typeof value.question !== "string" || !value.question.trim()) {
    throw new Error("ask_team requires a question");
  }
  if (
    value.options != null &&
    (!Array.isArray(value.options) || value.options.some((item) => !isAskTeamOption(item)))
  ) {
    throw new Error("ask_team options must be strings or label/value choices");
  }
  if (value.options && value.options.length > MAX_ASK_OPTIONS) {
    throw new Error(
      `ask_team takes at most ${MAX_ASK_OPTIONS} options. Put the rest in context and ask again.`,
    );
  }
  const long = value.options?.find((option) => optionLabel(option).length > MAX_ASK_LABEL);
  if (long !== undefined) {
    throw new Error(
      `ask_team option labels must be at most ${MAX_ASK_LABEL} characters, but "${optionLabel(long)}" is longer. Use a short label and explain the option in context.`,
    );
  }
  const longValue = value.options?.find(
    (option) => typeof option !== "string" && [...option.value].length > MAX_ASK_VALUE,
  );
  if (longValue !== undefined) {
    throw new Error(
      `ask_team option values must be at most ${MAX_ASK_VALUE} characters, but the value for "${optionLabel(longValue)}" is longer. Use a shorter value and explain the option in context.`,
    );
  }
  return {
    question: value.question,
    ...(value.options ? { options: value.options } : {}),
    ...(value.context ? { context: value.context } : {}),
  };
}

const MAX_ASK_OPTIONS = 3;
const MAX_ASK_LABEL = 24;
const MAX_ASK_VALUE = 80;

function optionLabel(option: AskTeamOption): string {
  return (typeof option === "string" ? option : (option.label ?? option.value)).trim();
}

function isAskTeamOption(value: unknown): value is AskTeamOption {
  if (typeof value === "string") return value.trim().length > 0;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const option = value as Record<string, unknown>;
  return (
    typeof option.value === "string" &&
    option.value.trim().length > 0 &&
    (option.label === undefined ||
      (typeof option.label === "string" && option.label.trim().length > 0))
  );
}

function listen(server: Server, socketPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(socketPath);
  });
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error("cancelled"));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new Error("cancelled"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}
