import type {
  IssueWebhookRequest,
  JsonValue,
  PluginDefinition,
  PluginSettingsDeclaration,
} from "./api";
import type {
  EventMeta,
  ExtensionEventName,
  ExtensionEvents,
  ExtensionHost,
  Handled,
  SkillFiles,
  ToolAnswer,
  ToolCall,
  WorkParts,
} from "./extension-parts";
import type { AgentToolCall, AgentToolDefinition, ExtensionCheck } from "./extensions";
import type { ExtensionHelper } from "./helper";
import type { PluginMember } from "./member";
import type { ExtensionPage } from "./page";
import type { Collection } from "./store";
import type { Need, WorkflowKit } from "./workflow-parts";

export type Side = "base" | "head";

export type StageToolDownload = Readonly<{ url: string; sha256: string; archiveMember?: string }>;
export type StageTool = Readonly<{
  name: string;
  version: string;
  downloads: Readonly<{ x64: StageToolDownload; arm64: StageToolDownload }>;
  trustedFiles?: readonly Readonly<{ path: string; content: string }>[];
  discardStderr?: boolean;
  outputJsonFields?: readonly Readonly<{ name: string; type: "string" | "integer" }>[];
  httpsHosts?: readonly string[];
  requiresFullHistory?: boolean;
  refuseCandidateFiles?: readonly string[];
}>;
export type ToolRequest = Readonly<{
  tool: string;
  args: readonly string[];
  on: Side;
}>;
export type ToolResult = Readonly<{
  exitCode: number;
  stdout: string;
  stderr: string;
  files: readonly Readonly<{ path: string; source: Blob }>[];
}>;

declare const site: unique symbol;
// Security: Paws knows a site by object identity, so a check can't make one up or keep one from another run.
export type Site = Readonly<{ [site]: true }>;

export type FileRef = Readonly<{ id: string; sha256: string }>;

export type CheckFinding = Readonly<{
  severity: "P0" | "P1" | "P2" | "P3";
  location: string;
  explanation: string;
  /* Invariant: Text for the person and the agent who read the finding. Files go into the verdict's `evidence`. */
  evidence: string;
}>;

export type CheckInput = Readonly<{
  itemId: string;
  checkId: string;
  attemptId: string;
  round: number;
  repository: string;
  base: string;
  head: string;
  config: JsonValue;
}>;

export type Visit = Readonly<{
  /* Security: Only paths that the check's options in the Closeout file name. */
  paths: readonly string[];
  script: string;
  viewport: Readonly<{ width: number; height: number }>;
  colorScheme?: "light" | "dark";
  /* Why: Pages that show the time look different on every visit. An ISO date and time that the page's clock stands at. */
  fixedTime?: string;
  disableAnimations?: boolean;
  /* Why: Parts of a page that always change. Pictures leave them out. */
  ignoreSelectors?: readonly string[];
}>;

export type Observation = Readonly<{
  path: string;
  status: number;
  result: JsonValue;
  screenshot: Blob;
  /* Why: Name and version, so a report says what measured the page. */
  browser: string;
}>;

export type PictureComparison = Readonly<{
  same: boolean;
  /* Why: Pixels, so a check can say how much of the picture changed. */
  changed: number;
  total: number;
  difference?: Blob;
}>;

export type AgentFile = FileRef & Readonly<{ name: string; mediaType: string }>;

/* Invariant: What an evidence check of the same work holds for this commit, in the order that the agent recorded it. */
export type AgentEvidence =
  | Readonly<{ state: "skipped" }>
  | Readonly<{ state: "unavailable"; reason: string }>
  | Readonly<{ state: "ready"; files: readonly AgentFile[] }>;

/* Invariant: `path` matches the check's own `paths` in the Closeout file. A renamed file is one removed and one added path. */
export type FileChange = Readonly<{ path: string; change: "added" | "changed" | "removed" }>;

