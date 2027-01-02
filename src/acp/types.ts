import type { AccountRedaction } from "./account-redaction";
import type {
  AcceptanceSnapshot,
  FollowedTurn,
  GitCommitIdentity,
  GitCommitPolicy,
  PausedTurn,
} from "../core";
import type { InferenceRoute, RunnerCommand, RunnerResult } from "../runner-protocol";
import type { AgentInputFile } from "./input-files";
import type {
  CloseoutFocus,
  CloseoutRoute,
  EarlierFinding,
  PolicyFilesLoad,
  PullRequestDraft,
} from "../closeout-spec";
import { DEFAULT_MAX_AWAKE_MS } from "../core";
import type { SessionUpdate, StopReason } from "@agentclientprotocol/sdk";
import type { CheckpointResult } from "./checkpoint";
import type { AgentRole } from "./adapters";
import type { SentSkill } from "./skill-bundle";
import type { TurnStage } from "./turn-needs";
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

export type TurnProfile = {
  agent: string;
  provider?: string;
  model: string | null;
  effort?: string;
};

export const DEFAULT_RUN_TIMEOUT_MS = DEFAULT_MAX_AWAKE_MS;
export const DEFAULT_CANCEL_GRACE_MS = 2_000;
export const FOLLOW_UP_INTERRUPTION = "follow_up";

export type RunOutcome = StopReason | "timeout" | "error";

export type AcpEvent =
  // Why: `sessionStart` marks the line with which Paws opens a session. An agent can write the same words.
  | {
      type: "progress";
      text: string;
      visible?: boolean;
      temporary?: true;
      sessionStart?: true;
    }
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

export type AcpEventOrigin = { runId: string; generation: number; sequence: number };

export type AcpEventListener = (event: AcpEvent, origin?: AcpEventOrigin) => void | Promise<void>;

export type AgentIdentity = { session: string; model: string; provider: string };

export interface RunAgentOptions {
  route?: InferenceRoute;
  // Why: A private folder that the runner made for this turn.
  turnHome?: string;
  turnRecoveries?: number | undefined;
  /* Invariant: The turn that this job already sent. It is looked at, and not sent again. */
  follows?: FollowedTurn | PausedTurn;
  /* Invariant: The turn it follows ended badly, and what comes next no longer reads its end. */
  turnOver?(): Promise<void>;
  beforeRecovery?: () => Promise<void>;
  onAgentProcessState?: (state: "running" | "closeout" | "exited") => void;
  repository?: string;
  skillsRoot?: string;
  checkoutExclusions?: readonly string[];
  networkGit?: (args: string[]) => Promise<string>;
  requireProviderSession?: boolean;
  profile?: TurnProfile;
  resolveProfile?: () => Promise<TurnProfile | undefined>;
  readOnly?: boolean;
  sandbox?: { writable?: string };
  closeoutChecks?: Extract<RunnerCommand, { type: "run" }>["closeoutChecks"];
  closeoutStopLimits?: Extract<RunnerCommand, { type: "run" }>["closeoutStopLimits"];
  closeoutCheckResults?: Extract<RunnerCommand, { type: "run" }>["closeoutCheckResults"];
  closeoutCarry?: CloseoutCarry;
  closeoutRulesFirst?: boolean;
  fromCi?: readonly string[];
  carried?: readonly string[];
  closeoutFocus?: CloseoutFocus;
  closeoutRoute?: CloseoutRoute;
  pullRequestDraft?: PullRequestDraft;
  suggestedFindings?: readonly SuggestedFindingLine[];
  reviewFindings?: readonly ReviewFindingGroup[];
  hostAccess?: boolean;
  prepareOnly?: boolean;
  captureReply?: boolean;
  role: AgentRole;
  /* Invariant: A stage other than the implementer and the reviewer. It takes the role's account and wire command, and its own needs decide the rest. */
  stage?: TurnStage;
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
  runtimeBinPaths?: readonly string[];
  closeoutBasePath?: string;
  checkpointEnv?: NodeJS.ProcessEnv;
  checkpointIdentity?: GitCommitIdentity;
  commitPolicy?: GitCommitPolicy;
  closeoutPolicy?: () => Promise<PolicyFilesLoad>;
  githubRead?: { prompt: string };
  accountRedaction?: AccountRedaction;
  serializeTranscript?: (record: unknown) => string;
  ghConfigDir?: string;
  ciRerun?: (reason: string) => Promise<string>;
  remember?: (operations: unknown) => Promise<string>;
  recall?: (request: unknown) => Promise<string>;
  hostTools?: HostTools;
  extensionNotes?: string[];
  /* Why: What plugins bring. The repository's own skills are in the checkout. */
  pluginSkills?: readonly SentSkill[];
  externalDetails?: string;
  livePreview?: import("../runner-protocol").RunnerLivePreview;
  agentSecretEnv?: Record<string, string>;
  runSecrets?: {
    values: Record<string, string>;
    targets: Record<string, ("checks" | "preview" | "agent")[]>;
  };
  addRepository?: (repository: unknown) => Promise<HostToolResult>;
  addRepositories?: true;
  languages?: import("../plugins").LanguageMatch[];
  runtimes?: () => Promise<{
    runtimes: Array<{ tool: string; version: string }>;
    notices: string[];
  }>;
  checkpointExcludePaths?: readonly string[];
  timeoutMs?: number;
  cancelGraceMs?: number;
  signal?: AbortSignal;
  onEvent?: AcpEventListener;

  onSessionLoaded?: () => void;
  askTeam?: AskTeamHook;
  updatePlan?: UpdatePlanHook;
  pullRequest?: PullRequestHook;
  postUpdate?: PostUpdateHook;
  reply?: ReplyHook;
  startWork?: StartWorkHook;
  publishArtifact?: PublishArtifactHook;
  closeoutProgress?: CloseoutProgressHook;
  artifactLimits?: ArtifactLimits;
  checkpoint?: boolean;
  mainSha?: string;
  commitIdentityAtPublish?: boolean;
  resume?: { sessionId: string; replayPrompt: string };
  reviewCommand?: {
    base: string;
    acceptance?: AcceptanceSnapshot;
    brief?: string;
    earlier?: readonly EarlierFinding[];
  };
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
  handedOver?: boolean;
  handoverFailure?: "commit" | "snapshot" | "publication";
  failureReason?: RunnerResult["failureReason"];
  missingObjects?: { commit: string; objects: string[] };
  attribution?: RunnerResult["attribution"];
  toolFailure?: RunnerResult["toolFailure"];
  transcriptPath?: string;
  authRequired: boolean;
  errorMessage?: string;
  closeoutReport?: string;
  toolReport?: RunnerResult["toolReport"];
  checkToolOutput?: Blob;
  checkRunnerId?: string;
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
  workspace?: string;
  storedCandidate?: boolean;
  promptRunner?: (options: RunAgentOptions) => Promise<RunAgentResult>;
}

export interface ExecuteItemResult {
  mirrorPath: string;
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
