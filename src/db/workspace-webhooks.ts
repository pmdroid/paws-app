import { createHash } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, like } from "drizzle-orm";
import { enqueueOutboxOnceSteps } from "./outbox";
import { getWorkItemSteps } from "./items";
import { readSettingSteps, updateSettingSteps } from "./settings";
import type { Q, Steps } from "./db";

export const WEBHOOK_EVENT_TYPES = [
  "question.opened",
  "question.answered",
  "pull_request.opened",
  "pull_request.ready",
  "pull_request.merged",
  "item.failed",
  "item.cancelled",
] as const;
export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];
export type WebhookSubscription = {
  id: string;
  url: string;
  /** One Linear project, or null for every issue in the workspace. */
  projectId: string | null;
  events: WebhookEventType[];
  revision: number;
  verified: boolean;
  enabled: boolean;
  encryptedSecret: string;
};
type EventInput = { itemId: string; now: number } & (
  | { type: "question.opened" | "question.answered"; questionId: string }
  | { type: "pull_request.opened"; url: string; pullNumber: number }
  | { type: "pull_request.ready"; url: string; pullNumber: number; head: string }
  | { type: "pull_request.merged"; url: string; pullNumber: number; mergeSha: string | null }
  | { type: "item.failed"; reason: string; version: number }
  | { type: "item.cancelled" }
);
export type WebhookEnvelope = {
  version: 1;
  id: string;
  type: WebhookEventType;
  occurred_at: string;
  workspace_id: string;
  /** Null when the Linear issue has no project. */
  project_id: string | null;
  data: {
    issue_id: string;
    issue_key: string;
    url: string;
    question_id?: string;
    pull_number?: number;
    head?: string;
    merge_sha?: string;
    reason?: string;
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
const decode = (raw: string | null) =>
  raw
    ? (JSON.parse(raw) as WebhookSubscription[]).map((row) => ({
        ...row,
        projectId: row.projectId ?? null,
      }))
    : [];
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

const sha = /^[0-9a-f]{40}$/;
const pullUrl = /^https:\/\/github\.com\/[A-Za-z0-9_-]+\/[A-Za-z0-9._-]+\/pull\/[1-9][0-9]*$/;
const pull = (source: { url: string; pullNumber: number }) =>
  Number.isSafeInteger(source.pullNumber) &&
  source.pullNumber >= 1 &&
  pullUrl.test(source.url) &&
  source.url.endsWith(`/${source.pullNumber}`);

/**
 * The workspace a work item belongs to, through its Linear session's organization, and whether
 * that workspace has seen the item's project on the session's team. A subscription bound to a
 * project needs the mapping; a subscription with no project needs only the workspace.
 */
export function* webhookItemScopeSteps(
  q: Q,
  item: { sessionKey: string; linearIssueId: string; linearProjectId: string | null },
): Steps<{ workspaceId: string; mapped: boolean } | null> {
  const { linearSession, workspace, linearProjectTeam } = q.t;
  const owner = yield* q.one(
    q.orm
      .select({ workspaceId: workspace.id, teamId: linearSession.teamId })
      .from(linearSession)
      .innerJoin(workspace, eq(workspace.linearOrganizationId, linearSession.organizationId))
      .where(
        and(
          eq(linearSession.sessionId, item.sessionKey),
          eq(linearSession.issueId, item.linearIssueId),
        ),
      ),
  );
  if (!owner) return null;
  if (!item.linearProjectId || owner.teamId === null)
    return { workspaceId: owner.workspaceId, mapped: false };
  const mapping = yield* q.one(
    q.orm
      .select({ projectId: linearProjectTeam.projectId })
      .from(linearProjectTeam)
      .where(
        and(
          eq(linearProjectTeam.workspaceId, owner.workspaceId),
          eq(linearProjectTeam.projectId, item.linearProjectId),
          eq(linearProjectTeam.teamId, owner.teamId),
        ),
      )
      .limit(1),
  );
  return { workspaceId: owner.workspaceId, mapped: mapping !== undefined };
}

/** True when a subscription's project choice covers an event from this project. */
export const webhookCoversProject = (
  subscription: Pick<WebhookSubscription, "projectId">,
  projectId: string | null,
  mapped: boolean,
) => subscription.projectId === null || (mapped && subscription.projectId === projectId);

export function* enqueueWorkspaceWebhookSteps(q: Q, source: EventInput): Steps<void> {
  const item = yield* getWorkItemSteps(q, source.itemId);
  // A failure also sets cancelRequested, so the two events for an ended item skip that gate.
  const ended = source.type === "item.failed" || source.type === "item.cancelled";
  if (
    !item?.sessionKey ||
    (!ended && (item.cancelRequested || item.state === "cancelled")) ||
    !identifier.test(item.linearIdentifier) ||
    !uuid.test(item.linearIssueId) ||
    (!!item.linearProjectId && !uuid.test(item.linearProjectId))
  )
    return;
  const projectId = item.linearProjectId || null;
  const scope = yield* webhookItemScopeSteps(q, {
    sessionKey: item.sessionKey,
    linearIssueId: item.linearIssueId,
    linearProjectId: projectId,
  });
  if (!scope) return;
  const { workspaceId } = scope;
  const issue = { issue_id: item.linearIssueId, issue_key: item.linearIdentifier };
  const linearUrl = `https://linear.app/issue/${item.linearIdentifier}`;
  let data: WebhookEnvelope["data"];
  let identity: string;
  switch (source.type) {
    case "question.opened":
    case "question.answered": {
      const { question } = q.t;
      const asked = yield* q.one(
        q.orm
          .select({ id: question.id })
          .from(question)
          .where(
            and(
              eq(question.id, source.questionId),
              eq(question.itemId, item.id),
              eq(question.sessionId, item.sessionKey),
              eq(question.status, source.type === "question.answered" ? "answered" : "open"),
              inArray(question.kind, ["agent", "clarification"]),
              isNull(question.cancelledAt),
            ),
          ),
      );
      if (!asked) return;
      identity = source.questionId;
      data = { ...issue, question_id: source.questionId, url: linearUrl };
      break;
    }
    case "pull_request.ready":
      if (!sha.test(source.head) || item.acceptedHead !== source.head || !pull(source)) return;
      identity = source.head;
      data = { ...issue, pull_number: source.pullNumber, head: source.head, url: source.url };
      break;
    case "pull_request.opened":
      if (!pull(source)) return;
      identity = String(source.pullNumber);
      data = { ...issue, pull_number: source.pullNumber, url: source.url };
      break;
    case "pull_request.merged":
      if (!pull(source) || item.state !== "merged") return;
      identity = String(source.pullNumber);
      data = {
        ...issue,
        pull_number: source.pullNumber,
        ...(source.mergeSha !== null && sha.test(source.mergeSha)
          ? { merge_sha: source.mergeSha }
          : {}),
        url: source.url,
      };
      break;
    case "item.failed":
      if (item.state !== "failed" || !/^[a-z][a-z_]{0,63}$/.test(source.reason)) return;
      identity = String(source.version);
      data = { ...issue, reason: source.reason, url: linearUrl };
      break;
    case "item.cancelled":
      if (item.state !== "cancelled") return;
      identity = "cancelled";
      data = { ...issue, url: linearUrl };
      break;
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
    project_id: projectId,
    data,
  };
  for (const subscription of yield* workspaceWebhooksSteps(q, workspaceId)) {
    if (
      !subscription.enabled ||
      !subscription.verified ||
      !webhookCoversProject(subscription, projectId, scope.mapped) ||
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
