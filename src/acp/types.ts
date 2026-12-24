import type { GitCommitIdentity, GitCommitPolicy, HookEvent, WorkspaceHook } from "../core";
import type { RunnerCommand } from "../runner-protocol";
import type { AgentInputFile } from "./input-files";
import type { AgentProfile } from "../config";
import type {
  CloseoutFocus,
  CloseoutRoute,
  CloseoutSessionOptions,
  EarlierFinding,
  PolicyFilesLoad,
  PullRequestDraft,
} from "../closeout-spec";
import { DEFAULT_MAX_AWAKE_MS } from "../core";
import type { SessionUpdate, StopReason } from "@agentclientprotocol/sdk";
import type { CheckpointResult } from "./checkpoint";
import type { AgentRole } from "./adapters";
import type { AuthCheckResult } from "./auth";
import type {
  AskTeamHook,
  CloseoutCarry,
  CloseoutProgressHook,
  PostUpdateHook,
  PullRequestHook,
  ReplyHook,
  StartWorkHook,
  UpdatePlanHook,
} from "./ask-team";
import type { ArtifactLimits, PublishArtifactHook } from "./artifacts";

export const DEFAULT_RUN_TIMEOUT_MS = DEFAULT_MAX_AWAKE_MS;
export const DEFAULT_CANCEL_GRACE_MS = 2_000;
export const FOLLOW_UP_INTERRUPTION = "follow_up";

export type RunOutcome = StopReason | "timeout" | "error";

/** Events the Linear module can map onto agent activities. */
export type AcpEvent =
  | { type: "progress"; text: string; messageChunk?: boolean; visible?: boolean }
  /** A workspace hook exited with an error or timed out. The run goes on. */
  | { type: "hook_failed"; hookId: string; hookEvent: HookEvent; command: string; reason: string }
  /** The turn's read-only GitHub token did not reach the agent, for a fixed reason. */
  | { type: "github_read_failed"; reason: "format" | "fetch" | "expiry" | "write" }
  | {
      type: "auth_checked";
      role: AgentRole;
      auth: AuthCheckResult;
    }
  | {
      type: "session_started";
      role: AgentRole;
      sessionId: string;
      cwd: string;
      identity?: AgentIdentity;
    }
  | {
      type: "session_update";
      sessionId: string;
      update: SessionUpdate;
    }
  | {
      type: "permission";
      toolCallId: string;
      decision: "allow" | "deny" | "cancelled";
      reason: string;
      optionId?: string;
      title?: string | null;
      kind?: string | null;
      name?: string | null;
    }
  | {
      type: "ask_team";
      question: string;
      phase: "asked" | "answered";
      answer?: string;
    }
  | {
      type: "prompt_complete";
      stopReason: string;
    }
  | {
      type: "cancelled";
      reason: "timeout" | "cancel" | typeof FOLLOW_UP_INTERRUPTION;
    }
  | {
      type: "checkpoint";
      reason: "prompt_complete" | "cancel" | "timeout" | "error";
      checkpoint: CheckpointResult;
    }
  | {
      type: "error";
      message: string;
    };

/**
 * The runner event an ACP event came from. A reattached run reads the same events again from its
 * cursor, so effects keyed by the origin are not repeated after a Paws restart.
 */
export type AcpEventOrigin = { runId: string; generation: number; sequence: number };

export type AcpEventListener = (event: AcpEvent, origin?: AcpEventOrigin) => void | Promise<void>;

export type AgentIdentity = { session: string; model: string; provider: string; fallback?: true };

