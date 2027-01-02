/* Invariant: The steps that one piece of work goes through, and back. Steps of other kinds can stand between them. */
export const WORK_STEPS = ["implement", "closeout", "pull_request", "merge"] as const;
export type WorkStep = (typeof WORK_STEPS)[number];

export const WORK_LIVES = ["open", "waiting", "done", "cancelled"] as const;
export type WorkLife = (typeof WORK_LIVES)[number];

/* Invariant: What work waits for from a person. */
export const WAITS_FOR = ["start", "answer", "resume", "retry"] as const;
/* Invariant: Why work waits for a person, or how it ended. */
export const WORK_REASONS = [...WAITS_FOR, "merged", "finished"] as const;

/* Invariant: What Paws says about work to other programs. */
export type Said = Readonly<{
  state: WorkLife;
  reason: (typeof WORK_REASONS)[number] | null;
  step: WorkStep | null;
}>;
