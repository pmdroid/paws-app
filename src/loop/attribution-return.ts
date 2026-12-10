import { COAUTHOR_REJECTION, IDENTITY_REJECTION } from "../core";

const ATTRIBUTION_HANDOFF = "Paws could not publish your last turn because a commit's attribution";

export function attributionReturnHandoff(
  errorMessage: string | undefined,
  handoff: string | undefined,
): string | null {
  const at = errorMessage?.indexOf(COAUTHOR_REJECTION) ?? -1;
  if (at < 0 || handoff?.startsWith(ATTRIBUTION_HANDOFF)) return null;
  return `${ATTRIBUTION_HANDOFF} does not match the run's policy:\n\n${errorMessage!.slice(at)}\n\nEvery new commit must carry exactly the Co-authored-by trailers named in your instructions, and no others. Amend or recreate the commits that don't, without changing their content; if your checkout no longer has your last changes, make them again. Then run the checks again.`;
}

export function identityRejectedCommits(
  errorMessage: string | undefined,
  handoff: string | undefined,
): string[] {
  if (!errorMessage?.includes(IDENTITY_REJECTION) || handoff?.startsWith(ATTRIBUTION_HANDOFF))
    return [];
  return [...errorMessage.matchAll(/commit=([a-f0-9]{7,40}) /g)].map((match) => match[1]!);
}

export function mainMergeHandoff(onMain: readonly string[]): string {
  return `${ATTRIBUTION_HANDOFF} check ran against an older main. ${onMain.join(", ")} ${onMain.length === 1 ? "is" : "are"} on main now, so ${onMain.length === 1 ? "it counts" : "they count"} as main's history, not your work. If your checkout no longer has your last changes, make them again. Then run the checks again.`;
}

const REJECTED_COMMIT = /commit=\S+ author=[^<]*<[^>]*> committer=[^<]*<[^>]*> failed=[a-z,]+/g;

export function attributionRejectionLines(
  errorMessage: string | undefined,
  itemId: string,
  runId: string | null | undefined,
): string[] {
  if (!errorMessage?.includes(IDENTITY_REJECTION)) return [];
  return [...errorMessage.matchAll(REJECTED_COMMIT)].map(
    ([commit]) => `commit_attribution_rejected item=${itemId} run=${runId ?? "none"} ${commit}`,
  );
}

export const FOREIGN_COMMITS_REASON = "foreign_commits";
export const KEEP_FOREIGN_COMMITS = "Keep their commits";
export const RESET_FOREIGN_COMMITS = "Reset to Paws's head";
export const FOREIGN_COMMITS_OPTIONS = [KEEP_FOREIGN_COMMITS, RESET_FOREIGN_COMMITS];

/** Commits a person chose to keep, listed in the questions they answered with Keep. */
export function keptForeignCommits(bodies: readonly string[]): (sha: string) => boolean {
  const kept = bodies.flatMap((body) =>
    identityRejectedCommits(IDENTITY_REJECTION + body, undefined),
  );
  return (sha) => kept.some((prefix) => sha.startsWith(prefix));
}

export function foreignCommitsQuestion(branch: string, errorMessage: string): string {
  const commits = [...errorMessage.matchAll(REJECTED_COMMIT)].map(([commit]) => `- \`${commit}\``);
  return `Someone else committed to \`${branch}\`; keep their commit or reset to Paws's head?\n\n${commits.join("\n")}\n\nPaws accepts commits from workspace members with a linked GitHub account, and GitHub's own commits on their behalf. These commits aren't from one, so Paws won't verify the branch until you decide.`;
}
