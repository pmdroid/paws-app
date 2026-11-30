import { createHash } from "node:crypto";
import {
  listImprovementProposalsSteps,
  reviewFindingsByIdsSteps,
  type ImprovementProposal,
  type Q,
  type ReviewFindingRecord,
  type Steps,
} from "../db";

export function dailyFindingKey(
  finding: Pick<ReviewFindingRecord, "id" | "repository" | "key">,
): string {
  const digest = createHash("sha256").update(finding.key).digest("hex");
  return `${finding.repository.toLowerCase()}#${finding.id}:${digest}`;
}

function findingKeys(proposals: readonly ImprovementProposal[]) {
  const keys = new Set(
    proposals.filter((p) => p.source.kind === "daily_finding").map((p) => p.source.key),
  );
  return { keys, ids: [...keys].map((key) => Number(/#(\d+):/.exec(key)?.[1] ?? 0)) };
}

function ownFindings(keys: ReadonlySet<string>, findings: ReviewFindingRecord[]) {
  return findings
    .filter((finding) => keys.has(dailyFindingKey(finding)))
    .sort((a, b) => a.id - b.id);
}

export function* improvementFindingsSteps(
  q: Q,
  improvementId: string,
): Steps<ReviewFindingRecord[]> {
  const { keys, ids } = findingKeys(yield* listImprovementProposalsSteps(q, improvementId));
  return ownFindings(keys, yield* reviewFindingsByIdsSteps(q, ids));
}
