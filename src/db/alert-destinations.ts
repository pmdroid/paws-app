import { and, desc, eq, like } from "drizzle-orm";
import type { Q } from "./db";
import { enqueueOutboxOnceSteps } from "./outbox";
import { readSettingSteps, updateSettingSteps } from "./settings";

const settingKey = (workspaceId: string) => `alert.destinations:${workspaceId}`;
const deliveryKey = (workspaceId: string) => `alert:chat:${workspaceId}:`;

// Why: Each level is sent once a month, so the tries last through an outage of about 20 minutes.
const MAX_ATTEMPTS = 25;

type AlertDestinations = { chat: boolean };
export type AlertDelivery = { workspaceId: string; title: string; text: string };

export function* alertDestinationsSteps(q: Q, workspaceId: string) {
  const stored = yield* readSettingSteps(q, settingKey(workspaceId));
  return stored === null ? { chat: false } : (JSON.parse(stored) as AlertDestinations);
}

export function* saveAlertDestinationsSteps(q: Q, workspaceId: string, value: AlertDestinations) {
  yield* updateSettingSteps(q, settingKey(workspaceId), () => JSON.stringify(value));
}

/* Invariant: The caller runs this in the transaction that raises the alert, so a restart can send
 * a message twice but can't lose it.
 */
export function* enqueueAlertSteps(q: Q, key: string, alert: AlertDelivery, now: number) {
  const { chat } = yield* alertDestinationsSteps(q, alert.workspaceId);
  if (!chat) return;
  yield* enqueueOutboxOnceSteps(q, {
    target: "alert",
    op: "chat",
    idempotencyKey: `${deliveryKey(alert.workspaceId)}${key}`,
    payload: alert,
    maxAttempts: MAX_ATTEMPTS,
    now,
  });
}

export function* lastAlertDeliverySteps(q: Q, workspaceId: string) {
  const o = q.t.outbox;
  const row = yield* q.one(
    q.orm
      .select({ status: o.status, attempts: o.attempts, error: o.error, createdAt: o.createdAt })
      .from(o)
      .where(and(eq(o.target, "alert"), like(o.idempotencyKey, `${deliveryKey(workspaceId)}%`)))
      .orderBy(desc(o.id))
      .limit(1),
  );
  if (!row) return null;
  const waiting = row.attempts > 0 ? "retrying" : "queued";
  return {
    status: { sent: "sent", dead: "failed", dropped: "skipped", pending: waiting }[row.status],
    error: row.status === "sent" ? null : row.error,
    at: row.createdAt,
  };
}