/* Invariant: How one review that the check runs after ended for this commit. `findings` holds the severity of everything on its list. Null means that there is no list, which never means that nothing was found. */
export type ReviewOutcome = Readonly<{
  id: string;
  state: "passed" | "skipped" | "not_passed";
  /* Why: The review read an earlier commit, not this one. */
  carried: boolean;
  findings: readonly ("P0" | "P1" | "P2" | "P3")[] | null;
}>;

export interface CheckParts {
  browser: {
    open(side: Side): Promise<Site>;
    visit(site: Site, request: Visit): Promise<readonly Observation[]>;
  };
  evidence: { store(displayName: string, source: Blob): Promise<FileRef> };
  /* Invariant: Null when the pictures can't be compared. A check must not take that for no change. */
  compare: { pictures(before: Blob, after: Blob): Promise<PictureComparison | null> };
  progress: { report(note: string): Promise<void> };
  agentEvidence: { read(checkId: string): Promise<AgentEvidence> };
  /* Invariant: With this need, an approval also counts for later commits, as long as the matched files are the same and have the same content. */
  changes: { matched(): Promise<readonly FileChange[]> };
  /* Security: Only the reviews listed under the check's `after`. */
  reviews: { results(): Promise<readonly ReviewOutcome[]> };
  /* Security: Runs only a program that the definition pins under `tools`, in a sandbox on the work's own VM. */
  programs: { run(request: ToolRequest): Promise<ToolResult> };
}

export type CheckNeed = keyof CheckParts;

/* Security: Titles, questions and texts are shown as plain text. A check can't bring its own markup or links. */
export type ApprovalItem =
  | { kind: "image" | "video"; title: string; file: FileRef }
  | { kind: "compare"; title: string; before: FileRef; after: FileRef; difference?: FileRef }
  /* Why: `once` marks a text that only explains this commit, such as how a review ended. An approval that counts for later commits holds without it. */
  | { kind: "text"; title: string; text: string; once?: true }
  /* Security: Paws fills in the address of the work's own preview. A check never names one. */
  | { kind: "preview"; title: string };

export type Verdict =
  | { kind: "pass"; evidence: readonly FileRef[] }
  /* Invariant: The pull request waits until a person approves exactly this list. */
  | { kind: "needs_approval"; question: string; show: readonly ApprovalItem[]; draw?: true }
  | { kind: "send_back"; findings: readonly CheckFinding[]; evidence: readonly FileRef[] }
  | { kind: "blocked"; reason: string };

/* Invariant: `Need` is what a step of a workflow may read. Only its steps get it. */
export type ExtensionNeed = CheckNeed | keyof WorkParts | Need | "tools.write" | "requests";

/* Invariant: Holds the declared needs and nothing else, besides the plugin's own settings and secrets. A check has its own parts. */
export type Paws<N extends readonly ExtensionNeed[] = readonly ExtensionNeed[]> = Readonly<
  ExtensionHost & Pick<WorkParts, N[number] & keyof WorkParts>
>;

export type ExtensionTool<N extends readonly ExtensionNeed[] = readonly ExtensionNeed[]> =
  Readonly<{
    description: string;
    /* Invariant: A JSON Schema for an object. */
    input: Readonly<Record<string, JsonValue>>;
    /* Security: Without this line the tool only reads. With it, an admin and the repository both have to allow it. */
    changes?: true;
    call(paws: Paws<N>, call: ToolCall): Promise<ToolAnswer>;
  }>;

/* Why: One entry of the plugin's list setting, such as one MCP server. */
export type ToolServer = Readonly<{ id: string; [key: string]: JsonValue }>;

/* Security: `paws` has the settings and the secret of this one server and of no other. */
export type ExtensionServers<N extends readonly ExtensionNeed[] = readonly ExtensionNeed[]> =
  Readonly<{
    /* Invariant: Called when an admin tests the server. Runs get the tools that this answered, until the next test. */
    catalog(paws: Paws<N>, server: ToolServer): Promise<readonly AgentToolDefinition[]>;
    call(paws: Paws<N>, server: ToolServer, call: AgentToolCall): Promise<ToolAnswer>;
  }>;

