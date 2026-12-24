import { and, eq, inArray, isNotNull, isNull, notInArray } from "drizzle-orm";
import { TERMINAL_WORK_ITEM_STATES, type IssueRef, type SubIssueDraft } from "../core";
import type { Db, Q, Steps } from "./db";
import { issuesClosedSinceSteps } from "./issue-provider-events";
import { enqueueOutboxOnceSteps } from "./outbox";

type IssueProviderStatus = "started" | "in_review" | "done" | "cancelled";
type IssuePullRequestState = "open" | "closed" | "merged";

export const ISSUE_SOURCE_TARGET = "issue_source";

/* Invariant: A disconnected source gets this many tries before Paws drops an update. */
const MAX_ATTEMPTS = 10;

export type IssueSourceUpdate =
  | { kind: "session"; title: string }
  | { kind: "status"; status: IssueProviderStatus }
  | {
      kind: "pull_request";
      repository: string;
      number: number;
      url: string;
      state: IssuePullRequestState;
    }
  | {
      kind: "follow_ups";
      key: string;
      from: "split" | "plan" | "finding" | "left_for_later";
      repository: string | null;
      drafts: readonly SubIssueDraft[];
      itemIds: readonly string[];
    };

export type IssueSourceDelivery = {
  itemId: string;
  instance: string;
  externalId: string;
  update: IssueSourceUpdate;
};

export function* sourceIssueOfItemSteps(q: Q, itemId: string) {
  const { workItem } = q.t;
  const item = yield* q.one(
    q.orm
      .select({
        provider: workItem.issueProvider,
        instance: workItem.issueInstance,
        externalId: workItem.issueExternalId,
      })
      .from(workItem)
      .where(eq(workItem.id, itemId)),
  );
  if (!item || item.provider === null || item.instance === null || item.externalId === null)
    return null;
  return { provider: item.provider, instance: item.instance, externalId: item.externalId };
}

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

export function* enqueueFollowUpIssuesSteps(
  q: Q,
  itemId: string,
  followUps: Omit<Extract<IssueSourceUpdate, { kind: "follow_ups" }>, "kind">,
  now: number,
): Steps<void> {
  yield* enqueueSteps(q, itemId, now, [
    { key: `follow-ups:${followUps.key}`, update: { kind: "follow_ups", ...followUps } },
  ]);
}

export function* unfiledFollowUpsSteps(
  q: Q,
  itemIds: readonly string[],
  split = false,
): Steps<string[]> {
  const { workItem } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ id: workItem.id })
      .from(workItem)
      .where(
        and(
          inArray(workItem.id, [...itemIds]),
          split ? undefined : eq(workItem.state, "proposed"),
          isNull(workItem.issueExternalId),
        ),
      ),
  );
  return rows.map((row) => row.id);
}

export function* linkFollowUpIssueSteps(
  q: Q,
  itemId: string,
  instance: string,
  issue: IssueRef,
  split = false,
): Steps<boolean> {
  const { workItem } = q.t;
  // Invariant: Someone may delegate the new issue before Paws ties it to the work it was filed for.
  const taken = yield* q.one(
    q.orm
      .select({ id: workItem.id })
      .from(workItem)
      .where(
        and(
          eq(workItem.issueProvider, issue.provider),
          eq(workItem.issueExternalId, issue.externalId),
          notInArray(workItem.state, [...TERMINAL_WORK_ITEM_STATES]),
        ),
      )
      .limit(1),
  );
  if (taken) return false;
  const row = yield* q.one(
    q.orm
      .update(workItem)
      .set({
        issueInstance: instance,
        issueProvider: issue.provider,
        issueExternalId: issue.externalId,
        issueKey: issue.key,
        issueUrl: issue.url ?? null,
      })
      .where(
        and(
          eq(workItem.id, itemId),
          split ? undefined : eq(workItem.state, "proposed"),
          isNull(workItem.issueExternalId),
        ),
      )
      .returning({ state: workItem.state, version: workItem.version, title: workItem.title }),
  );
  if (split && row && ["completed", "merged", "cancelled"].includes(row.state))
    yield* enqueueIssueStateUpdateSteps(q, {
      itemId,
      title: row.title,
      from: "queued",
      to: row.state,
      version: row.version,
      now: Date.now(),
    });
  return row !== undefined;
}

type IssueStateChange = {
  title: string;
  from: string;
  to: string;
  version: number;
};

export function issueStateUpdates({ title, from, to, version }: IssueStateChange) {
  const status = (value: IssueProviderStatus) => ({
    key: `status:${value}:${version}`,
    update: { kind: "status" as const, status: value },
  });
  if (from === to) return [];
  if (from === "proposed" && to === "queued")
    return [{ key: "session", update: { kind: "session" as const, title } }, status("started")];
  if (to === "completed" || to === "merged") return [status("done")];
  // Invariant: Work cancelled before it started never showed anything on the issue.
  if (to === "cancelled" && from !== "proposed") return [status("cancelled")];
  return [];
}

export function* enqueueIssueStateUpdateSteps(
  q: Q,
  change: IssueStateChange & { itemId: string; now: number },
): Steps<void> {
  if (change.to === "completed") {
    const { issueSplit: s } = q.t;
    const split = yield* q.one(
      q.orm
        .select({ id: s.id })
        .from(s)
        .where(
          and(
            eq(s.itemId, change.itemId),
            inArray(s.status, ["auto", "approved"]),
            isNull(s.closedAt),
          ),
        ),
    );
    if (split) return;
  }
  const updates = issueStateUpdates(change);
  if (updates.length > 0) yield* enqueueSteps(q, change.itemId, change.now, updates);
}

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

export function* finishSourceSplitSteps(q: Q, id: string, now: number): Steps<void> {
  const { issueSplit: s, issueSplitPart: p, workItem: w } = q.t;
  const parent = yield* q.one(
    q.orm
      .select({ id: s.itemId, split: s.id })
      .from(p)
      .innerJoin(s, eq(s.id, p.splitId))
      .innerJoin(w, eq(w.id, s.itemId))
      .where(
        and(
          eq(p.issueId, id),
          eq(s.parentIssueId, s.itemId),
          isNull(s.closedAt),
          isNotNull(w.issueInstance),
        ),
      )
      .for("update", { of: s }),
  );
  if (!parent) return;
  const parts = yield* q.all(
    q.orm
      .select({ state: w.state })
      .from(p)
      .innerJoin(w, eq(w.id, p.issueId))
      .where(eq(p.splitId, parent.split)),
  );
  if (parts.some((part) => !["completed", "merged", "cancelled"].includes(part.state))) return;
  if (parts.some((part) => part.state !== "merged"))
    yield* q.exec(q.orm.update(s).set({ closedAt: now }).where(eq(s.id, parent.split)));
  yield* enqueueSteps(q, parent.id, now, [
    { key: "split-done:" + parent.split, update: { kind: "status", status: "done" } },
  ]);
}