export interface RunAgentOptions {
  /** Private, worker-created issue VM storage. Never inherited from a project. */
  openCodeHome?: string;
  turnRecoveries?: number | undefined;
  beforeRecovery?: () => Promise<void>;
  onAgentProcessState?: (state: "running" | "closeout" | "exited") => void;
  repository?: string;
  skillsRoot?: string;
  agentSkills?: { claude: string; codex: string };
  /** Registered workspace hooks, injected next to Closeout's Stop hook. */
  workspaceHooks?: readonly WorkspaceHook[];
  checkoutExclusions?: readonly string[];
  networkGit?: (args: string[]) => Promise<string>;
  profile?: AgentProfile;
  fallbackProfile?: AgentProfile;
  reviewFallback?: true;
  resolveProfiles?: () => Promise<{
    profile?: AgentProfile;
    fallbackProfile?: AgentProfile;
  }>;
  readOnly?: boolean;
  /** Run the agent in a sandboxed unit; `writable` is the one worktree folder it may write. */
  sandbox?: { writable?: string };
  checksCommand?: Pick<Extract<RunnerCommand, { type: "checks" }>, "rulecheckMode" | "testRetries">;
  closeoutChecks?: Extract<RunnerCommand, { type: "run" }>["closeoutChecks"];
  closeoutStopLimits?: Extract<RunnerCommand, { type: "run" }>["closeoutStopLimits"];
  closeoutCheckResults?: Extract<RunnerCommand, { type: "run" }>["closeoutCheckResults"];
  /** Set by `runWithFollowUps` in notify mode: the Closeout session check-result prompts share. */
  closeoutCarry?: CloseoutCarry;
  closeoutRulesFirst?: boolean;
  fromCi?: readonly string[];
  carried?: readonly string[];
  testLane?: (placed: {
    runId: string;
    runnerId: string;
    runner: string;
    attached?: boolean;
    hold(): Promise<void>;
  }) => Promise<void>;
  testNeed?: () => Promise<{ checks: readonly string[]; cpus: number; memoryGb: number } | null>;
  closeoutFocus?: CloseoutFocus;
  closeoutRoute?: Omit<CloseoutRoute, "review">;
  pullRequestDraft?: PullRequestDraft;
  suggestedFindings?: readonly SuggestedFindingLine[];
  reviewFindings?: readonly ReviewFindingGroup[];
  hostAccess?: boolean;
  prepareOnly?: boolean;
  captureReply?: boolean;
  role: AgentRole;
  itemId: string;
  runId: string;
  prompt: string;
  inputFiles?: readonly AgentInputFile[];
  prepareInputFiles?: (input: {
    workspace: string;
    prompt: string;
    signal: AbortSignal;
  }) => Promise<{ prompt: string; inputFiles: readonly AgentInputFile[] }>;
  worktreePath: string;
  pawsRoot: string;
  home?: string;
  command?: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  /**
   * Bin dirs of the runtimes the runner installed for this task. They go in front of `PATH`
   * for Closeout checks, as they already are in `env` for the agent.
   */
  runtimeBinPaths?: readonly string[];
  /**
   * `PATH` Closeout checks start from, before `runtimeBinPaths`. Without it they inherit this
   * process's `PATH`. The runner sets it so checks do not see the runner's own Bun.
   */
  closeoutBasePath?: string;
  checkpointEnv?: NodeJS.ProcessEnv;
  checkpointIdentity?: GitCommitIdentity;
  commitPolicy?: GitCommitPolicy;
  withTestPermit?: CloseoutSessionOptions["withTestPermit"];
  closeoutPolicy?: () => Promise<PolicyFilesLoad>;
  githubRead?: { prompt: string };
  serializeTranscript?: (record: unknown) => string;
  ghConfigDir?: string;
  ciRerun?: (reason: string) => Promise<string>;
  remember?: (operations: unknown) => Promise<string>;
  recall?: (request: unknown) => Promise<string>;
  hostTools?: HostTools;
  addRepository?: (repository: unknown) => Promise<HostToolResult>;
  addRepositories?: true;
  /**
   * The task repository's runtime list from its mise config on origin/main. A remote runner
   * installs these before the agent starts. `notices` are lines for the task's Linear session.
   */
  runtimes?: () => Promise<{
    runtimes: Array<{ tool: string; version: string }>;
    notices: string[];
  }>;
  checkpointExcludePaths?: readonly string[];
  timeoutMs?: number;
  cancelGraceMs?: number;
  signal?: AbortSignal;
  onEvent?: AcpEventListener;
  /** Called only after the adapter confirms session/load. */
  onSessionLoaded?: () => void;
  askTeam?: AskTeamHook;
  updatePlan?: UpdatePlanHook;
  pullRequest?: PullRequestHook;
  postUpdate?: PostUpdateHook;
  reply?: ReplyHook;
  /** Offered only in conversation turns. */
  startWork?: StartWorkHook;
  publishArtifact?: PublishArtifactHook;
  closeoutProgress?: CloseoutProgressHook;
  artifactLimits?: ArtifactLimits;
  /** When false, a dirty worktree is left uncommitted. Defaults to committing. */
  checkpoint?: boolean;
  mainSha?: string;
  commitIdentityAtPublish?: boolean;
  resume?: { sessionId: string; replayPrompt: string };
  /**
   * A remote reviewer runs the agent's own review command of `base..HEAD` on its runner
   * instead of an ACP turn. Its review text is the findings array.
   */
  reviewCommand?: { base: string; brief?: string; earlier?: readonly EarlierFinding[] };
}

