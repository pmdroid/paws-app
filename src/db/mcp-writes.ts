import { storedRow } from "./stored-row";
import type { WorkItemState } from "../core";
import type { McpWriteStatus } from "./schema-pg";
import { and, desc, eq, isNull, or } from "drizzle-orm";
import { itemKeySql } from "./item-key";
import type { Q, Steps } from "./db";
import { mcpWriteRequest as requestTable } from "./schema-pg";

export { MCP_WRITE_STATUSES } from "./schema-pg";
export type { McpWriteStatus };

export type McpWriteAction = "pause" | "resume" | "stop";

export type McpWriteRequestRow = {
  id: string;
  workspaceId: string;
  grantId: string;
  userId: string;
  action: McpWriteAction;
  idempotencyKey: string;
  workId: string;
  workItemId: string | null;
  repository: string | null;
  state: WorkItemState | null;
  expectedVersion: number;
  runId: string | null;
  sessionGeneration: number | null;
  status: McpWriteStatus;
  reason: string | null;
  preApproved: boolean;
  createdAt: number;
  decidedAt: number | null;
  decidedBy: string | null;
};

export type McpPreApprovalRow = {
  action: McpWriteAction;
  repository: string;
  createdAt: number;
};

function requestRow(row: typeof requestTable.$inferSelect): McpWriteRequestRow {
  return {
    ...storedRow(requestTable, row, row.id),
    action: row.action as McpWriteAction,
    preApproved: row.preApproved === 1,
  };
}

export function* insertMcpWriteRequestSteps(
  q: Q,
  row: Omit<McpWriteRequestRow, "decidedAt" | "decidedBy" | "preApproved">,
): Steps<McpWriteRequestRow> {
  const r = q.t.mcpWriteRequest;
  yield* q.exec(
    q.orm
      .insert(r)
      .values({ ...row, preApproved: 0 })
      .onConflictDoNothing({ target: [r.grantId, r.idempotencyKey] }),
  );
  return (yield* mcpWriteRequestForKeySteps(q, row.grantId, row.idempotencyKey))!;
}

export function* mcpWriteRequestForKeySteps(
  q: Q,
  grantId: string,
  idempotencyKey: string,
): Steps<McpWriteRequestRow | null> {
  const r = q.t.mcpWriteRequest;
  const row = yield* q.one(
    q.orm
      .select()
      .from(r)
      .where(and(eq(r.grantId, grantId), eq(r.idempotencyKey, idempotencyKey))),
  );
  return row ? requestRow(row) : null;
}

export function* mcpWriteRequestSteps(q: Q, id: string): Steps<McpWriteRequestRow | null> {
  const r = q.t.mcpWriteRequest;
  const row = yield* q.one(q.orm.select().from(r).where(eq(r.id, id)));
  return row ? requestRow(row) : null;
}

export function* listMcpWriteRequestsSteps(
  q: Q,
  workspaceId: string,
  userId: string,
  limit: number,
): Steps<McpWriteRequestRow[]> {
  const r = q.t.mcpWriteRequest;
  const rows = yield* q.all(
    q.orm
      .select()
      .from(r)
      .where(and(eq(r.workspaceId, workspaceId), eq(r.userId, userId)))
      .orderBy(desc(r.createdAt), desc(r.id))
      .limit(limit),
  );
  return rows.map(requestRow);
}

export function* claimMcpWriteRequestSteps(
  q: Q,
  input: { id: string; decidedBy: string; preApproved: boolean; now: number },
): Steps<boolean> {
  const r = q.t.mcpWriteRequest;
  const claimed = yield* q.all(
    q.orm
      .update(r)
      .set({
        decidedAt: input.now,
        decidedBy: input.decidedBy,
        preApproved: input.preApproved ? 1 : 0,
      })
      .where(and(eq(r.id, input.id), eq(r.status, "requested"), isNull(r.decidedAt)))
      .returning({ id: r.id }),
  );
  return claimed.length > 0;
}

export function* releaseMcpWriteRequestSteps(q: Q, id: string): Steps<void> {
  const r = q.t.mcpWriteRequest;
  yield* q.exec(
    q.orm
      .update(r)
      .set({ decidedAt: null, decidedBy: null, preApproved: 0 })
      .where(and(eq(r.id, id), eq(r.status, "requested"))),
  );
}

export function* finishMcpWriteRequestSteps(
  q: Q,
  input: { id: string; status: Exclude<McpWriteStatus, "requested">; reason: string | null },
): Steps<void> {
  const r = q.t.mcpWriteRequest;
  yield* q.exec(
    q.orm
      .update(r)
      .set({ status: input.status, reason: input.reason })
      .where(and(eq(r.id, input.id), eq(r.status, "requested"))),
  );
}

export function* mcpWorkItemIdsSteps(q: Q, workId: string): Steps<string[]> {
  const { workItem } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ id: workItem.id })
      .from(workItem)
      .where(
        or(
          eq(workItem.id, workId),
          eq(workItem.issueKey, workId),
          eq(itemKeySql(workItem), workId),
        ),
      )
      .orderBy(desc(workItem.createdAt), desc(workItem.id)),
  );
  return rows.map((row) => row.id);
}

export function* listMcpPreApprovalsSteps(
  q: Q,
  workspaceId: string,
  userId: string,
): Steps<McpPreApprovalRow[]> {
  const p = q.t.mcpPreApproval;
  const rows = yield* q.all(
    q.orm
      .select({ action: p.action, repository: p.repository, createdAt: p.createdAt })
      .from(p)
      .where(and(eq(p.workspaceId, workspaceId), eq(p.userId, userId)))
      .orderBy(p.repository, p.action),
  );
  return rows.map((row) => ({ ...row, action: row.action as McpWriteAction }));
}

export function* hasMcpPreApprovalSteps(
  q: Q,
  input: { workspaceId: string; userId: string; action: McpWriteAction; repository: string },
): Steps<boolean> {
  const p = q.t.mcpPreApproval;
  const row = yield* q.one(
    q.orm
      .select({ action: p.action })
      .from(p)
      .where(
        and(
          eq(p.workspaceId, input.workspaceId),
          eq(p.userId, input.userId),
          eq(p.action, input.action),
          eq(p.repository, input.repository),
        ),
      ),
  );
  return row !== undefined;
}

export function* addMcpPreApprovalSteps(
  q: Q,
  input: {
    workspaceId: string;
    userId: string;
    action: McpWriteAction;
    repository: string;
    now: number;
  },
): Steps<void> {
  const p = q.t.mcpPreApproval;
  yield* q.exec(
    q.orm
      .insert(p)
      .values({
        workspaceId: input.workspaceId,
        userId: input.userId,
        action: input.action,
        repository: input.repository,
        createdAt: input.now,
      })
      .onConflictDoNothing(),
  );
}

export function* removeMcpPreApprovalSteps(
  q: Q,
  input: { workspaceId: string; userId: string; action: McpWriteAction; repository: string },
): Steps<boolean> {
  const p = q.t.mcpPreApproval;
  const removed = yield* q.all(
    q.orm
      .delete(p)
      .where(
        and(
          eq(p.workspaceId, input.workspaceId),
          eq(p.userId, input.userId),
          eq(p.action, input.action),
          eq(p.repository, input.repository),
        ),
      )
      .returning({ action: p.action }),
  );
  return removed.length > 0;
}
