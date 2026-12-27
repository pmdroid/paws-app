import { and, asc, desc, eq, inArray, lt, max } from "drizzle-orm";
import { type Q, type Db, type Steps } from "./db";
import type { githubDelivery } from "./schema-pg";

export type IntegrationEvent = typeof githubDelivery.$inferSelect;

type DeliveryReceipt = { deliveryId: string; event: string; payload?: string; body?: unknown };

export function* recordGitHubDeliverySteps(q: Q, input: DeliveryReceipt, now = Date.now()) {
  const { githubDelivery } = q.t;
  const inserted = yield* q.all(
    q.orm
      .insert(githubDelivery)
      .values({
        deliveryId: input.deliveryId,
        event: input.event,
        ...deliveryPull(input.payload, input.body),
        receivedAt: now,
      })
      .onConflictDoNothing({ target: githubDelivery.deliveryId })
      .returning({ deliveryId: githubDelivery.deliveryId }),
  );
  return inserted.length > 0;
}

export async function recordGitHubDelivery(
  store: Db,
  input: DeliveryReceipt,
  now = Date.now(),
): Promise<boolean> {
  return store.run((q) => recordGitHubDeliverySteps(q, input, now));
}

export function* pruneGitHubDeliveriesSteps(q: Q, cutoff: number, limit: number): Steps<number> {
  const { githubDelivery } = q.t;
  /* Invariant: The newest delivery stays. Without it, the health check takes a long silence for a new Paws. */
  const newest = q.orm.select({ at: max(githubDelivery.receivedAt) }).from(githubDelivery);
  const prunable = q.orm
    .select({ deliveryId: githubDelivery.deliveryId })
    .from(githubDelivery)
    .where(and(lt(githubDelivery.receivedAt, cutoff), lt(githubDelivery.receivedAt, newest)))
    .orderBy(asc(githubDelivery.receivedAt))
    .limit(limit);
  const deleted = yield* q.all(
    q.orm
      .delete(githubDelivery)
      .where(inArray(githubDelivery.deliveryId, prunable))
      .returning({ deliveryId: githubDelivery.deliveryId }),
  );
  return deleted.length;
}

export function* latestGitHubDeliverySteps(q: Q) {
  const { githubDelivery } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ event: githubDelivery.event, receivedAt: githubDelivery.receivedAt })
      .from(githubDelivery)
      .orderBy(desc(githubDelivery.receivedAt))
      .limit(1),
  );
  return row ?? null;
}

export function* githubDeliveryRecordedSteps(q: Q, deliveryId: string) {
  const { githubDelivery } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ deliveryId: githubDelivery.deliveryId })
      .from(githubDelivery)
      .where(eq(githubDelivery.deliveryId, deliveryId)),
  );
  return row !== undefined;
}

function deliveryPull(
  payload?: string,
  parsed?: unknown,
): { repository: string | null; pullNumber: number | null } {
  try {
    const body = (parsed !== undefined ? parsed : JSON.parse(payload ?? "null")) as {
      repository?: { full_name?: unknown };
      pull_request?: { number?: unknown };
      issue?: { number?: unknown };
    } | null;
    const repository = body?.repository?.full_name;
    const number = body?.pull_request?.number ?? body?.issue?.number;
    return {
      repository: typeof repository === "string" ? repository.toLowerCase() : null,
      pullNumber:
        typeof number === "number" &&
        Number.isInteger(number) &&
        number >= -2147483648 &&
        number <= 2147483647
          ? number
          : null,
    };
  } catch {
    return { repository: null, pullNumber: null };
  }
}
