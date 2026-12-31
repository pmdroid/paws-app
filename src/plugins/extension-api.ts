import type { JsonValue } from "./api";

export type Side = "base" | "head";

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
}

export type CheckNeed = keyof CheckParts;

/* Security: Titles, questions and texts are shown as plain text. A check can't bring its own markup or links. */
export type ApprovalItem =
  | { kind: "image" | "video"; title: string; file: FileRef }
  | { kind: "compare"; title: string; before: FileRef; after: FileRef; difference?: FileRef }
  | { kind: "text"; title: string; text: string }
  /* Security: Paws fills in the address of the work's own preview. A check never names one. */
  | { kind: "preview"; title: string };

export type Verdict =
  | { kind: "pass"; evidence: readonly FileRef[] }
  /* Invariant: The pull request waits until a person approves exactly this list. */
  | { kind: "needs_approval"; question: string; show: readonly ApprovalItem[]; draw?: true }
  | { kind: "send_back"; findings: readonly CheckFinding[]; evidence: readonly FileRef[] }
  | { kind: "blocked"; reason: string };

export type CheckExtension<N extends readonly CheckNeed[] = readonly CheckNeed[]> = Readonly<{
  definition: Readonly<{
    kind: "extension";
    name: string;
    apiVersion: 1;
    implementationVersion: string;
    needs: N;
    configSchema: boolean | Readonly<Record<string, JsonValue>>;
  }>;
  check: Readonly<{
    /* Invariant: `paws` holds the declared needs and nothing else, besides the signal that says when the work is cancelled. */
    run(
      paws: Readonly<Pick<CheckParts, N[number]> & { signal: AbortSignal }>,
      input: CheckInput,
    ): Promise<Verdict>;
  }>;
}>;
