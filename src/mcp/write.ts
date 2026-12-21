import { dashboardIssuePath } from "../dashboard-links";
import {
  auditWorkspaceAccessSteps,
  WorkStartKeyTakenError,
  type Db,
  type Q,
  type Steps,
} from "../db";
import type { RuntimeReadScope, WriteErrorCode, WriteToolName } from "./contract";

/** What one write operation answers: its output and the work item, or a fixed error. */
export type WriteOutcome<T> =
  | { ok: true; output: T; itemId: string }
  | { ok: false; code: WriteErrorCode; itemId?: string | null };

/** Options every write operation takes. */
export interface WriteOptions {
  /** The configured https origin, for the work item's address; null gives a dashboard path. */
  origin?: string | null;
  now?: number;
}

export const refuse = (code: WriteErrorCode): WriteOutcome<never> => ({ ok: false, code });

/** The work item's page in the dashboard. */
export function workAddress(origin: string | null | undefined, key: string): string {
  const path = dashboardIssuePath(key);
  return origin ? `${origin.replace(/\/+$/, "")}${path}` : path;
}

type AuditEntry = {
  tool: WriteToolName;
  itemId: string | null;
  /** Null for an accepted call. A fixed code, never text from the call. */
  error: WriteErrorCode | "insufficient_scope" | null;
  now: number;
};

/**
 * One audit record for one write call: the connection, the member, the tool, the result and the
 * work item when there is one. It holds ids and fixed codes only: no token, brief or agent text.
 */
export function* auditMcpWriteSteps(q: Q, scope: RuntimeReadScope, entry: AuditEntry): Steps<void> {
  yield* auditWorkspaceAccessSteps(q, {
    workspaceId: scope.workspaceId,
    userId: scope.userId,
    action: entry.error === null ? "mcp.write.accepted" : "mcp.write.refused",
    subject: JSON.stringify({
      connection: scope.grantId,
      tool: entry.tool,
      item: entry.itemId,
      error: entry.error,
    }),
    now: entry.now,
  });
}

/**
 * The write core. Runs one write operation and its audit record in one transaction, so an
 * accepted call is never saved without its record. A save that lost a race for its
 * idempotency key runs once more and returns the winner. Any other failure is `unavailable`.
 */
export async function runMcpWrite<T>(
  store: Db,
  scope: RuntimeReadScope,
  tool: WriteToolName,
  now: number,
  operation: (q: Q) => Steps<WriteOutcome<T>>,
): Promise<WriteOutcome<T>> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await store.transaction(function* (q) {
        const outcome = yield* operation(q);
        yield* auditMcpWriteSteps(q, scope, {
          tool,
          itemId: outcome.itemId ?? null,
          error: outcome.ok ? null : outcome.code,
          now,
        });
        return outcome;
      });
    } catch (caught) {
      if (!(caught instanceof WorkStartKeyTakenError)) break;
    }
  }
  return refuseMcpWrite(store, scope, tool, now, "unavailable");
}

/** Refuse a write call before its operation runs, with its audit record. */
export async function refuseMcpWrite(
  store: Db,
  scope: RuntimeReadScope,
  tool: WriteToolName,
  now: number,
  code: WriteErrorCode,
): Promise<WriteOutcome<never>> {
  await store.run((q) => auditMcpWriteSteps(q, scope, { tool, itemId: null, error: code, now }));
  return refuse(code);
}
