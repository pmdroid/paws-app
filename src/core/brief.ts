/**
 * The issue a brief describes. `source` names the issue system it came from (`"linear"` today) and is
 * `null` for work that has no source, which Paws started on its own.
 */
export type IssueBrief = {
  source: string | null;
  issueId: string;
  identifier: string;
  title: string;
  description: string | null;
  acceptanceCriteria: string | null;
};

export type WorkBrief = {
  issue: IssueBrief;
  epic: IssueBrief | null;
  issueVmIntake?: true;
};