type Definition<N extends readonly ExtensionNeed[]> = Readonly<{
  kind: "extension";
  name: string;
  apiVersion: 1;
  implementationVersion: string;
  needs: N;
  settings?: PluginSettingsDeclaration;
  /* Security: The only sites that a link on the plugin's page may open. */
  hosts?: readonly string[];
  /* Security: The programs of a check that needs `programs`, each with its version, checksums and the sites it may reach. */
  tools?: readonly StageTool[];
  /* Why: The other plugins and settings that this one is useful with. Admins see them as a checklist on its page. */
  worksWith?: PluginDefinition["worksWith"];
  /* Security: Its part under `events` in a repository's paws.yaml. A repository only narrows there what the workspace allows. */
  repositoryEvent?: string;
}>;

type CheckPart<N extends readonly ExtensionNeed[]> = Readonly<{
  /* Invariant: `paws` holds the declared needs that a check may use and nothing else, besides the signal that says when the work is cancelled. */
  run(
    paws: Readonly<Pick<CheckParts, N[number] & CheckNeed> & { signal: AbortSignal }>,
    input: CheckInput,
  ): Promise<Verdict>;
}>;

/* Invariant: The message as it arrived. `body` holds the exact bytes, because a signature covers those. */
export type SignedRequest = IssueWebhookRequest;

/* Security: Paws tells the client to connect again and allow pause, resume and stop. Only Paws can ask a client for more access. */
export type NeedsControl = Readonly<{ needs: "control" }>;

/* Invariant: One plugin with at least one part. Paws runs every part it holds, and refuses a part that it doesn't know. */
export type Extension<N extends readonly ExtensionNeed[] = readonly ExtensionNeed[]> = Readonly<{
  /* Why: Only the options of a check are here. What an admin sets stands in `settings`. */
  definition: Definition<N> &
    Readonly<{ configSchema?: boolean | Readonly<Record<string, JsonValue>> }>;
  check?: CheckPart<N>;
  on?: {
    readonly [E in ExtensionEventName]?: (
      paws: Paws<N>,
      event: ExtensionEvents[E],
      meta: EventMeta,
    ) => Promise<Handled>;
  };
  agent?: Readonly<{
    tools?: Readonly<Record<string, ExtensionTool<N>>>;
    skills?: Readonly<Record<string, SkillFiles>>;
    /* Why: For a plugin whose tools come from the servers that an admin adds to its list setting. */
    servers?: ExtensionServers<N>;
  }>;
  data?: readonly Collection[];
  page?: ExtensionPage<N>;
  /* Why: Reads one row with the model of the background helpers and answers a question about it. */
  helper?: ExtensionHelper<N>;
  /* Security: Takes the messages that another service sends to the plugin's own address. Anyone can send one, so it checks the signature first and answers a wrong one with `verified: false`. `refused` tells a sender with a right signature why nothing starts. */
  request?: (
    paws: Paws<N>,
    message: SignedRequest,
  ) => Promise<Readonly<{ verified: boolean; refused?: string }>>;
  /* Security: Answers the requests that a member's own program sends to `/requests/<plugin name>`, after Paws checked its sign-in. The request has no token, cookie or address of the caller, and of the answer only the status, the content type and a JSON or event-stream body go out. */
  requests?: (
    paws: Paws<N> & Readonly<{ member: PluginMember }>,
    request: Request,
  ) => Promise<Response | NeedsControl>;
  /* Why: Triggers and steps for the files in `.paws/workflows/`. */
  workflows?: WorkflowKit;
  /* Why: The rows that Check on the plugin's page shows. It can only read. */
  health?: (paws: Paws<N>) => Promise<readonly ExtensionCheck[]>;
  /* Why: What the plugin can say today about work that came from its own report. It can only read. */
  details?: (paws: Paws<N>, key: string) => Promise<string | null>;
}>;

export type CheckExtension<N extends readonly ExtensionNeed[] = readonly ExtensionNeed[]> =
  Extension<N> &
    Readonly<{
      definition: Readonly<{ configSchema: boolean | Readonly<Record<string, JsonValue>> }>;
      check: CheckPart<N>;
    }>;
