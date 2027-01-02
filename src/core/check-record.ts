import type { CloseoutOutcome } from "./closeout-result";
import type { CloseoutItemState } from "./closeout-states";

export type CheckEntry = {
  id: string;
  name: string;
  kind: string;
  result: "passed" | "failed" | "waived" | "not_needed";
  note: string;
  output?: string | undefined;
  ci?: { run: string | null; jobs: number } | undefined;
  waiver?:
    | {
        by: string;
        reason: string;
        at: number;
        questionId: string;
        policyDigest: string;
        state: CloseoutItemState;
        attempt?: number | undefined;
      }
    | undefined;
  skippedBy?: { profile: string; route: string } | undefined;
  findings?: { ruleId: string; path: string; line: number; remediation: string }[] | undefined;
  findingsOmitted?: number | undefined;
};

/* Invariant: What the checks of one commit found. Code reads this and never the summary, which is only for people. */
export type CheckRecord = {
  commit: string;
  base: string;
  result: CloseoutOutcome;
  message?: string | undefined;
  notes: string[];
  checks: CheckEntry[];
};
