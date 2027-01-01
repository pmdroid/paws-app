const OUTCOMES = {
  accepted: true,
  exhausted: true,
  blocked: true,
  invalid: true,
  fix_failed: true,
} as const;

export type CloseoutOutcome = keyof typeof OUTCOMES;
export type CloseoutResultCheck = Readonly<{
  id: string;
  kind: string;
  state: string;
  message: string;
}>;

/* Invariant: What a Closeout decided, with its numbers. Code and pages read this and never the summary beside it, which is only for people. */
export type CloseoutResult = Readonly<{
  outcome: CloseoutOutcome;
  base: string;
  head: string;
  fixAttempts: number;
  evaluations: number;
  checks: readonly CloseoutResultCheck[];
}>;

/* Why: A merge from before the results has none. It counts as accepted, as every merge is. */
export function closeoutResult(saved: unknown): CloseoutResult | null {
  const outcome =
    typeof saved === "object" && saved !== null && "outcome" in saved ? saved.outcome : null;
  return typeof outcome === "string" && Object.hasOwn(OUTCOMES, outcome)
    ? (saved as CloseoutResult)
    : null;
}
