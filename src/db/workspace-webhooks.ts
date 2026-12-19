import { createHash } from "node:crypto";
import { and, asc, desc, eq, like } from "drizzle-orm";
import { enqueueOutboxOnceSteps } from "./outbox";
import { getWorkItemSteps } from "./items";
import { readSettingSteps, updateSettingSteps } from "./settings";
import type { Q, Steps } from "./db";

export const WEBHOOK_EVENT_TYPES = ["question.opened", "pull_request.ready"] as const;
export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];
export type WebhookSubscription = {
  id: string;
  url: string;
  projectId: string;
  events: WebhookEventType[];
  revision: number;
  verified: boolean;
  enabled: boolean;
  encryptedSecret: string;
};
type EventInput = { itemId: string; now: number } & (
  | { type: "question.opened"; questionId: string }
  | { type: "pull_request.ready"; url: string; pullNumber: number; head: string }
);
export type WebhookEnvelope = {
  version: 1;
  id: string;
  type: WebhookEventType;
  occurred_at: string;
  workspace_id: string;
  project_id: string;
  data: {
    issue_id: string;
    issue_key: string;
    url: string;
    question_id?: string;
    pull_number?: number;
    head?: string;
  };
};
export type WebhookDelivery = {
  subscriptionId: string;
  revision: number;
  itemId: string;
  event: WebhookEnvelope;
};

export const WEBHOOK_MAX_SUBSCRIPTIONS = 24;
const key = (workspaceId: string) => `workspace.webhooks:${workspaceId}`;
const decode = (raw: string | null) => (raw ? (JSON.parse(raw) as WebhookSubscription[]) : []);
const deliveryKey = (workspace: string, subscription: string) =>
  `webhook:${workspace}:${subscription}:`;
const identifier = /^[A-Z][A-Z0-9_]{0,31}-[1-9][0-9]{0,9}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function* workspaceWebhooksSteps(q: Q, workspaceId: string) {
  return decode(yield* readSettingSteps(q, key(workspaceId)));
}

export function* changeWorkspaceWebhooksSteps<T>(
  q: Q,
  workspaceId: string,
  change: (rows: WebhookSubscription[]) => { rows: WebhookSubscription[]; value: T },
): Steps<T> {
  const { setting } = q.t;
  const k = key(workspaceId);
  const now = Date.now();
  yield* q.exec(
    q.orm.insert(setting).values({ key: k, value: "[]", updatedAt: now }).onConflictDoNothing(),
  );
  const locked = yield* q.one(
    q.orm.select({ value: setting.value }).from(setting).where(eq(setting.key, k)).for("update"),
  );
  const result = change(decode(locked?.value ?? null));
  yield* updateSettingSteps(q, k, () => JSON.stringify(result.rows), now);
  return result.value;
}

export function* webhookProjectOptionsSteps(q: Q, workspaceId: string) {
  const { linearProjectTeam: team, workspace, linearSession, workItem } = q.t;
  const projects = yield* q.all(
    q.orm
      .selectDistinct({ id: team.projectId })
      .from(team)
      .where(eq(team.workspaceId, workspaceId))
      .orderBy(asc(team.projectId))
      .limit(1000),
  );
  const named = yield* q.all(
    q.orm
      .selectDistinct({
        id: workItem.linearProjectId,
        name: workItem.linearProjectName,
      })
      .from(workItem)
      .innerJoin(linearSession, eq(workItem.sessionKey, linearSession.sessionId))
      .innerJoin(workspace, eq(workspace.linearOrganizationId, linearSession.organizationId))
      .where(eq(workspace.id, workspaceId))
      .limit(1000),
  );
  const names = new Map(named.map((r) => [r.id, r.name]));
  return projects
    .filter((p) => uuid.test(p.id))
    .map((p) => ({ id: p.id, name: names.get(p.id) || p.id }));
}

