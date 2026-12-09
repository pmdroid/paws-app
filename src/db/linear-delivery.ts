import { and, eq, isNull } from "drizzle-orm";
import { type Q } from "./db";
import { getOutboxSteps, type OutboxRow } from "./outbox";

export function* prepareLinearActivitySteps(q: Q, message: OutboxRow, acknowledgement?: string) {
  if (
    message.target !== "linear" ||
    !["activity", "elicitation"].includes(message.op) ||
    message.orderingKey?.startsWith("github:") ||
    !message.payload ||
    typeof message.payload !== "object" ||
    Array.isArray(message.payload)
  )
    return message;
  const payload = message.payload as Record<string, unknown>;
  if (payload["id"] !== undefined && acknowledgement === undefined) return message;
  const { outbox } = q.t;
  const prepared = { ...payload, id: payload["id"] ?? crypto.randomUUID() };
  const rows = yield* q.all(
    q.orm
      .update(outbox)
      .set({
        payload:
          acknowledgement === undefined
            ? prepared
            : { ...prepared, body: acknowledgement, acknowledgementPrepared: true },
      })
      .where(
        and(
          eq(outbox.id, message.id),
          eq(outbox.status, "pending"),
          eq(outbox.attempts, message.attempts),
          message.lockedBy === null
            ? isNull(outbox.lockedBy)
            : eq(outbox.lockedBy, message.lockedBy),
        ),
      )
      .returning({ id: outbox.id }),
  );
  if (rows.length !== 1) throw new Error("The Linear activity changed before delivery");
  return (yield* getOutboxSteps(q, message.id))!;
}