export interface RunAgentResult {
  identity?: AgentIdentity;
  models?: Array<{ id: string; name: string; description?: string }>;
  effort?: string | null;
  efforts?: Array<{ id: string; name: string }>;
  fast?: boolean;
  role: AgentRole;
  sessionId?: string;
  stopReason: RunOutcome;
  acpStopReason?: StopReason;
  auth?: AuthCheckResult;
  checkpoint?: CheckpointResult;
  timedOut: boolean;
  cancelled: boolean;
  interrupted?: boolean;
  /** A remote run stopped at a safe point so another runner can continue it. */
  handedOver?: boolean;
  /** The handover stopped the agent, then failed this step; the session stays on its runner. */
  handoverFailure?: "commit" | "snapshot" | "publication";
  failureReason?: "out_of_memory" | "worker_stalled";
  missingObjects?: { commit: string; objects: string[] };
  transcriptPath?: string;
  authRequired: boolean;
  errorMessage?: string;
  closeoutReport?: string;
  /** With `closeoutCheckResults: "notify"`: results of checks the turn started, for the next prompt. */
  checkResults?: string;
  tokens?: number;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    thoughtTokens?: number;
    cachedReadTokens?: number;
    cachedWriteTokens?: number;
  };
  pid?: number;
  agentExited: boolean;
  exitCode?: number;
  exitSignal?: string;
  durationMs?: number;
  timeLimitMs?: number;
}

export interface ExecuteItemOptions extends Omit<RunAgentOptions, "worktreePath" | "role"> {
  owner: string;
  repo: string;
  remoteUrl: string;
  role?: AgentRole;
  startRef?: string;
  /**
   * A runner-backed item: no worktree is created. Its head is its candidate ref in the bare
   * mirror, and this directory only holds the files staged for the agent.
   */
  workspace?: string;
  storedCandidate?: boolean;
  mirrors?: boolean;
  promptRunner?: (options: RunAgentOptions) => Promise<RunAgentResult>;
}

export interface ExecuteItemResult {
  mirrorPath: string;
  /** The item worktree, or the staging `workspace` of a runner-backed item. */
  worktreePath: string;
  branch: string;
  run: RunAgentResult;
}

export type ReviewFindingGroup = { reviewId: string; lines: readonly string[] };

export type SuggestedFindingLine = {
  id: string;
  severity: string;
  location: string;
  explanation: string;
  reviewId: string;
};

export interface HostToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface HostToolResult {
  text: string;
  isError?: boolean;
}

export interface HostTools {
  definitions: readonly HostToolDefinition[];
  call(name: string, args: Record<string, unknown>): Promise<HostToolResult>;
}
