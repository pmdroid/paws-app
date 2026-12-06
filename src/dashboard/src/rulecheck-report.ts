import type { StatusCheck } from "./contract";

export const RULECHECK_RESULT_ID = "paws:rulecheck";

type RulecheckResult = {
  mode: "shadow" | "enforce";
  outcome: "clean" | "findings" | "unjudged";
  findings: { ruleId: string; path: string; line: number; remediation: string }[];
  findingsOmitted?: number;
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
      result.mode === "shadow" || result.outcome === "clean"
        ? "passed"
        : result.outcome === "findings"
          ? "failed"
          : "blocked",
    command: "",
    detail: `${summary} (${result.mode})`,
    stdout: JSON.stringify(result),
  };
}