export function* webhookDeliveryHistorySteps(q: Q, workspaceId: string, id: string) {
  const o = q.t.outbox;
  const rows = yield* q.all(
    q.orm
      .select({
        key: o.idempotencyKey,
        type: o.op,
        status: o.status,
        attempts: o.attempts,
        sentAt: o.sentAt,
        notBefore: o.notBefore,
        createdAt: o.createdAt,
      })
      .from(o)
      .where(
        and(eq(o.target, "webhook"), like(o.idempotencyKey, `${deliveryKey(workspaceId, id)}%`)),
      )
      .orderBy(desc(o.id))
      .limit(15),
  );
  return rows.map((row) => ({
    eventId: row.key.slice(deliveryKey(workspaceId, id).length),
    type: row.type,
    attemptedAt: row.sentAt,
    status:
      row.status === "sent"
        ? "delivered"
        : row.status === "dead"
          ? "failed"
          : row.status === "dropped"
            ? "skipped"
            : row.attempts
              ? "retrying"
              : "queued",
  }));
}

export function* enqueueWorkspaceWebhookSteps(q: Q, source: EventInput): Steps<void> {
  const item = yield* getWorkItemSteps(q, source.itemId);
  if (
    !item?.sessionKey ||
    !item.linearProjectId ||
    item.cancelRequested ||
    item.state === "cancelled" ||
    !identifier.test(item.linearIdentifier) ||
    !uuid.test(item.linearIssueId) ||
    !uuid.test(item.linearProjectId)
  )
    return;
  const { linearSession, workspace, linearProjectTeam } = q.t;
  const owner = yield* q.one(
    q.orm
      .select({ workspaceId: workspace.id })
      .from(linearSession)
      .innerJoin(workspace, eq(workspace.linearOrganizationId, linearSession.organizationId))
      .innerJoin(
        linearProjectTeam,
        and(
          eq(linearProjectTeam.workspaceId, workspace.id),
          eq(linearProjectTeam.projectId, item.linearProjectId),
          eq(linearProjectTeam.teamId, linearSession.teamId),
        ),
      )
      .where(
        and(
          eq(linearSession.sessionId, item.sessionKey),
          eq(linearSession.issueId, item.linearIssueId),
        ),
      ),
  );
  if (!owner) return;
  const { workspaceId } = owner;
  let data: WebhookEnvelope["data"];
  let identity: string;
  if (source.type === "question.opened") {
    identity = source.questionId;
    data = {
      issue_id: item.linearIssueId,
      issue_key: item.linearIdentifier,
      question_id: source.questionId,
      url: `https://linear.app/issue/${item.linearIdentifier}`,
    };
  } else {
    if (
      !/^[0-9a-f]{40}$/.test(source.head) ||
      item.acceptedHead !== source.head ||
      !Number.isSafeInteger(source.pullNumber) ||
      source.pullNumber < 1 ||
      !/^https:\/\/github\.com\/[A-Za-z0-9_-]+\/[A-Za-z0-9._-]+\/pull\/[1-9][0-9]*$/.test(
        source.url,
      ) ||
      !source.url.endsWith(`/${source.pullNumber}`)
    )
      return;
    identity = source.head;
    data = {
      issue_id: item.linearIssueId,
      issue_key: item.linearIdentifier,
      pull_number: source.pullNumber,
      head: source.head,
      url: source.url,
    };
  }
  const eventId = createHash("sha256")
    .update(JSON.stringify([workspaceId, item.id, source.type, identity]))
    .digest("hex");
  const event: WebhookEnvelope = {
    version: 1,
    id: eventId,
    type: source.type,
    occurred_at: new Date(source.now).toISOString(),
    workspace_id: workspaceId,
    project_id: item.linearProjectId,
    data,
  };
  for (const subscription of yield* workspaceWebhooksSteps(q, workspaceId)) {
    if (
      !subscription.enabled ||
      !subscription.verified ||
      subscription.projectId !== item.linearProjectId ||
      !subscription.events.includes(source.type)
    )
      continue;
    const idempotencyKey = deliveryKey(workspaceId, subscription.id) + eventId;
    const payload: WebhookDelivery = {
      subscriptionId: subscription.id,
      revision: subscription.revision,
      itemId: item.id,
      event,
    };
    yield* enqueueOutboxOnceSteps(q, {
      target: "webhook",
      op: source.type,
      idempotencyKey,
      orderingKey: idempotencyKey,
      now: source.now,
      maxAttempts: 5,
      payload,
    });
  }
}
