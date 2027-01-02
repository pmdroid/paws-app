import { expect, test } from "bun:test";
import type { MergeWaitFact } from "../core";
import { ciWords, decisionWords, reviewWords, slowWords, type ReviewAsks } from "./ask-words";
import type { MergeWait } from "./wait";

const HEAD = "4f2a91c".padEnd(40, "0");
const REPOSITORY = "acme/app";
const THREAD = "https://github.test/acme/app/pull/7#discussion_r1";

/* Why: Somebody reads these in Linear, so they say what they said before the decisions lost their sentences. */
test("a question about a slow CI says what Paws waited for", () => {
  const said = (wait: Partial<MergeWait>) => slowWords({ reason: "ci", ...wait }, REPOSITORY);
  const beside = { skipped: 1, failed: ["preview", "docs"], running: ["Pages"] };
  const runs = { workflows: ["ci.yml", "lint.yml"], head: HEAD };
  expect({
    nothing: said({}),
    checks: said({ ci: { outcome: "pending", waitingFor: ["lint", "test"] } }),
    beside: said({ ci: { outcome: "pending", waitingFor: ["test"], beside } }),
    missing: said({ ci: { outcome: "pending", pullRunMissing: runs } }),
    failing: said({
      ci: {
        outcome: "ci_failed",
        failedChecks: [{ name: "test", url: null }],
        waitingChecks: [{ name: "lint", url: null }],
      },
    }),
    merges: said({ ci: { outcome: "pending", unshown: "merges" } }),
    refused: said({ checkPending: true, head: HEAD }),
    main: said({ unread: "main" }),
    place: said({ githubQueue: { queued: true, position: 2 } }),
    paws: said({ line: "held: no policy" }),
  }).toEqual({
    nothing: "Waiting for CI on the candidate commit.",
    checks: "Waiting for checks: lint, test.",
    beside:
      "Waiting for checks: test. 1 skipped check counts as passed. preview, docs failed and aren't required. Pages is still running and isn't required.",
    missing:
      "CI didn't report: GitHub started no pull_request run of ci.yml, lint.yml for 4f2a91c within 10 min. Push again or re-run CI.",
    failing: "CI failed: test; waiting for lint to finish (up to 20 min)",
    merges: "Waiting for GitHub to say whether the pull request merges.",
    refused:
      "GitHub refused the merge because a required check has not finished. Waiting for CI on 4f2a91c.",
    main: "Could not read main to check the merge result's Closeout policy. Trying again.",
    place: "Second in the acme/app GitHub merge queue.",
    paws: "held: no policy",
  });
});

test("a question about a review says what nobody answered", () => {
  const said = (
    fact: MergeWaitFact | null,
    asks?: ReviewAsks,
    pull: { number: number; repository: string } | null = { number: 7, repository: REPOSITORY },
  ) => reviewWords({ reason: "review", line: "", detail: { fact, asks } }, pull);
  expect({
    threads: said({ code: "threads", open: 1 }, { threads: [THREAD] }),
    approval: said({ code: "approval" }),
    changes: said({ code: "changes_requested" }),
    joins: said({ code: "approval", queue: true }),
    asked: said({ code: "changes_requested", queue: true }),
    hand: said({ code: "by_hand", number: 7 }),
    comment: said({ code: "feedback" }, { comment: true }),
    checks: said({ code: "feedback" }, { checks: { head: HEAD, names: ["review", "risk"] } }),
    feedback: said({ code: "feedback" }),
    unread: reviewWords({ reason: "review_unreadable", line: "", detail: {} }, null),
  }).toEqual({
    threads: `Waiting for 1 unresolved review thread: ${THREAD}`,
    approval: "Waiting for an approving review on the pull request.",
    changes: "Changes were requested on the pull request. It merges once approved.",
    joins:
      "Waiting for an approving review on pull request #7. It joins the acme/app merge queue once approved.",
    asked:
      "Changes were requested on pull request #7. It joins the acme/app merge queue once approved.",
    hand: "Checks passed. Waiting for a person to merge this pull request in GitHub.",
    comment: "A comment on the issue goes to the agent before this pull request merges.",
    checks: "Waiting for review checks on 4f2a91c: review, risk.",
    feedback: "Requested changes go back to the agent before this pull request merges.",
    unread: "Could not read the pull request's reviews.",
  });
});

test("a wait that was saved with its sentence still says it", () => {
  const old = { reason: "review", line: "Waiting for Ann.", detail: {} } as const;
  expect(reviewWords(old, null)).toBe("Waiting for Ann.");
});

test("a merge that stopped says why", () => {
  const blocked = { outcome: "blocked" } as const;
  expect([
    decisionWords({ ...blocked, why: "draft" }),
    decisionWords({ ...blocked, why: "closed" }),
    decisionWords({ ...blocked, why: "unreadable", unread: "behindBase" }),
    decisionWords({ ...blocked, why: "review" }),
    decisionWords({ ...blocked, why: "review", changesRequested: true }),
    decisionWords({ ...blocked, why: "conflict" }),
    decisionWords({ ...blocked, why: "queue_required" }),
    decisionWords({ ...blocked, why: "behind" }),
    ciWords({ outcome: "sha_moved" }),
    ciWords({ outcome: "ci_failed", failedChecks: [{ name: "test", url: null }] }),
  ]).toEqual([
    "Pull request is still a draft.",
    "pull request is no longer open",
    "could not read whether its branch is behind",
    "Waiting for an approving review on the pull request.",
    "Changes were requested on the pull request.",
    "GitHub reports the pull request conflicts",
    "Changes must be made through the merge queue.",
    "GitHub refused the merge: the branch is behind main",
    "pull request head changed before merge",
    "CI failed on the candidate commit",
  ]);
});
