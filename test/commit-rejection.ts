import { validateCommitAttribution, type CommitAttributionRejected } from "../src/core";

const bot = { login: "paws-test[bot]", name: "Paws", email: "paws-test@localhost" };
const person = { name: "Pascal", email: "person@localhost" };

/* Invariant: What Paws and the runner throw for a commit with a wrong author, or with a co-author that nobody named. */
export function commitRejection(
  kind: "author" | "coauthor",
  commit: string,
  coauthor = "Claude <noreply@anthropic.com>",
): CommitAttributionRejected {
  const who = kind === "author" ? person : bot;
  const coauthors = kind === "author" ? [] : [coauthor];
  try {
    const metadata = [who.name, who.email, who.name, who.email];
    validateCommitAttribution({ bot, credit: null }, metadata, coauthors, commit);
  } catch (error) {
    return error as CommitAttributionRejected;
  }
  throw new Error("The commit was accepted");
}

/* Invariant: The part of a runner's result that is about such a commit. */
export function rejectedResult(kind: "author" | "coauthor", commit: string) {
  const { message, attribution } = commitRejection(kind, commit);
  return {
    errorMessage: `Run failed during push: Commit attribution rejected. ${message}`,
    attribution,
  };
}
