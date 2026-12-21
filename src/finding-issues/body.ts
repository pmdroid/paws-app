import { bugClass } from "../closeout";
import type { StatusReviewFinding } from "../dashboard";

const TITLE_LIMIT = 120;

export function findingIssueTitle(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= TITLE_LIMIT ? line : `${line.slice(0, TITLE_LIMIT - 1).trimEnd()}…`;
}

export function findingIssueDescription(input: {
  finding: Pick<StatusReviewFinding, "severity" | "location" | "explanation" | "evidence">;
  reviewId: string;
  headSha: string;
  repository: string;
  identifier: string;
  pageUrl: string;
}): string {
  const { finding } = input;
  return [
    `A pre-existing finding from Paws review of ${input.identifier}. The pull request did not change this code, so it did not block.`,
    [
      `- **Severity:** ${finding.severity}`,
      `- **Location:** ${codeSpan(finding.location)}`,
      `- **Class of bug:** ${codeSpan(bugClass(finding.explanation))}`,
      `- **Review:** ${codeSpan(input.reviewId)}`,
      `- **Found at:** ${codeSpan(input.headSha)} in ${codeSpan(input.repository)}`,
      `- **Paws issue:** [${input.identifier} in Paws](${input.pageUrl})`,
    ].join("\n"),
    "**Finding**",
    codeBlock(finding.explanation),
    ...(finding.evidence.trim() ? ["**Evidence**", codeBlock(finding.evidence)] : []),
  ].join("\n\n");
}

function codeSpan(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  const fence = "`".repeat(longestRun(line, "`") + 1);
  const pad = line.startsWith("`") || line.endsWith("`") ? " " : "";
  return `${fence}${pad}${line}${pad}${fence}`;
}

function codeBlock(text: string): string {
  const fence = "`".repeat(Math.max(3, longestRun(text, "`") + 1));
  return `${fence}text\n${text.replace(/\r\n?/g, "\n").trimEnd()}\n${fence}`;
}

function longestRun(text: string, char: string): number {
  let longest = 0;
  let run = 0;
  for (const value of text) {
    run = value === char ? run + 1 : 0;
    longest = Math.max(longest, run);
  }
  return longest;
}
