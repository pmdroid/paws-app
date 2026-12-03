import type { DecisionDocument, GateResult, ReviewFindings } from "./types";

export function formatEvidenceSummary(
  result: Pick<
    GateResult,
    "outcome" | "taskId" | "base" | "head" | "fixAttempts" | "evaluations" | "exitCode" | "decision"
  > & {
    /** The Linear identifier, such as `PAS-367`. People read this; `taskId` stays the internal path id. */
    taskLabel?: string;
  },
): string {
  const lines = [
    `Closeout: ${result.outcome}`,
    `Task: ${result.taskLabel ?? result.taskId}`,
    `Base: ${result.base}`,
    `Head: ${result.head}`,
    `Fix attempts: ${result.fixAttempts}`,
    `Evaluations: ${result.evaluations}`,
    `Exit: ${result.exitCode ?? "none"}`,
  ];
  if (result.decision?.message) lines.push(`Message: ${result.decision.message}`);
  if (result.decision) {
    lines.push("Items:");
    if (result.decision.items.length === 0) lines.push("- (none)");
    for (const item of result.decision.items) {
      if (item.kind === "rulecheck") {
        lines.push(item.message);
        continue;
      }
      const attempt = item.attempt === undefined ? "" : ` attempt ${item.attempt}`;
      lines.push(`- ${item.id} (${item.kind}): ${item.state}${attempt} — ${item.message}`);
    }
  }
  return lines.join("\n");
}

export function formatFixFeedback(
  decision: DecisionDocument,
  reviewFindings: ReviewFindings[],
): string {
  const lines = [`Closeout ${decision.decision} at ${decision.head}.`];
  if (decision.message) lines.push(decision.message);
  for (const item of decision.items) {
    if (item.state === "passed" || item.state === "skipped") continue;
    lines.push(`- ${item.id} (${item.kind}): ${item.state} — ${item.message}`);
  }
  const findings = reviewFindingText(reviewFindings);
  if (findings) lines.push(findings);
  return lines.join("\n");
}

export function reviewFindingText(reviewFindings: readonly ReviewFindings[]): string {
  const { lines, omitted } = reviewFindingLines(reviewFindings);
  return [
    ...lines.map(({ itemId, line }) => `- review ${itemId} ${line}`),
    ...(omitted > 0 ? [`- ${omittedFindings(omitted)}`] : []),
  ].join("\n");
}

const FINDING_TEXT_LIMIT = 1000;
const FINDING_LINE_LIMIT = 20;

export function reviewFindingLines(reviewFindings: readonly ReviewFindings[]): {
  lines: Array<{ itemId: string; line: string }>;
  omitted: number;
} {
  const all = reviewFindings.flatMap((review) =>
    review.findings.map((finding) => {
      const old = review.preExisting?.includes(finding)
        ? " Pre-existing code the change did not edit: not required, does not block."
        : "";
      return {
        itemId: review.itemId,
        line: `${finding.severity} at ${finding.location}: ${clip(finding.explanation)} (${clip(finding.evidence)})${old}`,
      };
    }),
  );
  return {
    lines: all.slice(0, FINDING_LINE_LIMIT),
    omitted: Math.max(0, all.length - FINDING_LINE_LIMIT),
  };
}

export function omittedFindings(count: number): string {
  return `${count} more ${count === 1 ? "finding" : "findings"} not shown.`;
}

function clip(text: string): string {
  return text.length > FINDING_TEXT_LIMIT ? `${text.slice(0, FINDING_TEXT_LIMIT)}…` : text;
}
