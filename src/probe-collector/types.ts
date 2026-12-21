import type { RunAgentOptions, RunAgentResult } from "../acp";
import type { Finding, RuleOnFail, Severity } from "../closeout-spec";

export type AgentTurn = (options: RunAgentOptions & { probe?: string }) => Promise<RunAgentResult>;

export type SourceKind = "review_thread" | "pull_comment" | "closeout_finding" | "doc";

export type Source = {
  id: string;
  kind: SourceKind;
  url: string;
  title: string;
  text: string;
  pull?: number;
  path?: string;
};

export type StoredFinding = {
  task: string;
  check: string;
  head: string;
  finding: Finding;
};

export type BreakRef = { commit: string } | { pull: number };

export type CandidateLink = {
  source: string;
  kind: SourceKind;
  url: string;
  quote: string;
};

export type Candidate = {
  id: string;
  summary: string;
  sources: CandidateLink[];
  decidable: boolean;
  reason?: string;
  breaks: BreakRef[];
};

export type ProposedEntry = {
  exec?: string[];
  paths?: string[];
  failOn: Severity;
  onFail?: RuleOnFail;
};

export type ProbeRun = {
  passed: boolean;
  output: string;
};

export type BreakCheck = {
  ref: BreakRef;
  commit: string | null;
  run: ProbeRun | null;
  note?: string;
};

export type CheckStatus = "checked" | "misses_bug" | "fails_on_main" | "unverified";

export type ProbeCheck = {
  main: ProbeRun;
  breaks: BreakCheck[];
  status: CheckStatus;
};

export type ProposedRule = {
  candidate: Candidate;
  entry: ProposedEntry;
  probe: string;
  bytes: Uint8Array;
  check: ProbeCheck;
};

export type SkippedCandidate = { candidate: Candidate; reason: string };
