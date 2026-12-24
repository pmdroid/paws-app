import type { Finding } from "../closeout-spec";

export type SourceKind = "review_thread" | "pull_comment" | "closeout_finding" | "doc";

/** Something the team already wrote down, with a link back to it. */
export type Source = {
  /** `S1`, `S2`, … in collection order. The distill turn cites sources by this id. */
  id: string;
  kind: SourceKind;
  /** Where a person reads it. A doc's link names the commit it was read at. */
  url: string;
  /** One line that says what the source is, for the prompt and the output. */
  title: string;
  text: string;
  /** The pull request the comment is on. */
  pull?: number;
  /** A doc's path in the repository. */
  path?: string;
};

/** A Closeout review finding stored for one of the repository's tasks. */
export type StoredFinding = {
  task: string;
  /** The Closeout review check id. */
  check: string;
  head: string;
  finding: Finding;
};

/** A commit or pull request a source says broke the rule. */
export type BreakRef = { commit: string } | { pull: number };

/** Where a candidate came from: the source, the line a doc cites and the words it used. */
export type CandidateLink = {
  source: string;
  kind: SourceKind;
  url: string;
  quote: string;
};

export type Candidate = {
  id: string;
  /** One sentence. It becomes the rule's `summary`. */
  summary: string;
  sources: CandidateLink[];
  /** Whether a script can decide it from the base and the candidate. */
  decidable: boolean;
  /** Why a script cannot decide it, when it cannot. */
  reason?: string;
  breaks: BreakRef[];
};
