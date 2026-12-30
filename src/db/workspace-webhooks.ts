import { createHash } from "node:crypto";
import { and, asc, desc, eq, isNull, like } from "drizzle-orm";
import { enqueueOutboxOnceSteps } from "./outbox";
import { dashboardIssuePath, dashboardPath } from "../dashboard-links";
import { savedSourceUrl } from "./visual-reviews";
import { mcpStartRequestSteps } from "./mcp-start-requests";
import { workStartSteps } from "./work-start";
import { getLinkAskSteps } from "./link-asks";
import { questionRowByIdSteps } from "./question-rows";
import { getWorkItemSteps, type WorkItemRecord } from "./items";
import { isActionableWait, RISK_WAIT_REASON, type WaitShape } from "./waits";
import { readSettingSteps, updateSettingSteps } from "./settings";
import { ownerWorkspaceSteps } from "./item-workspace";
import { filedIssueOriginsSteps } from "./item-filed-issues";
import { ITEM_DEPENDENCY } from "./task-blocks";
import {
  LINEAR_PROVIDER as PROJECT_TRACKER,
  MAX_WORK_ITEM_PROJECT_LENGTH,
  hostAddress,
  isIssueKey,
  readHostAddress,
} from "../core";
import type { Q, Steps } from "./db";

export { PROJECT_TRACKER };
export const WEBHOOK_EVENT_TYPES = [
  "question.opened",
  "question.answered",
  "needs_input.reminder",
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
  projectId: string | null;
  events: WebhookEventType[];
  revision: number;
  verified: boolean;
  enabled: boolean;
  encryptedSecret: string;
};
type EventInput = { itemId: string; now: number } & (
  | { type: "needs_input.reminder"; questionId: string | null; since: number }
  | { type: "question.opened" | "question.answered"; questionId: string }
  | { type: "pull_request.opened"; url: string | null; pullNumber: number }
  | { type: "pull_request.ready"; url: string | null; pullNumber: number; head: string }
  | { type: "pull_request.merged"; url: string | null; pullNumber: number; mergeSha: string | null }
  | { type: "item.failed"; reason: string; version: number }
  | { type: "item.cancelled" }
);
export type WebhookEnvelope = {
  version: 1;
  id: string;
  type: WebhookEventType;
  occurred_at: string;
  workspace_id: string;
  project_id: string | null;
  data: {
    item_id: string;
    item_key: string;
    item_url: string;
    issue_id?: string;
    issue_key?: string;
    url: string;
    answer_url?: string;
    question_id?: string;
    requested_at?: number;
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
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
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

export function projectTables(q: Q) {
  const { linearProjectTeam: team, workspace, linearSession: session, workItem } = q.t;
  return { team, workspace, session, workItem, organization: workspace.linearOrganizationId };
}
export function* webhookProjectOptionsSteps(q: Q, workspaceId: string) {
  const { team, workspace, session: linked, workItem, organization } = projectTables(q);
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
      .innerJoin(linked, eq(workItem.sessionKey, linked.sessionId))
      .innerJoin(workspace, eq(organization, linked.organizationId))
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
// Security: Only the plain address of this pull request on the code host leaves Paws, nothing after it.
const pull = <T extends { url: string | null; pullNumber: number }>(
  source: T,
): source is T & { url: string } => {
  if (!Number.isSafeInteger(source.pullNumber) || source.pullNumber < 1 || !source.url)
    return false;
  const repository = readHostAddress("change", source.url)?.repository;
  return (
    repository !== undefined &&
    source.url === hostAddress("change", { repository, number: source.pullNumber })
  );
};

export type WebhookItemScopeInput = {
  id: string;
  sessionKey: string | null;
  linearIssueId: string | null;
  projectId: string | null;
};

// Security: A workspace subscription cannot prove membership in a follow-up’s source team.
function* restrictedOriginSteps(q: Q, itemId: string): Steps<boolean> {
  const seen = new Set<string>();
  const pending = [itemId];
  for (const id of pending) {
    if (seen.has(id)) continue;
    seen.add(id);
    for (const link of yield* filedIssueOriginsSteps(q, ITEM_DEPENDENCY, id)) {
      const parent = yield* getWorkItemSteps(q, link.itemId);
      if (
        !parent ||
        parent.sessionKey ||
        parent.linearIssueId ||
        parent.issue?.provider === PROJECT_TRACKER
      )
        return true;
      pending.push(parent.id);
    }
  }
  return false;
}

export function* webhookItemScopeSteps(
  q: Q,
  item: WebhookItemScopeInput,
): Steps<{ workspaceId: string; mapped: boolean } | null> {
  if (item.linearIssueId === null) {
    if (yield* restrictedOriginSteps(q, item.id)) return null;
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
  // Invariant: The question must still be the one Paws stored for this item's current session.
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

export function* reminderTargetSteps(
  q: Q,
  item: WorkItemRecord,
  questionId: string | null,
  since: number,
) {
  if (item.cancelRequested) return null;
  const path = dashboardIssuePath(item.id);
  if (questionId === null) {
    if (item.state !== "proposed") return null;
    const request = yield* mcpStartRequestSteps(q, item.id);
    if (!request || request.resolution !== null || request.requestedAt !== since) return null;
    const start = yield* workStartSteps(q, item.id);
    return start?.version === request.version && start.workspaceId === request.workspaceId
      ? path
      : null;
  }
  const question = yield* questionRowByIdSteps(q, questionId);
  if (
    !question ||
    question.itemId !== item.id ||
    question.sessionId !== item.sessionId ||
    question.status !== "open" ||
    question.cancelledAt !== null ||
    question.createdAt !== since ||
    question.reason !== RISK_WAIT_REASON ||
    (question.runId !== null && question.runId !== item.currentRunId)
  )
    return null;
  const ask = yield* getLinkAskSteps(q, questionId);
  return ask?.kind === "risk" && ask.closedAt === null ? path + "#risk" : null;
}

const answerPath = (itemId: string, questionId: string, wait: WaitShape) =>
  wait.kind === "link" && wait.reason === RISK_WAIT_REASON
    ? `${dashboardIssuePath(itemId)}#risk`
    : dashboardPath(`/questions/${encodeURIComponent(questionId)}`);

/* Why: The envelope as it is sent: the item and answer links become full addresses on this Paws server. Other fields are unchanged, so the event id and its signature cover the same event. */
export function webhookEnvelopeForOrigin(event: WebhookEnvelope, origin: string): WebhookEnvelope {
  const base = origin.replace(/\/+$/, "");
  const full = (link: string) => (link.startsWith("/") ? `${base}${link}` : link);
  return {
    ...event,
    data: {
      ...event.data,
      item_url: full(event.data.item_url),
      ...(event.data.answer_url === undefined ? {} : { answer_url: full(event.data.answer_url) }),
      url: full(event.data.url),
    },
  };
}

export function* enqueueWorkspaceWebhookSteps(q: Q, source: EventInput): Steps<void> {
  const item = yield* getWorkItemSteps(q, source.itemId);
  // Why: A failure also sets cancelRequested, so the two events for an ended item skip that gate.
  const ended = source.type === "item.failed" || source.type === "item.cancelled";
  if (!item || (!ended && (item.cancelRequested || item.state === "cancelled"))) return;
  const issueKey = item.linearIdentifier;
  const issueId = item.linearIssueId;
  const projectId = item.projectId || null;
  // Invariant: Work from a Linear issue names the issue as before. Work with no issue names only the item.
  const fromLinear = issueId !== null;
  if (
    fromLinear
      ? !item.sessionKey ||
        issueKey === null ||
        !isIssueKey(issueKey) ||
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

  const url = (fromLinear ? savedSourceUrl(item.issue?.url) : null) ?? itemUrl;
  let data: WebhookEnvelope["data"];
  let identity: string;
  switch (source.type) {
    case "needs_input.reminder": {
      const target = yield* reminderTargetSteps(q, item, source.questionId, source.since);
      if (!target) return;
      identity = source.questionId ?? String(source.since);
      data = {
        ...issue,
        url: target,
        answer_url: target,
        requested_at: source.since,
        ...(source.questionId ? { question_id: source.questionId } : {}),
      };
      break;
    }
    case "question.opened":
    case "question.answered": {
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
        url,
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
      data = { ...issue, reason: source.reason, url };
      break;
    case "item.cancelled":
      if (item.state !== "cancelled") return;
      identity = "cancelled";
      data = { ...issue, url };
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
