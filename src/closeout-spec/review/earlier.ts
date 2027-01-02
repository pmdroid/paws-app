import type { EarlierFinding, EvidenceRecord, ReviewRecord } from "../types";

export const EARLIER_FINDINGS_LIMIT = 50;

const EXPLANATION_LIMIT = 400;

export function earlierFindings(
  records: readonly EvidenceRecord[],
  scope: { itemId: string; policyDigest: string; base: string; task?: string },
  order: (head: string) => number,
): EarlierFinding[] {
  const rounds = records
    .filter((record): record is ReviewRecord => record.recordType === "review")
    .filter(
      (record) =>
        record.itemId === scope.itemId &&
        record.policyDigest === scope.policyDigest &&
        (scope.task === undefined ? record.base === scope.base : record.task === scope.task),
    )
    .sort((left, right) => order(right.head) - order(left.head) || right.attempt - left.attempt);
  const seen = new Set<string>();
  const listed: EarlierFinding[] = [];
  rounds.forEach((record, index) => {
    for (const finding of record.findings) {
      const key = finding.location.trim();
      if (seen.has(key)) continue;
      seen.add(key);
      listed.push({
        severity: finding.severity,
        location: finding.location,
        explanation: clip(finding.explanation),
        head: record.head,
        status: index === 0 ? "open" : "fixed",
      });
    }
  });
  return listed.slice(0, EARLIER_FINDINGS_LIMIT);
}

export function renderEarlierFindings(earlier: readonly EarlierFinding[]): string[] {
  if (earlier.length === 0) return [];
  return [
    "# Earlier findings",
    "Earlier review rounds of this item reported these findings. An open finding was reported in the last round and the fixer has changed the code since. A fixed finding was not reported again in a later round.",
    "An earlier finding that a listed decision or the issue brief puts out of scope, or into another issue, is settled: do not report it again, even when the code still lacks it.",
    "When an earlier finding comes back in a new place, the design behind it is wrong: name that flaw, and report every place in the change where it fails, in this round. Don't report only the first.",
    "Do not report an earlier finding again unless the problem is still present at this head. When any other open finding is still present, report it again with its current path:line. Report new problems as usual.",
    ...earlier.map(
      (entry) =>
        `- ${entry.status}, ${entry.severity} at ${entry.location} (head ${entry.head.slice(0, 12)}): ${entry.explanation}`,
    ),
  ];
}

function clip(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= EXPLANATION_LIMIT ? flat : `${flat.slice(0, EXPLANATION_LIMIT - 1)}…`;
}
