import { eq, inArray, sql } from "drizzle-orm";
import { parseRemainingParts, type RemainingPart } from "../core";
import { type Q, type Db } from "./db";

export type PullRequestDraft = {
  title: string;
  body: string;
  remaining?: readonly RemainingPart[];
  labels?: readonly string[];
};

export function* savePullRequestDraftSteps(
  q: Q,
  itemId: string,
  draft: PullRequestDraft,
  now: number,
) {
  const { pullRequestDraft } = q.t;
  yield* q.exec(
    q.orm
      .insert(pullRequestDraft)
      .values({
        itemId,
        title: draft.title,
        body: draft.body,
        remainingJson: draft.remaining?.length ? JSON.stringify(draft.remaining) : null,
        labelsJson: draft.labels?.length ? JSON.stringify(draft.labels) : null,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: pullRequestDraft.itemId,
        set: {
          title: sql`excluded.title`,
          body: sql`excluded.body`,
          remainingJson: sql`excluded.remaining_json`,
          labelsJson: sql`excluded.labels_json`,
          updatedAt: sql`excluded.updated_at`,
        },
      }),
  );
}

export async function savePullRequestDraft(
  store: Db,
  itemId: string,
  draft: PullRequestDraft,
  now: number,
): Promise<void> {
  await store.run((q) => savePullRequestDraftSteps(q, itemId, draft, now));
}

export function* pullRequestDraftSavedAtSteps(q: Q, itemId: string) {
  const { pullRequestDraft } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ updatedAt: pullRequestDraft.updatedAt })
      .from(pullRequestDraft)
      .where(eq(pullRequestDraft.itemId, itemId)),
  );
  return row?.updatedAt ?? null;
}

export function* getPullRequestDraftSteps(q: Q, itemId: string) {
  const { pullRequestDraft } = q.t;
  const row = yield* q.one(
    q.orm
      .select({
        title: pullRequestDraft.title,
        body: pullRequestDraft.body,
        remainingJson: pullRequestDraft.remainingJson,
        labelsJson: pullRequestDraft.labelsJson,
      })
      .from(pullRequestDraft)
      .where(eq(pullRequestDraft.itemId, itemId)),
  );
  if (!row) return null;
  const remaining = row.remainingJson ? parseRemainingParts(JSON.parse(row.remainingJson)) : [];
  const labels: string[] = row.labelsJson ? JSON.parse(row.labelsJson) : [];
  return {
    title: row.title,
    body: row.body,
    ...(remaining.length ? { remaining } : {}),
    ...(labels.length ? { labels } : {}),
  };
}

export async function getPullRequestDraft(
  store: Db,
  itemId: string,
): Promise<PullRequestDraft | null> {
  return store.run((q) => getPullRequestDraftSteps(q, itemId));
}

export type PullRequestText = { title: string; body: string; evidence: string };

export function* savePullRequestTextSteps(
  q: Q,
  itemId: string,
  text: PullRequestText,
  now: number,
) {
  const { pullRequestText } = q.t;
  yield* q.exec(
    q.orm
      .insert(pullRequestText)
      .values({
        itemId,
        title: text.title,
        body: text.body,
        evidence: text.evidence,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: pullRequestText.itemId,
        set: {
          title: sql`excluded.title`,
          body: sql`excluded.body`,
          evidence: sql`excluded.evidence`,
          updatedAt: sql`excluded.updated_at`,
        },
      }),
  );
}

export async function savePullRequestText(
  store: Db,
  itemId: string,
  text: PullRequestText,
  now: number,
): Promise<void> {
  await store.run((q) => savePullRequestTextSteps(q, itemId, text, now));
}

export function* getPullRequestTextSteps(q: Q, itemId: string) {
  const { pullRequestText } = q.t;
  const row = yield* q.one(
    q.orm
      .select({
        title: pullRequestText.title,
        body: pullRequestText.body,
        evidence: pullRequestText.evidence,
      })
      .from(pullRequestText)
      .where(eq(pullRequestText.itemId, itemId)),
  );
  return row ?? null;
}

export function* listPullRequestTitlesSteps(q: Q, itemIds: readonly string[]) {
  const { pullRequestText } = q.t;
  if (itemIds.length === 0) return new Map<string, string>();
  const rows: { itemId: string; title: string }[] = yield* q.all(
    q.orm
      .select({ itemId: pullRequestText.itemId, title: pullRequestText.title })
      .from(pullRequestText)
      .where(inArray(pullRequestText.itemId, [...itemIds])),
  );
  return new Map(rows.map((row) => [row.itemId, row.title]));
}

export async function getPullRequestText(
  store: Db,
  itemId: string,
): Promise<PullRequestText | null> {
  return store.run((q) => getPullRequestTextSteps(q, itemId));
}
