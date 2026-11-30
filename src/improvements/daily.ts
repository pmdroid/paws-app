import { createHash } from "node:crypto";
import type { ReviewFindingRecord } from "../db";

export function dailyFindingKey(
  finding: Pick<ReviewFindingRecord, "id" | "repository" | "key">,
): string {
  const digest = createHash("sha256").update(finding.key).digest("hex");
  return `${finding.repository.toLowerCase()}#${finding.id}:${digest}`;
}
