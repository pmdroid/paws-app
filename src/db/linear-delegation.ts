import { and, eq, sql } from "drizzle-orm";
import { type Db, type Q, type Steps } from "./db";
import type { WorkItemRecord } from "./items";
import { enqueueOutboxOnceSteps } from "./outbox";

export type LinearTaskDelegation = {
  appUserId: string;
  humanActorId: string | null;
  teamId: string;
};

function* getLinearTaskDelegationSteps(
  q: Q,
  itemId: string,
  issueId: string,
): Steps<LinearTaskDelegation | null> {
  const { linearTaskDelegation } = q.t;
  const row = yield* q.one(
    q.orm
      .select({
        appUserId: linearTaskDelegation.appUserId,
        humanActorId: linearTaskDelegation.humanActorId,
        teamId: linearTaskDelegation.teamId,
      })
      .from(linearTaskDelegation)
      .where(
        and(eq(linearTaskDelegation.itemId, itemId), eq(linearTaskDelegation.issueId, issueId)),
      ),
  );
  return row ?? null;
}

export async function getLinearTaskDelegation(
  store: Db,
  itemId: string,
  issueId: string,
): Promise<LinearTaskDelegation | null> {
  return store.run((q) => getLinearTaskDelegationSteps(q, itemId, issueId));
}

export function* enqueueIssueStatusSteps(
  q: Q,
  item: Pick<WorkItemRecord, "id" | "linearIssueId" | "sessionKey" | "version">,
  stateType: "completed" | "canceled",
  now: number,
  fence?: { delivery: "stop"; generation: number },
): Steps<void> {
  if (item.linearIssueId === null) return;
  const owner = yield* getLinearTaskDelegationSteps(q, item.id, item.linearIssueId);
  if (owner !== null && !owner.humanActorId) return;
  yield* enqueueOutboxOnceSteps(q, {
    target: "linear",
    op: "status",
    orderingKey: item.sessionKey ?? item.id,
    idempotencyKey: `status:${item.id}:${item.linearIssueId}:${stateType}:${item.version}`,
    payload: { itemId: item.id, linearIssueId: item.linearIssueId, stateType },
    ...fence,
    now,
  });
}

type LinearTaskDelegationInput = {
  itemId: string;
  issueId: string;
  teamId: string;
  appUserId: string;
  humanActorId?: string | null;
};

function* requireLinearTaskDelegationSteps(
  q: Q,
  input: LinearTaskDelegationInput,
): Steps<void> {
  const { linearTaskDelegation } = q.t;
  if ([input.itemId, input.issueId, input.teamId, input.appUserId].some((id) => id.trim() === ""))
    throw new Error("Linear delegation ownership is incomplete.");
  if (
    input.humanActorId !== undefined &&
    input.humanActorId !== null &&
    input.humanActorId.trim() === ""
  )
    throw new Error("Linear delegation human ownership is incomplete.");
  const existing = yield* getLinearTaskDelegationSteps(q, input.itemId, input.issueId);
  if (
    existing &&
    (existing.appUserId !== input.appUserId ||
      (existing.humanActorId !== null &&
        input.humanActorId != null &&
        existing.humanActorId !== input.humanActorId))
  )
    throw new Error("Linear delegation ownership changed.");
  yield* q.exec(
    q.orm
      .insert(linearTaskDelegation)
      .values({
        itemId: input.itemId,
        issueId: input.issueId,
        teamId: input.teamId,
        appUserId: input.appUserId,
        humanActorId: input.humanActorId ?? null,
      })
      .onConflictDoUpdate({
        target: [linearTaskDelegation.itemId, linearTaskDelegation.issueId],
        set: {
          teamId: sql`excluded.team_id`,
          humanActorId: sql`COALESCE(${linearTaskDelegation.humanActorId}, excluded.human_actor_id)`,
        },
      }),
  );
}

export async function requireLinearTaskDelegation(
  store: Db,
  input: LinearTaskDelegationInput,
): Promise<void> {
  await store.run((q) => requireLinearTaskDelegationSteps(q, input));
}
