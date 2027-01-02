import { CommitAttributionRejected, identityViolationText, type CommitAttribution } from "../core";

const ATTRIBUTION_HANDOFF = "Paws could not publish your last turn because a commit's attribution";

/* Invariant: Marks a turn that started again because of its commits' attribution, so it happens once in a row. */
export const ATTRIBUTION_RETURN = "attribution";

const short = (sha: string) => sha.slice(0, 12);

export function attributionReturnHandoff(
  attribution: CommitAttribution | undefined,
  errorMessage: string | undefined,
): string | null {
  if (attribution?.kind !== "coauthor") return null;
  return `${ATTRIBUTION_HANDOFF} does not match the run's policy:\n\n${errorMessage ?? ""}\n\nEvery new commit must carry exactly the Co-authored-by trailers named in your instructions, and no others. Amend or recreate the commits that don't, without changing their content; if your checkout no longer has your last changes, make them again. Then run the checks again.`;
}

export function mainMergeHandoff(onMain: readonly string[]): string {
  return `${ATTRIBUTION_HANDOFF} check ran against an older main. ${onMain.map(short).join(", ")} ${onMain.length === 1 ? "is" : "are"} on main now, so ${onMain.length === 1 ? "it counts" : "they count"} as main's history, not your work. If your checkout no longer has your last changes, make them again. Then run the checks again.`;
}

export function attributionRejectionLines(
  error: unknown,
  itemId: string,
  runId: string | null | undefined,
): string[] {
  if (!(error instanceof CommitAttributionRejected) || error.attribution.kind !== "author")
    return [];
  // Why: A runner sends only the commits, without the addresses of their authors.
  const rejected = error.identities.length
    ? error.identities.map(identityViolationText)
    : error.attribution.commits.map((sha) => `commit=${short(sha)}`);
  return rejected.map(
    (commit) => `commit_attribution_rejected item=${itemId} run=${runId ?? "none"} ${commit}`,
  );
}

export const FOREIGN_COMMITS_REASON = "foreign_commits";
export const KEEP_FOREIGN_COMMITS = "Keep their commits";
export const RESET_FOREIGN_COMMITS = "Reset to Paws's head";
export const FOREIGN_COMMITS_OPTIONS = [KEEP_FOREIGN_COMMITS, RESET_FOREIGN_COMMITS];

export function foreignCommitsQuestion(branch: string, rejected: CommitAttributionRejected) {
  const commits = rejected.identities.map((commit) => `- \`${identityViolationText(commit)}\``);
  return `Someone else committed to \`${branch}\`; keep their commit or reset to Paws's head?\n\n${commits.join("\n")}\n\nPaws accepts commits from workspace members with a linked GitHub account, and GitHub's own commits on their behalf. These commits aren't from one, so Paws won't verify the branch until you decide.`;
}
