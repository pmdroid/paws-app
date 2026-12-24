import type { Finding } from "../closeout-spec";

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
