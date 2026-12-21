import type { WorkItemLinearProject } from "../db";
import type { LinearSchedulingMetadata } from "../linear";

export function snapshotProject(
  issue: LinearSchedulingMetadata,
): WorkItemLinearProject | null | undefined {
  if (issue.projectId === undefined) return undefined;
  if (issue.projectId === null) return null;
  return { id: issue.projectId, name: issue.projectName ?? null };
}
