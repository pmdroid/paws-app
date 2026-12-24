export type WorkItemProject = { id: string; name: string | null };

export const MAX_WORK_ITEM_LABELS = 100;
export const MAX_WORK_ITEM_LABEL_LENGTH = 200;
export const MAX_WORK_ITEM_PROJECT_LENGTH = 200;

/* Invariant: The label that holds a blocked item until a runner release ships the blocker's merge. */
export const RUNNER_RELEASE_LABEL = "needs runner release";
/* Invariant: The label that holds a blocked item until the blocker's merge is deployed. */
export const DEPLOY_LABEL = "needs deploy";

/* Why: A trimmed project, or null when it has no id. A name that is blank or missing stays null, so a reader can show the id instead. */
export function workItemProject(
  project: { id?: string | null; name?: string | null } | null | undefined,
): WorkItemProject | null {
  const id = project?.id?.trim() || null;
  if (id === null) return null;
  return { id, name: project?.name?.trim() || null };
}

export function workItemLabels(labels: readonly unknown[] | null | undefined): string[] {
  const kept: string[] = [];
  const seen = new Set<string>();
  for (const label of labels ?? []) {
    if (typeof label !== "string") continue;
    const name = label.trim();
    const key = name.toLowerCase();
    if (!name || seen.has(key)) continue;
    seen.add(key);
    kept.push(name);
  }
  return kept;
}

export function workItemSourceRef(
  ref: { id: string; name: string | null } | null | undefined,
): WorkItemProject | null {
  const kept = workItemProject(ref);
  if (kept === null || kept.id.length > MAX_WORK_ITEM_PROJECT_LENGTH) return null;
  return { id: kept.id, name: kept.name?.slice(0, MAX_WORK_ITEM_PROJECT_LENGTH) ?? null };
}

export function workItemSourceLabels(labels: readonly unknown[] | null | undefined): string[] {
  return workItemLabels(labels)
    .filter((label) => label.length <= MAX_WORK_ITEM_LABEL_LENGTH)
    .slice(0, MAX_WORK_ITEM_LABELS);
}

/* Invariant: Why a project or labels that a person typed cannot be kept, or null when they can. Values a source fills are kept as they come. */
export function workItemScopeProblem(input: {
  project?: { id?: string | null; name?: string | null } | null;
  labels?: readonly unknown[] | null;
}): string | null {
  const project = workItemProject(input.project);
  if (input.project?.name?.trim() && project === null) return "A project name needs a project id";
  if (project && project.id.length > MAX_WORK_ITEM_PROJECT_LENGTH)
    return `A project id is at most ${MAX_WORK_ITEM_PROJECT_LENGTH} characters`;
  if (project?.name && project.name.length > MAX_WORK_ITEM_PROJECT_LENGTH)
    return `A project name is at most ${MAX_WORK_ITEM_PROJECT_LENGTH} characters`;
  if (input.labels?.some((label) => typeof label !== "string")) return "Labels must be text";
  const labels = workItemLabels(input.labels);
  if (labels.length > MAX_WORK_ITEM_LABELS)
    return `A work item keeps at most ${MAX_WORK_ITEM_LABELS} labels`;
  if (labels.some((label) => label.length > MAX_WORK_ITEM_LABEL_LENGTH))
    return `A label is at most ${MAX_WORK_ITEM_LABEL_LENGTH} characters`;
  return null;
}

export function hasWorkItemLabel(labels: readonly string[], name: string): boolean {
  const wanted = name.trim().toLowerCase();
  return labels.some((label) => label.trim().toLowerCase() === wanted);
}

const REPOSITORY_NAME = /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i;
const REPOSITORY_MENTION = /\[repo=([a-z0-9_.-]+\/[a-z0-9_.-]+)\]/gi;

export function isRepositoryName(name: string): boolean {
  return REPOSITORY_NAME.test(name);
}

export function repositoryMentions(text: string): string[] {
  return [...text.matchAll(REPOSITORY_MENTION)].map((match) => match[1]!);
}

export type BlockerHold = "runner_release" | "deploy";

export function blockerLabelHold(labels: readonly string[]): BlockerHold | null {
  if (hasWorkItemLabel(labels, RUNNER_RELEASE_LABEL)) return "runner_release";
  if (hasWorkItemLabel(labels, DEPLOY_LABEL)) return "deploy";
  return null;
}
