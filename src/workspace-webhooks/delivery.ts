import { networkFor } from "../network";
import { and, eq, isNull } from "drizzle-orm";
import {
  getWorkItemSteps,
  isActionableWait,
  reminderTargetSteps,
  OutboxFinalDisposition,
  webhookCoversProject,
  webhookEnvelopeForOrigin,
  webhookItemScopeSteps,
  workspaceWebhooksSteps,
  type Db,
  type OutboxDeliveryContext,
  type OutboxRow,
  type Q,
  type Steps,
  type WebhookDelivery,
  type WebhookSubscription,
} from "../db";
import { openWebhookSecret } from "./admin";
import { postWebhook, type DeliveryTransport } from "./transport";

function* currentSteps(
  q: Q,
  delivery: WebhookDelivery,
  subscription: WebhookSubscription,
): Steps<boolean> {
  const { event } = delivery;
  const { question, itemPullRequest } = q.t;
  const item = yield* getWorkItemSteps(q, delivery.itemId);
  // Why: A failure also sets cancelRequested, so the two events for an ended item skip that gate.
  const ended = event.type === "item.failed" || event.type === "item.cancelled";
  // Invariant: Delivery matches the event to its work item by id. An issue the event names must still be the item's issue, and work with no issue names none.
  if (
    !item ||
    (event.data.item_id !== undefined && event.data.item_id !== item.id) ||
    (item.linearIssueId ?? undefined) !== event.data.issue_id ||
    (item.linearIdentifier ?? undefined) !== event.data.issue_key ||
    (item.projectId || null) !== event.project_id ||
    (!ended && (item.cancelRequested || item.state === "cancelled"))
  )
    return false;
  const scope = yield* webhookItemScopeSteps(q, {
    id: item.id,
    sessionKey: item.sessionKey,
    linearIssueId: item.linearIssueId,
    projectId: event.project_id,
  });
  if (
    scope?.workspaceId !== event.workspace_id ||
    !webhookCoversProject(subscription, event.project_id, scope.mapped)
  )
    return false;
  switch (event.type) {
    case "pull_request.ready":
      return item.acceptedHead === event.data.head;
    case "pull_request.merged":
      return item.state === "merged";
    case "item.failed":
      return item.state === "failed";
    case "item.cancelled":
      return item.state === "cancelled";
    case "pull_request.opened": {
      const recorded = yield* q.one(
        q.orm
          .select({ pullNumber: itemPullRequest.pullNumber })
          .from(itemPullRequest)
          .where(eq(itemPullRequest.itemId, item.id)),
      );
      return recorded?.pullNumber === event.data.pull_number;
    }
    case "needs_input.reminder":
      return (
        event.data.requested_at !== undefined &&
        (yield* reminderTargetSteps(
          q,
          item,
          event.data.question_id ?? null,
          event.data.requested_at,
        )) === event.data.answer_url
      );
    case "question.opened":
    case "question.answered": {
      const questionId = event.data.question_id;
      if (!questionId) return false;
      const answered = event.type === "question.answered";
      if (!answered && (item.state === "merged" || item.state === "completed")) return false;
      const asked = yield* q.one(
        q.orm
          .select({ runId: question.runId, kind: question.kind, reason: question.reason })
          .from(question)
          .where(
            and(
              eq(question.id, questionId),
              eq(question.itemId, item.id),
              eq(question.sessionId, item.sessionId),
              eq(question.status, answered ? "answered" : "open"),
              isNull(question.cancelledAt),
            ),
          ),
      );
      return (
        !!asked &&
        isActionableWait(asked) &&
        (answered || asked.runId === null || asked.runId === item.currentRunId)
      );
    }
  }
}

export function workspaceWebhookDeliverer(options: {
  store: Db;
  secretsDir: string;
  origin: string;
  transport?: DeliveryTransport;
}) {
  const { store } = options;
  return async (row: OutboxRow, context: OutboxDeliveryContext) => {
    const delivery = row.payload as WebhookDelivery;
    const select = () =>
      store.run(function* (q) {
        const entry = (yield* workspaceWebhooksSteps(q, delivery.event.workspace_id)).find(
          (s) => s.id === delivery.subscriptionId,
        );
        if (
          !entry?.enabled ||
          !entry.verified ||
          entry.revision !== delivery.revision ||
          !entry.events.includes(delivery.event.type) ||
          !(yield* currentSteps(q, delivery, entry))
        )
          return null;
        return entry;
      });
    const current = await select();
    if (!current)
      throw new OutboxFinalDisposition(
        "dropped",
        "Webhook subscription or source event is no longer current.",
      );
    let status: number;
    try {
      status = await postWebhook(
        {
          url: current.url,
          id: delivery.event.id,
          timestamp: Date.now(),
          body: JSON.stringify(webhookEnvelopeForOrigin(delivery.event, options.origin)),
          secret: openWebhookSecret(options.secretsDir, delivery.event.workspace_id, current),
          subscriptionId: current.id,
          signal: context.signal,
          beforeSend: async () => !!(await select()) && (await context.isCurrent()),
        },
        { networks: networkFor(options.store)?.addresses, ...options.transport },
      );
    } catch {
      /* Security: Never surface DNS targets, signed headers, or receiver response details through
       * diagnostics.
       */
      if (!(await select()))
        throw new OutboxFinalDisposition(
          "dropped",
          "Webhook subscription or source event is no longer current.",
        );
      throw new Error("Webhook destination was unavailable or failed its security checks.");
    }
    if (status >= 200 && status < 300) return;
    if (status === 429 || status >= 500)
      throw new Error("Webhook receiver is temporarily unavailable.");
    throw new OutboxFinalDisposition("dead", "Webhook receiver rejected the event.");
  };
}
