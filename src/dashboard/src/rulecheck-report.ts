import type { StatusCheck } from "./contract";

export const RULECHECK_RESULT_LABEL = "Rulecheck";
export const RULECHECK_RESULT_ID = "paws:rulecheck";

type RulecheckResult = {
  mode: "shadow" | "enforce";
  outcome: "clean" | "findings" | "unjudged";
  findings: { ruleId: string; path: string; line: number; remediation: string }[];
  findingsOmitted?: number;
  baselineAllowed?: true;
  reason?: string;
};

export function rulecheckCheck(result: RulecheckResult): StatusCheck {
  const count = result.findings.length + (result.findingsOmitted ?? 0);
  const summary =
    result.outcome === "unjudged"
      ? "Not evaluated"
      : `${count} ${count === 1 ? "finding" : "findings"}`;
  return {
    id: RULECHECK_RESULT_ID,
    kind: "command",
    state:
      result.mode === "shadow" || result.outcome === "clean" || result.baselineAllowed
        ? "passed"
        : result.outcome === "findings"
          ? "failed"
          : "blocked",
    command: "",
    detail:
      result.mode === "enforce" && result.baselineAllowed
        ? `${summary} allowed by new baseline entries (high-risk approval before merge)`
        : `${summary} (${result.mode})`,
    stdout: JSON.stringify(result),
  };
}
