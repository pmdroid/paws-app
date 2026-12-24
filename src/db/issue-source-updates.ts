import { eq } from "drizzle-orm";
import type { Db, Q, Steps } from "./db";
import { issuesClosedSinceSteps } from "./issue-provider-events";
import { enqueueOutboxOnceSteps } from "./outbox";

type IssueProviderStatus = "started" | "in_review" | "done" | "cancelled";
type IssuePullRequestState = "open" | "closed" | "merged";

export const ISSUE_SOURCE_TARGET = "issue_source";

/** A disconnected source gets this many tries before Paws drops an update. */
const MAX_ATTEMPTS = 10;

/** What Paws tells the source of a work item's issue. */
export type IssueSourceUpdate =
  | { kind: "session"; title: string }
  | { kind: "status"; status: IssueProviderStatus }
  | {
      kind: "pull_request";
      repository: string;
      number: number;
      url: string;
      state: IssuePullRequestState;
    };

export type IssueSourceDelivery = {
  itemId: string;
  instance: string;
  externalId: string;
  update: IssueSourceUpdate;
};

/** The issue a source plugin started this work from, or null for other work. */
export function* sourceIssueOfItemSteps(q: Q, itemId: string) {
  const { workItem } = q.t;
  const item = yield* q.one(
    q.orm
      .select({ instance: workItem.issueInstance, externalId: workItem.issueExternalId })
      .from(workItem)
      .where(eq(workItem.id, itemId)),
  );
  if (!item || item.instance === null || item.externalId === null) return null;
  return { instance: item.instance, externalId: item.externalId };
}

/**
 * Queues updates for the issue behind an item, in order. Only work a source plugin started has an
 * instance, so nothing is queued for other work.
 */
function* enqueueSteps(
  q: Q,
  itemId: string,
  now: number,
  updates: readonly { key: string; update: IssueSourceUpdate }[],
): Steps<void> {
  const { workItem } = q.t;
  const item = yield* q.one(
    q.orm
      .select({
        instance: workItem.issueInstance,
        externalId: workItem.issueExternalId,
        createdAt: workItem.createdAt,
      })
      .from(workItem)
      .where(eq(workItem.id, itemId)),
  );
  if (!item || item.instance === null || item.externalId === null) return;
  const { instance, externalId } = item;
  // An issue its source closed keeps the status it was given there.
  const closed = updates.some(({ update }) => update.kind === "status")
    ? (yield* issuesClosedSinceSteps(q, {
        instance,
        externalIds: [externalId],
        since: item.createdAt,
      })).size > 0
    : false;
  for (const { key, update } of updates) {
    if (closed && update.kind === "status") continue;
    yield* enqueueOutboxOnceSteps(q, {
      target: ISSUE_SOURCE_TARGET,
      op: update.kind,
      orderingKey: itemId,
      idempotencyKey: `issue-source:${itemId}:${key}`,
      maxAttempts: MAX_ATTEMPTS,
      payload: { itemId, instance, externalId, update } satisfies IssueSourceDelivery,
      now,
    });
  }
}

type IssueStateChange = {
  title: string;
  from: string;
  to: string;
  version: number;
};

/** What a state change means for the issue: its work started, was done or was cancelled. */
export function issueStateUpdates({ title, from, to, version }: IssueStateChange) {
  const status = (value: IssueProviderStatus) => ({
    key: `status:${value}:${version}`,
    update: { kind: "status" as const, status: value },
  });
  if (from === to) return [];
  if (from === "proposed" && to === "queued")
    return [{ key: "session", update: { kind: "session" as const, title } }, status("started")];
  if (to === "completed" || to === "merged") return [status("done")];
  // Work cancelled before it started never showed anything on the issue.
  if (to === "cancelled" && from !== "proposed") return [status("cancelled")];
  return [];
}

/** Queues what a state change means for the issue. */
export function* enqueueIssueStateUpdateSteps(
  q: Q,
  change: IssueStateChange & { itemId: string; now: number },
): Steps<void> {
  const updates = issueStateUpdates(change);
  if (updates.length > 0) yield* enqueueSteps(q, change.itemId, change.now, updates);
}

/** Queues the pull request link when it opens, closes or merges. An open one is in review. */
export function* enqueueIssuePullUpdateSteps(
  q: Q,
  pull: {
    itemId: string;
    repository: string;
    number: number;
    url: string;
    state: IssuePullRequestState;
    now: number;
  },
): Steps<void> {
  const { itemId, now, ...link } = pull;
  yield* enqueueSteps(q, itemId, now, [
    {
      key: `pull:${link.repository}#${link.number}:${link.state}`,
      update: { kind: "pull_request", ...link },
    },
    ...(link.state === "open"
      ? [
          {
            key: `status:in_review:${link.repository}#${link.number}`,
            update: { kind: "status" as const, status: "in_review" as const },
          },
        ]
      : []),
  ]);
}

export async function enqueueIssuePullUpdate(
  store: Db,
  pull: Parameters<typeof enqueueIssuePullUpdateSteps>[1],
): Promise<void> {
  await store.transaction((q) => enqueueIssuePullUpdateSteps(q, pull));
}
