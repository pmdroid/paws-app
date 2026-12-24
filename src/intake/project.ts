import type { WorkItemProject } from "../core";
import type { LinearSchedulingMetadata } from "../linear";

export function snapshotProject(
  issue: LinearSchedulingMetadata,
): WorkItemProject | null | undefined {
  if (issue.projectId === undefined) return undefined;
  if (issue.projectId === null) return null;
  return { id: issue.projectId, name: issue.projectName ?? null };
}

export function snapshotLabels(issue: LinearSchedulingMetadata): string[] | undefined {
  return issue.labels === undefined ? undefined : [...issue.labels];
}
