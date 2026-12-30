export type PointAnswer = {
  id: string;
  verdict: "met" | "missing" | "unclear" | "settled";
  reason: string;
  proof?: string;
};

export type IssueMatch = {
  hash: string;
  points: PointAnswer[];
  notAskedFor: { location: string; what: string }[];
  notChecked: number;
};

export type AcceptanceJudgement = {
  hash: string;
  points: readonly { id: string; text: string; settled: boolean }[];
};
export type ReviewedMatch = IssueMatch & { block: boolean };
