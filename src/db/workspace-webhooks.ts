import { createHash } from "node:crypto";
import { and, asc, desc, eq, isNull, like } from "drizzle-orm";
import { enqueueOutboxOnceSteps } from "./outbox";
import { dashboardIssuePath, dashboardPath } from "../dashboard-links";
import { getWorkItemSteps } from "./items";
import { isActionableWait, RISK_WAIT_REASON, type WaitShape } from "./waits";
import { readSettingSteps, updateSettingSteps } from "./settings";
import { workspaceMemberUsableWhere } from "./workspace";
import { MAX_WORK_ITEM_PROJECT_LENGTH } from "../core";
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
  /** One project, or null for all work in the workspace. */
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
  /**
   * The item's project: the Linear project for work from a Linear issue, or the item's own plain
   * project field for work with no issue. Null when it has none.
   */
  project_id: string | null;
  data: {
    /** The Paws work item, named for every event. */
    item_id: string;
    /** The item's readable key: its issue's key, or its id for work with no issue. */
    item_key: string;
    /** The item's page in Paws: a dashboard path when queued, a full address when sent. */
    item_url: string;
    /** The issue the work came from. Absent for work that has no issue. */
    issue_id?: string;
    issue_key?: string;
    /**
     * Where the event's subject lives: the pull request on GitHub, the Linear issue, or for work
     * with no issue the item's page in Paws (a dashboard path when queued, a full address when sent).
     */
    url: string;
    /**
     * For `question.opened`: where the person answers or decides the wait in Paws. A dashboard
     * path when queued, a full address when sent.
     */
    answer_url?: string;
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
/** A plain project id as a work item keeps it: trimmed, printable and of bounded length. */
const plainProject = (id: string) =>
  id.length <= MAX_WORK_ITEM_PROJECT_LENGTH &&
  id === id.trim() &&
  [...id].every((c) => c.charCodeAt(0) >= 32 && c.charCodeAt(0) !== 127);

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
        id: workItem.projectId,
        name: workItem.projectName,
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

/** The work item fields that decide which workspace and project scope its events belong to. */
export type WebhookItemScopeInput = {
  id: string;
  sessionKey: string | null;
  linearIssueId: string | null;
  projectId: string | null;
};

/**
 * The workspace a work item belongs to, and whether its project counts for a subscription bound
 * to one project. A subscription with no project needs only the workspace.
 *
 * Work from a Linear issue belongs to the workspace of its Linear session's organization, and its
 * project counts when the workspace has seen it on the session's team. Work with no issue belongs
 * to the workspace it was saved in through the start command. Older work with no start record
 * belongs to the workspace its owner, the person who started it, is a usable member of; when that
 * is not exactly one workspace the item has none and sends nothing. Its project is its own plain
 * field, so it counts whenever it is set.
 */
export function* webhookItemScopeSteps(
  q: Q,
  item: WebhookItemScopeInput,
): Steps<{ workspaceId: string; mapped: boolean } | null> {
  if (item.linearIssueId === null) {
    const workspaceId = yield* ownerWorkspaceSteps(q, item.id);
    if (workspaceId === null) return null;
    return { workspaceId, mapped: item.projectId !== null };
  }
  if (item.sessionKey === null) return null;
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
  if (!item.projectId || owner.teamId === null)
    return { workspaceId: owner.workspaceId, mapped: false };
  const mapping = yield* q.one(
    q.orm
      .select({ projectId: linearProjectTeam.projectId })
      .from(linearProjectTeam)
      .where(
        and(
          eq(linearProjectTeam.workspaceId, owner.workspaceId),
          eq(linearProjectTeam.projectId, item.projectId),
          eq(linearProjectTeam.teamId, owner.teamId),
        ),
      )
      .limit(1),
  );
  return { workspaceId: owner.workspaceId, mapped: mapping !== undefined };
}

/**
 * The workspace of work with no issue: the one its start record names, for work saved through the
 * start command. Older work with no start record falls back to the one workspace its owner may
 * use, or null when there is none or more than one.
 */
function* ownerWorkspaceSteps(q: Q, itemId: string): Steps<string | null> {
  const { workItem, workspaceMember, workStart } = q.t;
  const started = yield* q.one(
    q.orm
      .select({ workspaceId: workStart.workspaceId })
      .from(workStart)
      .where(eq(workStart.itemId, itemId)),
  );
  if (started) return started.workspaceId;
  const rows = yield* q.all(
    q.orm
      .select({ workspaceId: workspaceMember.workspaceId })
      .from(workItem)
      .innerJoin(workspaceMember, eq(workspaceMember.userId, workItem.ownerUserId))
      .where(and(eq(workItem.id, itemId), workspaceMemberUsableWhere(workspaceMember)))
      .orderBy(asc(workspaceMember.workspaceId))
      .limit(2),
  );
  return rows.length === 1 ? rows[0]!.workspaceId : null;
}

/** True when a subscription's project choice covers an event from this project. */
export const webhookCoversProject = (
  subscription: Pick<WebhookSubscription, "projectId">,
  projectId: string | null,
  mapped: boolean,
) => subscription.projectId === null || (mapped && subscription.projectId === projectId);

function* actionableQuestionSteps(
  q: Q,
  item: { id: string; sessionId: string },
  questionId: string,
  status: "open" | "answered",
): Steps<WaitShape | null> {
  const { question } = q.t;
  // The question must still be the one Paws stored for this item's current session.
  const row = yield* q.one(
    q.orm
      .select({ kind: question.kind, reason: question.reason })
      .from(question)
      .where(
        and(
          eq(question.id, questionId),
          eq(question.itemId, item.id),
          eq(question.sessionId, item.sessionId),
          eq(question.status, status),
          isNull(question.cancelledAt),
        ),
      ),
  );
  return row !== undefined && isActionableWait(row) ? row : null;
}

/** A risk approval is decided on its card on the item page; other waits on the question page. */
const answerPath = (itemId: string, questionId: string, wait: WaitShape) =>
  wait.kind === "link" && wait.reason === RISK_WAIT_REASON
    ? `${dashboardIssuePath(itemId)}#risk`
    : dashboardPath(`/questions/${encodeURIComponent(questionId)}`);

/**
 * The envelope as it is sent: the item and answer links become full addresses on this Paws
 * server. Other fields are unchanged, so the event id and its signature cover the same event.
 */
export function webhookEnvelopeForOrigin(event: WebhookEnvelope, origin: string): WebhookEnvelope {
  const base = origin.replace(/\/+$/, "");
  const full = (link: string) => (link.startsWith("/") ? `${base}${link}` : link);
  return {
    ...event,
    data: {
      ...event.data,
      // Events queued before the item fields existed name no item page.
      ...(event.data.item_url === undefined ? {} : { item_url: full(event.data.item_url) }),
      ...(event.data.answer_url === undefined ? {} : { answer_url: full(event.data.answer_url) }),
      // Work with no issue links to its page in Paws, queued as a dashboard path.
      url: full(event.data.url),
    },
  };
}

export function* enqueueWorkspaceWebhookSteps(q: Q, source: EventInput): Steps<void> {
  const item = yield* getWorkItemSteps(q, source.itemId);
  // A failure also sets cancelRequested, so the two events for an ended item skip that gate.
  const ended = source.type === "item.failed" || source.type === "item.cancelled";
  if (!item || (!ended && (item.cancelRequested || item.state === "cancelled"))) return;
  const issueKey = item.linearIdentifier;
  const issueId = item.linearIssueId;
  const projectId = item.projectId || null;
  // Work from a Linear issue names the issue as before. Work with no issue names only the item.
  const fromLinear = issueId !== null;
  if (
    fromLinear
      ? !item.sessionKey ||
        issueKey === null ||
        !identifier.test(issueKey) ||
        !uuid.test(issueId) ||
        (projectId !== null && !uuid.test(projectId))
      : projectId !== null && !plainProject(projectId)
  )
    return;
  const scope = yield* webhookItemScopeSteps(q, {
    id: item.id,
    sessionKey: item.sessionKey,
    linearIssueId: issueId,
    projectId,
  });
  if (!scope) return;
  const { workspaceId } = scope;
  const itemUrl = dashboardIssuePath(item.id);
  const issue = {
    item_id: item.id,
    item_key: item.key,
    item_url: itemUrl,
    ...(fromLinear ? { issue_id: issueId, issue_key: issueKey! } : {}),
  };
  // Where the work lives: the Linear issue, or the item's page in Paws for work with no issue.
  const linearUrl = fromLinear ? `https://linear.app/issue/${issueKey}` : itemUrl;
  let data: WebhookEnvelope["data"];
  let identity: string;
  switch (source.type) {
    case "question.opened":
    case "question.answered": {
      // Only a wait that needs a person announces itself, so every answer had an opening.
      const wait = yield* actionableQuestionSteps(
        q,
        item,
        source.questionId,
        source.type === "question.answered" ? "answered" : "open",
      );
      if (wait === null) return;
      identity = source.questionId;
      data = {
        ...issue,
        question_id: source.questionId,
        url: linearUrl,
        ...(source.type === "question.opened"
          ? { answer_url: answerPath(item.id, source.questionId, wait) }
          : {}),
      };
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
