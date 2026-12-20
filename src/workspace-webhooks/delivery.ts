import { and, eq, isNull } from "drizzle-orm";
import {
  getWorkItemSteps,
  OutboxFinalDisposition,
  workspaceWebhooksSteps,
  type Db,
  type OutboxDeliveryContext,
  type OutboxRow,
  type Q,
  type Steps,
  type WebhookDelivery,
} from "../db";
import { openWebhookSecret } from "./admin";
import { postWebhook, type DeliveryTransport } from "./transport";

function* currentSteps(q: Q, delivery: WebhookDelivery): Steps<boolean> {
  const { event } = delivery;
  const { workspace, linearSession, linearProjectTeam, question } = q.t;
  const item = yield* getWorkItemSteps(q, delivery.itemId);
  if (
    !item?.sessionKey ||
    item.linearIssueId !== event.data.issue_id ||
    item.linearIdentifier !== event.data.issue_key ||
    item.linearProjectId !== event.project_id ||
    item.cancelRequested ||
    item.state === "cancelled"
  )
    return false;
  const binding = yield* q.one(
    q.orm
      .select({ workspace: workspace.id })
      .from(workspace)
      .innerJoin(linearSession, eq(linearSession.organizationId, workspace.linearOrganizationId))
      .innerJoin(
        linearProjectTeam,
        and(
          eq(linearProjectTeam.workspaceId, workspace.id),
          eq(linearProjectTeam.projectId, event.project_id),
          eq(linearProjectTeam.teamId, linearSession.teamId),
        ),
      )
      .where(
        and(
          eq(workspace.id, event.workspace_id),
          eq(linearSession.sessionId, item.sessionKey),
          eq(linearSession.issueId, event.data.issue_id),
        ),
      )
      .limit(1),
  );
  if (!binding) return false;
  if (event.type === "pull_request.ready") return item.acceptedHead === event.data.head;
  const questionId = event.data.question_id;
  if (!questionId || item.state === "merged" || item.state === "completed") return false;
  const open = yield* q.one(
    q.orm
      .select({ runId: question.runId, kind: question.kind })
      .from(question)
      .where(
        and(
          eq(question.id, questionId),
          eq(question.itemId, item.id),
          eq(question.status, "open"),
          isNull(question.cancelledAt),
        ),
      ),
  );
  return (
    !!open &&
    (open.kind === "agent" || open.kind === "clarification") &&
    (open.runId === null || open.runId === item.currentRunId)
  );
}

export function workspaceWebhookDeliverer(options: {
  store: Db;
  secretsDir: string;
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
          entry.projectId !== delivery.event.project_id ||
          !entry.events.includes(delivery.event.type) ||
          !(yield* currentSteps(q, delivery))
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
          body: JSON.stringify(delivery.event),
          secret: openWebhookSecret(options.secretsDir, delivery.event.workspace_id, current),
          subscriptionId: current.id,
          signal: context.signal,
          beforeSend: async () => !!(await select()) && (await context.isCurrent()),
        },
        options.transport,
      );
    } catch {
      // Never surface DNS targets, signed headers, or receiver response details through diagnostics.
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
