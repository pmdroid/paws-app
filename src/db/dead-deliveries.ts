import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { type Q, type Db } from "./db";
import { jsonItemId } from "./jobs";
import { journal } from "./journal";
import { DEFAULT_OUTBOX_MAX_ATTEMPTS, OUTBOX_ITEM_SQL } from "./outbox";

export type DeadDelivery = {
  kind: "outbox" | "job";
  id: number;
  name: string;
  error: string | null;
  attempts: number;
  createdAt: number;
  at: number;
  retryable: boolean;
};

export type DeadDeliveryRef = { kind: "outbox" | "job"; id: number };

function jobCurrent(q: Q): SQL {
  const { job, workItem } = q.t;
  return sql`(${job.itemVersion} IS NULL OR ${job.itemVersion} =
    (SELECT ${workItem.version} FROM ${workItem} WHERE ${workItem.id} = ${jsonItemId(sql`${job.payload}`)}))`;
}

function outboxItem(): SQL<string | null> {
  return sql<string | null>`${sql.raw(OUTBOX_ITEM_SQL("outbox"))}`;
}

export async function listDeadDeliveries(store: Db, itemId: string): Promise<DeadDelivery[]> {
  return store.run((q) => listDeadDeliveriesSteps(q, itemId));
}

export function* listDeadDeliveriesSteps(q: Q, itemId: string) {
  return (yield* listDeadDeliveriesForItemsSteps(q, [itemId])).get(itemId) ?? [];
}

export function* listDeadDeliveriesForItemsSteps(q: Q, itemIds: readonly string[]) {
  const found = new Map<string, DeadDelivery[]>();
  if (itemIds.length === 0) return found;
  const { outbox, job } = q.t;
  const ids = [...itemIds];
  const outboxRows = (yield* q.all(
    q.orm
      .select({
        itemId: outboxItem(),
        id: outbox.id,
        name: sql<string>`${outbox.target} || '.' || ${outbox.op}`,
        error: outbox.error,
        attempts: outbox.attempts,
        createdAt: outbox.createdAt,
      })
      .from(outbox)
      .where(and(eq(outbox.status, "dead"), inArray(outboxItem(), ids)))
      .orderBy(outbox.id),
  )).map(({ itemId, ...row }) => ({
    itemId,
    dead: { kind: "outbox", ...row, at: row.createdAt, retryable: true } satisfies DeadDelivery,
  }));
  const jobs = (yield* q.all(
    q.orm
      .select({
        itemId: jsonItemId(sql`${job.payload}`),
        id: job.id,
        queue: job.queue,
        lastError: job.lastError,
        attempts: job.attempts,
        createdAt: job.createdAt,
        finishedAt: job.finishedAt,
        current: sql<number>`CASE WHEN ${jobCurrent(q)} THEN 1 ELSE 0 END`,
      })
      .from(job)
      .where(and(eq(job.status, "dead"), inArray(jsonItemId(sql`${job.payload}`), ids)))
      .orderBy(job.id),
  )).map((row) => ({
    itemId: row.itemId,
    dead: {
      kind: "job",
      id: row.id,
      name: row.queue,
      error: row.lastError,
      attempts: row.attempts,
      createdAt: row.createdAt,
      at: row.finishedAt ?? row.createdAt,
      retryable: Number(row.current) === 1,
    } satisfies DeadDelivery,
  }));
  for (const { itemId, dead } of [...outboxRows, ...jobs])
    if (itemId !== null) found.set(itemId, [...(found.get(itemId) ?? []), dead]);
  for (const rows of found.values())
    rows.sort((left, right) => left.at - right.at || left.id - right.id);
  return found;
}

export function* deadDeliveryItemIdSteps(q: Q, ref: DeadDeliveryRef) {
  const { outbox, job } = q.t;
  const row =
    ref.kind === "outbox"
      ? yield* q.one(
          q.orm
            .select({ itemId: outboxItem() })
            .from(outbox)
            .where(and(eq(outbox.id, ref.id), eq(outbox.status, "dead"))),
        )
      : yield* q.one(
          q.orm
            .select({ itemId: jsonItemId(sql`${job.payload}`) })
            .from(job)
            .where(and(eq(job.id, ref.id), eq(job.status, "dead"))),
        );
  return typeof row?.itemId === "string" ? row.itemId : null;
}

export function parseDeadDeliveryRef(value: unknown): DeadDeliveryRef | null {
  if (typeof value !== "string") return null;
  const match = /^(outbox|job):([1-9][0-9]{0,15})$/.exec(value);
  if (match === null) return null;
  const id = Number(match[2]);
  return Number.isSafeInteger(id) ? { kind: match[1] as DeadDeliveryRef["kind"], id } : null;
}

export async function retryDeadDelivery(
  store: Db,
  itemId: string,
  ref: DeadDeliveryRef,
  now = Date.now(),
): Promise<boolean> {
  return store.transaction((q) => retryDeadDeliverySteps(q, itemId, ref, now));
}

export function* retryDeadDeliverySteps(
  q: Q,
  itemId: string,
  ref: DeadDeliveryRef,
  now = Date.now(),
) {
  const { outbox, job } = q.t;
  const changed =
    ref.kind === "outbox"
      ? (yield* q.all(
          q.orm
            .update(outbox)
            .set({
              status: "pending",
              maxAttempts: sql`${outbox.attempts} + ${DEFAULT_OUTBOX_MAX_ATTEMPTS}`,
              notBefore: now,
              lockedBy: null,
              lockedUntil: null,
            })
            .where(
              and(
                eq(outbox.id, ref.id),
                eq(outbox.status, "dead"),
                sql`${outboxItem()} = ${itemId}`,
              ),
            )
            .returning({ id: outbox.id }),
        )).length
      : (yield* q.all(
          q.orm
            .update(job)
            .set({
              status: "pending",
              attempts: 0,
              runAt: now,
              finishedAt: null,
              lockedBy: null,
              lockedUntil: null,
            })
            .where(
              and(
                eq(job.id, ref.id),
                eq(job.status, "dead"),
                eq(jsonItemId(sql`${job.payload}`), itemId),
                jobCurrent(q),
              ),
            )
            .returning({ id: job.id }),
        )).length;
  if (changed === 0) return false;
  journal(`${ref.kind} ${ref.id} retried item=${itemId}`);
  return true;
}
