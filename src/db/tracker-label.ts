import type { IssueRef, WorkBrief } from "../core";
import type { Q } from "./db";

type TrackedWork = { issue: Pick<IssueRef, "provider"> | null; brief?: WorkBrief | null };

/* Why: What people call the issue source of this work. Once its plugin is gone, the name saved with the work stays. Null for work with no issue, and when nobody named the source. */
export function trackerLabel(q: Pick<Q, "trackerLabels">, work: TrackedWork): string | null {
  if (work.issue === null) return null;
  return q.trackerLabels?.get(work.issue.provider) ?? work.brief?.issue.sourceName ?? null;
}

/* Why: For a text that names the source, so it always reads as a sentence. */
export const trackerName = (label: string | null | undefined): string => label ?? "the issue";
