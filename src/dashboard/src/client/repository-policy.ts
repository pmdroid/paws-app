import type { RepositoryChecksView } from "../repository-checks";

const PAWS_FILE = ".agents/paws.yaml";
const CLOSEOUT_FILE = ".agents/closeout.yaml";

export const policyFlag = (view: RepositoryChecksView): string =>
  !view.error
    ? "Holds work"
    : view.problem?.kind === "missing"
      ? "Missing policy"
      : "Invalid policy";

export const policyReason = (view: RepositoryChecksView): string =>
  view.problem?.setting === "ci_fix_attempts" ? "Invalid CI fix limit" : "Review policy";

export const fileToReview = (view: RepositoryChecksView | undefined): string =>
  `Review ${view?.problem?.file === CLOSEOUT_FILE ? "closeout.yaml" : "paws.yaml"}`;

export function policyFiles(view: RepositoryChecksView): { file: string; bad: boolean }[] {
  const files = new Set([
    PAWS_FILE,
    ...(view.policyDigest ? [CLOSEOUT_FILE] : []),
    ...(view.problem ? [view.problem.file] : []),
    ...view.checks.map((check) => check.file),
  ]);
  return [...files].map((file) => ({ file, bad: view.problem?.file === file }));
}
