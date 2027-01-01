/* Invariant: The words of `src/item-phase`, which no page may load because it reads the database. The type check compares them. */
export const MEANINGS = [
  "not_started",
  "waiting",
  "working",
  "person",
  "paused",
  "failed",
  "done",
  "cancelled",
  "unknown",
] as const;
export type Means = (typeof MEANINGS)[number];
export const STATUS_WHO = ["you", "starter", "team", "admin", "outside"] as const;
export const STATUS_OUTCOMES = ["merged", "completed", "cancelled", "failed"] as const;
export const ROUND_CAUSES = [
  "findings",
  "ci",
  "review",
  "conflict",
  "suggested",
  "follow_up",
] as const;
export const ROUND_OUTCOMES = ["fixed", "not_fixed", "asked", "abandoned"] as const;

/* Invariant: `line` and `means` are shown and never read to decide something. */
type StatusLine = {
  means: Means;
  code: string;
  line: string;
  facts: Record<string, string | number>;
  who: { kind: (typeof STATUS_WHO)[number]; name: string | null } | null;
  /* Security: Null when this person may not press it. The server asks again at the press. */
  act: { kind: string; label: string; href: string } | null;
  since: string | null;
  until: string | null;
  lastSignalAt: string | null;
};
export type WorkStatusStep = StatusLine & {
  id: string;
  title: string;
  plugin: string | null;
  optional: boolean;
  /* Invariant: The step ran before and runs again after a fix. */
  again: boolean;
  tries: { round: number; most: number | null } | null;
  asks: boolean;
  silent: boolean;
};
export type WorkStatusRound = {
  cause: (typeof ROUND_CAUSES)[number];
  round: number;
  most: number | null;
  outcome: (typeof ROUND_OUTCOMES)[number] | null;
};
/* Invariant: The one status of a piece of work or of a run. Every page shows it and no page words its own. */
export type WorkStatus = StatusLine & {
  /* Invariant: How the work ended. `merged` stays while a later step still runs or failed. */
  outcome: (typeof STATUS_OUTCOMES)[number] | null;
  /* Invariant: The step that the line speaks of. */
  step: { run: string | null; id: string; title: string; plugin: string | null } | null;
  silent: number;
};
/* Invariant: What only the page of one piece of work or one run shows. Empty for a person who may not see the run. */
export type WorkStatusParts = {
  detail: string | null;
  steps: WorkStatusStep[];
  rounds: WorkStatusRound[];
};
