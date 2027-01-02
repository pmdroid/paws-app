import { taskReviewRecords } from "../closeout";
import { findingKey } from "../closeout-spec";
import { listCloseoutProgressSteps, type Db } from "../db";
import type { RepeatedFindings } from "../plugins";
import { meets } from "./open-findings";

const FILE_LIMIT = 5;
const FINDING_LIMIT = 10;
const EXPLANATION_LIMIT = 400;

export async function repeatedFindings(
  store: Db,
  itemId: string,
  taskId: string,
  pawsRoot: string,
): Promise<RepeatedFindings[]> {
  const runs = await store.run((q) => listCloseoutProgressSteps(q, [itemId]));
  // Why: Once Closeout accepted the work, the old findings are fixed and would mislead a later turn.
  if (runs.length === 0 || runs.at(-1)!.decision === "accepted") return [];
  const records = await taskReviewRecords(taskId, pawsRoot);
  const files = new Map<string, { heads: Set<string>; findings: RepeatedFindings["findings"] }>();
  for (const run of runs.toSorted((left, right) => right.startedAt - left.startedAt))
    for (const step of run.steps) {
      const { failOn } = step;
      if (step.kind !== "review" || !failOn) continue;
      const record = records.find(
        (entry) =>
          entry.itemId === step.id &&
          entry.attempt === step.attempt &&
          entry.head === run.head &&
          entry.base === run.base &&
          entry.policyDigest === run.policyDigest,
      );
      if (!record || record.carried) continue;
      record.findings.forEach(({ severity, location, explanation }, index) => {
        if (!meets(severity, failOn) || step.preExisting?.includes(index)) return;
        const path = findingKey(location);
        const file = files.get(path) ?? { heads: new Set(), findings: [] };
        files.set(path, file);
        file.heads.add(run.head);
        file.findings = [
          ...file.findings,
          { severity, location: oneLine(location), explanation: clip(explanation) },
        ];
      });
    }
  return [...files]
    .filter(([, file]) => file.heads.size >= 2)
    .toSorted(([, left], [, right]) => right.heads.size - left.heads.size)
    .slice(0, FILE_LIMIT)
    .map(([path, file]) => ({
      path: oneLine(path),
      findings: file.findings.slice(0, FINDING_LIMIT),
    }));
}

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

const clip = (text: string): string => [...oneLine(text)].slice(0, EXPLANATION_LIMIT).join("");
