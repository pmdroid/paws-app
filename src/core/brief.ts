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
