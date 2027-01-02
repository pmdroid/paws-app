import type { AskTeamOption } from "../ask-team";
export interface FakeToolCall {
  toolCallId: string;
  title?: string;
  name?: string;
  kind?: string;
  locations?: Array<{ path: string }>;
  rawInput?: unknown;
}

export interface FakePermissionOption {
  optionId: string;
  name: string;
  kind: "allow_once" | "allow_always" | "reject_once" | "reject_always";
}

export type FakeStep =
  | { type: "unknown_response"; id: unknown }
  | {
      type: "update";
      update: Record<string, unknown>;
      fastUpdate?: Record<string, unknown>;
      delayMs?: number;
    }
  | { type: "permission"; toolCall: FakeToolCall; options?: FakePermissionOption[] }
  | { type: "inference" }
  | { type: "fs_read"; path: string }
  | { type: "fs_write"; path: string; content: string }
  | { type: "codex_rotation"; content: string }
  | { type: "provider_rotation"; marker: string; before: string; after: string }
  | { type: "write_file"; path: string; content: string }
  | { type: "terminal"; command: string; args?: string[]; cwd?: string }
  | {
      type: "spawn";
      command: string;
      args?: string[];
      detached?: boolean;
      wait?: boolean;
      env?: Record<string, string>;
    }
  | { type: "ask_team"; question: string; options?: readonly AskTeamOption[]; context?: string }
  | { type: "update_plan"; steps: readonly { content: string; status: string }[] }
  | {
      type: "open_pull_request";
      title: string;
      body: string;
      remaining?: readonly { title: string; scope: string }[];
    }
  | { type: "post_update"; text: string }
  | { type: "host_tool"; name: string; arguments: Record<string, unknown> }
  | { type: "reply"; text: string }
  | { type: "start_work"; plan: string }
  | {
      type: "publish_artifact";
      path: string;
      displayName?: string;
      mimeType?: string;
      attachToIssue?: boolean;
      checkId?: string;
    }
  | { type: "closeout_stop"; scriptPath: string }
  | { type: "list_checks" }
  | { type: "run_check"; id: string; model?: string }
  | { type: "opencode_reply"; chunks: string[] }
  | { type: "crash" }
  | { type: "hang" }
  | { type: "auth_error" }
  | { type: "turn_error"; message: string; data?: Record<string, unknown>; code?: number }
  | {
      type: "end";
      usage?: Record<string, unknown>;
      updatesAfterResponse?: Record<string, unknown>[];
      stopReason?: "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled";
    };

export interface FakeScript {
  inspectRoute?: boolean;
  protocolVersion?: number;
  promptCapabilities?: { image?: boolean; embeddedContext?: boolean };
  sessionId?: string;
  model?: string | null;
  models?: string[];
  modelOptions?: Array<{ value: string; name: string; description?: string }>;
  modelError?: string;
  titleError?: string;
  confirmModel?: string;
  effort?: string;
  efforts?: string[];
  modelEfforts?: Record<string, string[]>;
  effortError?: string;
  confirmEffort?: string;
  fast?: "boolean" | "select";
  fastOn?: boolean;
  fastId?: "fast" | "fast-mode";
  fastModels?: string[];
  authMethods?: Array<Record<string, unknown>>;
  ignoreCancel?: boolean;
  hangInitialize?: boolean;
  loadSession?: boolean;
  loadFile?: string;
  loadError?: string;
  steps: FakeStep[];
  sessions?: FakeStep[][];
}

export interface FakeResult {
  route?: Record<string, string | boolean | undefined>;
  methods: string[];
  inference?: number;
  prompts?: unknown[];
  modelSelection?: unknown;
  sessionTitle?: unknown;
  effortSelection?: unknown;
  fastSelection?: unknown;
  argv?: string[];
  cwd?: string;
  sessionCwd?: string;
  authenticate?: unknown;
  openCodePaths?: Record<string, string | undefined>;
  temp?: (string | undefined)[];
  env?: {
    xaiApiKey: boolean;
    ghToken: boolean;
    githubToken: boolean;
    ghConfig?: {
      directory: string;
      directoryMode: number;
      hostsMode?: number;
      hosts?: unknown;
      config?: unknown;
    };
    sshAuthSock: boolean;
    aws: boolean;
    names: string[];
    openCodeConfig?: string;
  };
  mcpServers: Array<{
    name?: string;
    command?: string;
    args?: string[];
    env?: Array<{ name: string; value: string }>;
  }>;
  sessionMeta?: unknown;
  loaded?: unknown;
  loadedFile?: string;
  codexHome?: string;
  codexAuthPath?: string;
  initialAgentMode?: string;
  permissions: Array<{ toolCallId?: string; outcome: unknown }>;
  fs: Array<{ op: "read" | "write"; path: string; ok: boolean; error?: string; content?: string }>;
  terminals: Array<{
    command: string;
    ok: boolean;
    error?: string;
    output?: string;
    exitCode?: number | null;
  }>;
  askTeam?: { ok: boolean; text?: string; error?: string };
  closeouts?: string[];
  stopDecisions?: unknown[];
  plan?: { ok: boolean; text?: string; error?: string };
  pullRequest?: { ok: boolean; text?: string; error?: string };
  updates?: Array<{ ok: boolean; text?: string; error?: string }>;
  hostTools?: Array<{ name: string; ok: boolean; text?: string; error?: string }>;
  artifact?: { ok: boolean; text?: string; error?: string };
  tools?: string[];
}
