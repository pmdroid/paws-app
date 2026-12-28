export type IssueBrief = {
  source: string | null;
  /* Why: What people call the source, kept for when its plugin is gone. */
  sourceName?: string;
  issueId: string;
  identifier: string;
  title: string;
  description: string | null;
  acceptanceCriteria: string | null;
};

export type WorkBrief = {
  issue: IssueBrief;
  epic: IssueBrief | null;

  closingLine?: string;
  issueVmIntake?: true;
};
