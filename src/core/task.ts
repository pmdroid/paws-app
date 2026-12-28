export const CODE_NEEDS_REPOSITORY =
  "Paws changes code, so it needs a repository, and this Paws has none yet. Add a Git folder of this computer first.";

export const CODE_CHANGES_ONLY =
  "Paws only makes code changes now, and this was saved as a question, a plan or a file. Add new work that says what should change in the code.";

export const PROPOSED_PRIORITIES = ["high", "normal", "low"] as const;
export type ProposedPriority = (typeof PROPOSED_PRIORITIES)[number];
