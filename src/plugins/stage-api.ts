import type { CloseoutFocus, Finding } from "../closeout-spec";
import type { IssueBrief } from "../core";
import type { JsonValue, PluginActions, PluginDefinition } from "./api";
import type { AgentEvidence, ApprovalItem } from "./extension-api";

export type EvidenceRef = Readonly<{ id: string; sha256: string }>;
export type EvidenceDraft = Readonly<{ displayName: string; source: Blob }>;
export type QuestionDraft = Readonly<{
  body: string;
  context?: string;
  options?: readonly (string | { label?: string; value: string })[];
}>;

declare const observation: unique symbol;
// Security: Keep the target with the host and use object identity to reject stale handles.
export type ObservationHandle = { readonly [observation]: true };
export type VerifierObservation = Readonly<{ findings: readonly Finding[] }>;

export type VerifyVerdict =
  | { kind: "pass"; evidence: readonly EvidenceRef[] }
  | { kind: "needs_approval"; question: string; show: readonly ApprovalItem[]; draw?: true }
  | { kind: "send_back"; findings: readonly Finding[]; evidence: readonly EvidenceRef[] }
  | { kind: "fail"; code: string }
  | { kind: "needs_input"; question: QuestionDraft }
  | { kind: "blocked"; reason: string };

export type VerifyInput = Readonly<{
  itemId: string;
  brief: Readonly<IssueBrief>;
  repository: string;
  branch: string;
  base: string;
  head: string;
  policyDigest: string;
  scenarioDigest: string;
  config: JsonValue;
  attemptId: string;
  round: number;
  handoff?: string;
  answer?: Readonly<{ questionId: string; text: string }>;
}>;

export type CheckResults = Readonly<{
  base: string;
  head: string;
  blocked?: string;
  rulecheck?: import("./rulecheck-api").RulecheckReceipt;
  items: readonly Readonly<{ id: string; kind: string; state: string; message: string }>[];
}>;

/* Invariant: Plain data that core read for this turn. The stage writes the prompt from it. */
export type ImplementTask = Readonly<{
  identifier: string;
  title: string;
  handoff?: string;
  brief?: string;
  hiddenPaths?: readonly string[];
  continuesBranch?: string;
  closeoutFocus?: CloseoutFocus;
  conflictRun?: readonly string[];
  ciFailed?: readonly string[];
  arrived?: string;
  pullRequestTemplate?: string;
}>;

export type ImplementerTurn =
  | Readonly<{ ended: "finished" }>
  | Readonly<{ ended: "asked"; question: QuestionDraft }>
  | Readonly<{ ended: "stopped"; code: string }>;

export type CandidateSide = "head" | "base";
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
  on: CandidateSide;
}>;
export type ToolResult = Readonly<{
  exitCode: number;
  stdout: string;
  stderr: string;
  files: readonly Readonly<{ path: string; source: Blob }>[];
}>;
export type VisitPagesRequest = Readonly<{
  handle: ObservationHandle;
  paths: readonly string[];
  script: string;
  viewport: Readonly<{ width: number; height: number }>;
  colorScheme?: "light" | "dark";
  fixedTime?: string;
  disableAnimations?: boolean;
  ignoreSelectors?: readonly string[];
}>;
export type PageObservation = Readonly<{
  path: string;
  status: number;
  result: JsonValue;
  screenshot: Blob;
  /* Why: Name and version, so a report says what measured the page. */
  browser: string;
}>;

export interface VerifyContext {
  readTask(): Promise<ImplementTask>;
  /* Invariant: One turn of the configured implementer on the work item's own branch. Only the built-in implement stage gets it. */
  runImplementer(prompt: string): Promise<ImplementerTurn>;
  readCheckResults(): Promise<CheckResults | undefined>;
  runChecks(): Promise<CheckResults>;
  /* Invariant: One turn of the configured reviewer on a read-only checkout. Only the built-in review stage gets it. */
  runReviewer(): Promise<Readonly<{ findings: readonly Finding[] }>>;
  launchTrustedCandidate(on?: CandidateSide): Promise<ObservationHandle>;
  runTool(request: ToolRequest): Promise<ToolResult>;
  visitPages(request: VisitPagesRequest): Promise<readonly PageObservation[]>;
  runIndependentVerifier(handle: ObservationHandle): Promise<VerifierObservation>;
  compareScreenshots(
    before: Blob,
    after: Blob,
  ): Promise<Readonly<{ same: boolean; changed: number; total: number; difference?: Blob }> | null>;
  storeEvidence(artifact: EvidenceDraft): Promise<EvidenceRef>;
  reportProgress(note: string): Promise<void>;
  readAgentEvidence(checkId: string): Promise<AgentEvidence>;
}

export type StageNeed = keyof VerifyContext;
export type StagePlugin<N extends StageNeed> = {
  readonly definition: PluginDefinition & { kind: "stage"; needs: readonly N[] };
  readonly phase: "work" | "verify";
  /* Invariant: Core refuses the stage when its agent uses the same model as one of these. */
  readonly independentOf?: readonly "implementer"[];
  run(input: VerifyInput, context: Pick<VerifyContext, N>): Promise<VerifyVerdict>;
} & Partial<PluginActions>;
