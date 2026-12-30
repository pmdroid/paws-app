import { and, desc, eq, like } from "drizzle-orm";
import type { Q } from "./db";
import { enqueueOutboxOnceSteps } from "./outbox";
import { readSettingSteps, readSettingsByPrefixSteps, updateSettingSteps } from "./settings";

export type AlertDestinationKind = "chat" | "email";
// Why: Each kind has its own setting, so two admins who save at once don't undo each other.
const settingPrefix = (kind: AlertDestinationKind) => `alert.destination.${kind}:`;
const settingKey = (workspaceId: string, kind: AlertDestinationKind) =>
  settingPrefix(kind) + workspaceId;

export function* usedAlertDestinationsSteps(q: Q) {
  const used: AlertDestinationKind[] = [];
  for (const kind of ["chat", "email"] as const) {
    const flags = yield* readSettingsByPrefixSteps(q, settingPrefix(kind));
    if ([...flags.values()].includes("true")) used.push(kind);
  }
  return used;
}
const deliveryKey = (kind: AlertDestinationKind, workspaceId: string) =>
  `alert:${kind}:${workspaceId}:`;

// Why: Each level is sent once a month, so the tries last through an outage of about 20 minutes.
export const ALERT_MAX_ATTEMPTS = 25;

export type AlertDelivery = { workspaceId: string; title: string; text: string };

export function* alertsEnabledSteps(q: Q, workspaceId: string, kind: AlertDestinationKind) {
  return (yield* readSettingSteps(q, settingKey(workspaceId, kind))) === "true";
}

export function* setAlertsEnabledSteps(
  q: Q,
  workspaceId: string,
  kind: AlertDestinationKind,
  enabled: boolean,
) {
  yield* updateSettingSteps(q, settingKey(workspaceId, kind), () => String(enabled));
}

/* Invariant: The caller runs this in the transaction that raises the alert, so a restart can send
 * a message twice but can't lose it.
 */
export function* enqueueAlertSteps(q: Q, key: string, alert: AlertDelivery, now: number) {
  for (const kind of ["chat", "email"] as const)
    if (yield* alertsEnabledSteps(q, alert.workspaceId, kind))
      yield* enqueueOutboxOnceSteps(q, {
        target: "alert",
        op: kind,
        idempotencyKey: `${deliveryKey(kind, alert.workspaceId)}${key}`,
        payload: alert,
        maxAttempts: ALERT_MAX_ATTEMPTS,
        now,
      });
}

export function* lastAlertDeliverySteps(q: Q, workspaceId: string, kind: AlertDestinationKind) {
  const o = q.t.outbox;
  const row = yield* q.one(
    q.orm
      .select({ status: o.status, attempts: o.attempts, error: o.error, createdAt: o.createdAt })
      .from(o)
      .where(
        and(eq(o.target, "alert"), like(o.idempotencyKey, `${deliveryKey(kind, workspaceId)}%`)),
      )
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
