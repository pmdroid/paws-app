export type MissingObjects = { commit: string; objects: string[] };

export function missingObjectsHandoff(base: string): string {
  return `Your branch carries commits whose files this runner can't read. Squash your work into one commit on top of \`${base.slice(0, 7)}\` (\`git reset --soft ${base} && git commit\`) and finish again.`;
}

export function missingObjectsFailure(
  missing: MissingObjects,
  errorMessage: string | undefined,
): string {
  const named = `Commit ${missing.commit} needs objects this runner can't read: ${missing.objects.join(", ")}.`;
  return errorMessage ? `${errorMessage}\n\n${named}` : named;
}
