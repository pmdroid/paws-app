import { eq, inArray } from "drizzle-orm";
import { createHash } from "node:crypto";
import { reviewFindingKey as coreFindingKey } from "../core";
import { type Q, type Steps, type Db } from "./db";

/** Where a finding points: its path and its line, or `first-last`. */
export type ReviewFindingPlace = { path: string; lines: string };

/** The Linear issue filed from a pre-existing review finding. */
export type ReviewFindingIssue = Q["t"]["reviewFindingIssue"]["$inferSelect"];

/**
 * The path and lines of `path:line`, `path:line:column` or `path:first-last`, read as
 * Closeout reads a finding location. Null for anything else.
 */
export function reviewFindingPlace(location: string): ReviewFindingPlace | null {
  const match = /^(.+?):(\d+)(?:-(\d+)|:\d+)?$/.exec(location.trim());
  if (!match) return null;
  let path = match[1]!.trim().replace(/^`|`$/g, "");
  if (path.startsWith("./")) path = path.slice(2);
  const first = Number(match[2]);
  const last = match[3] === undefined ? first : Number(match[3]);
  if (path.length === 0 || path.startsWith("/") || first < 1) return null;
  return { path, lines: last > first ? `${first}-${last}` : String(first) };
}

/**
 * The key a filed issue is stored under: the repository, path, line range and finding text.
 * Null when the location names no line.
 */
export function reviewFindingKey(input: {
  repository: string;
  location: string;
  text: string;
}): string | null {
  const place = reviewFindingPlace(input.location);
  if (place === null) return null;
  return createHash("sha256")
    .update(JSON.stringify([input.repository, place.path, place.lines, input.text.trim()]))
    .digest("hex");
}

export function* getReviewFindingIssueSteps(q: Q, key: string): Steps<ReviewFindingIssue | null> {
  const { reviewFindingIssue } = q.t;
  return (
    (yield* q.one(
      q.orm.select().from(reviewFindingIssue).where(eq(reviewFindingIssue.key, key)),
    )) ?? null
  );
}

/** The filed issues of `keys`, by key. */
export function* reviewFindingIssuesSteps(
  q: Q,
  keys: readonly string[],
): Steps<Map<string, ReviewFindingIssue>> {
  const { reviewFindingIssue } = q.t;
  const unique = [...new Set(keys)];
  const found = new Map<string, ReviewFindingIssue>();
  for (let start = 0; start < unique.length; start += 500) {
    const chunk = unique.slice(start, start + 500);
    const rows = yield* q.all(
      q.orm.select().from(reviewFindingIssue).where(inArray(reviewFindingIssue.key, chunk)),
    );
    for (const row of rows) found.set(row.key, row);
  }
  return found;
}

/** Stores the filed issue unless one is already stored for its key; returns the stored one. */
export function* saveReviewFindingIssueSteps(
  q: Q,
  issue: ReviewFindingIssue,
): Steps<ReviewFindingIssue> {
  const { reviewFindingIssue } = q.t;
  yield* q.exec(
    q.orm
      .insert(reviewFindingIssue)
      .values(issue)
      .onConflictDoNothing({ target: reviewFindingIssue.key }),
  );
  return (yield* getReviewFindingIssueSteps(q, issue.key))!;
}

export async function saveReviewFindingIssue(
  store: Db,
  issue: ReviewFindingIssue,
): Promise<ReviewFindingIssue> {
  return store.run((q) => saveReviewFindingIssueSteps(q, issue));
}

type ReviewFindingIssueClaimInput = {
  key: string;
  finding: { repository: string; location: string; text: string };
  itemId: string | null;
  by: string;
  now: number;
};

/** Records that this finding's issue is being filed, so the Findings page shows it as claimed. */
export function* claimReviewFindingIssueSteps(
  q: Q,
  input: ReviewFindingIssueClaimInput,
): Steps<void> {
  const { reviewFindingIssueClaim } = q.t;
  yield* q.exec(
    q.orm
      .insert(reviewFindingIssueClaim)
      .values({
        key: input.key,
        findingKey: coreFindingKey(input.finding),
        itemId: input.itemId,
        claimedBy: input.by,
        claimedAt: input.now,
      })
      .onConflictDoNothing({ target: reviewFindingIssueClaim.key }),
  );
}

export type ReviewFindingIssueClaim = { findingKey: string; issue: ReviewFindingIssue | null };
