export const CODE_NEEDS_REPOSITORY =
  "Paws changes code, so it needs a repository, and this Paws has none yet. Add a Git folder of this computer first.";

export const PROPOSED_PRIORITIES = ["high", "normal", "low"] as const;
export type ProposedPriority = (typeof PROPOSED_PRIORITIES)[number];
