import { and, eq, inArray, isNull } from "drizzle-orm";
import { clearWaitSteps, recordWaitSteps } from "./wait-record";
import type { Q, Steps } from "./db";

export const MCP_START_RESOLUTIONS = [
  "approved",
  "refused",
  "dismissed",
  "revoked",
  "changed",
  "started",
] as const;
export type McpStartResolution = (typeof MCP_START_RESOLUTIONS)[number];

export type McpStartRequestRow = {
  itemId: string;
  workspaceId: string;
  grantId: string;
  userId: string;
  idempotencyKey: string;
  version: number;
  requestedAt: number;
  resolvedAt: number | null;
  resolution: McpStartResolution | null;
  resolvedBy: string | null;
};

function requestRow(row: Omit<McpStartRequestRow, "resolution"> & { resolution: string | null }) {
  return { ...row, resolution: row.resolution as McpStartResolution | null };
}

export function* mcpStartRequestSteps(q: Q, itemId: string): Steps<McpStartRequestRow | null> {
  const r = q.t.mcpStartRequest;
  const row = yield* q.one(q.orm.select().from(r).where(eq(r.itemId, itemId)));
  return row === undefined ? null : requestRow(row);
}

/* Why: Record that a client asked to start the item and the start waits for approval. A pending request stays as it is, so a retry adds nothing; a resolved one opens again for the new ask. */
export function* openMcpStartRequestSteps(
  q: Q,
  input: Omit<McpStartRequestRow, "resolvedAt" | "resolution" | "resolvedBy">,
): Steps<{ request: McpStartRequestRow; opened: boolean }> {
  const r = q.t.mcpStartRequest;
  const current = yield* mcpStartRequestSteps(q, input.itemId);
  if (current !== null && current.resolution === null && current.version === input.version)
    return { request: current, opened: false };
  const values = { ...input, resolvedAt: null, resolution: null, resolvedBy: null };
  if (current === null) yield* q.exec(q.orm.insert(r).values(values));
  else yield* q.exec(q.orm.update(r).set(values).where(eq(r.itemId, input.itemId)));
  if (current) yield* clearWaitSteps(q, input.itemId, "start_request", input.requestedAt);
  yield* recordWaitSteps(
    q,
    { itemId: input.itemId, reason: "start_request", lookAt: null },
    input.requestedAt,
  );
  return { request: (yield* mcpStartRequestSteps(q, input.itemId))!, opened: true };
}

export function* resolveMcpStartRequestSteps(
  q: Q,
  input: {
    itemId: string;
    resolution: McpStartResolution;
    resolvedBy: string | null;
    now: number;
  },
): Steps<boolean> {
  const r = q.t.mcpStartRequest;
  const closed = yield* q.all(
    q.orm
      .update(r)
      .set({ resolution: input.resolution, resolvedBy: input.resolvedBy, resolvedAt: input.now })
      .where(and(eq(r.itemId, input.itemId), isNull(r.resolution)))
      .returning({ itemId: r.itemId }),
  );
  if (closed.length) yield* clearWaitSteps(q, input.itemId, "start_request", input.now);
  return closed.length === 1;
}

export function* closeGrantStartRequestsSteps(
  q: Q,
  grantIds: readonly string[],
  now: number,
): Steps<void> {
  if (grantIds.length === 0) return;
  const r = q.t.mcpStartRequest;
  const closed = yield* q.all(
    q.orm
      .update(r)
      .set({ resolution: "revoked", resolvedAt: now })
      .where(and(inArray(r.grantId, [...grantIds]), isNull(r.resolution)))
      .returning({ itemId: r.itemId }),
  );
  for (const { itemId } of closed) yield* clearWaitSteps(q, itemId, "start_request", now);
}

export function* pendingMcpStartRequestsSteps(
  q: Q,
  workspaceId: string,
  userId: string,
): Steps<McpStartRequestRow[]> {
  const r = q.t.mcpStartRequest;
  const rows = yield* q.all(
    q.orm
      .select()
      .from(r)
      .where(and(eq(r.workspaceId, workspaceId), eq(r.userId, userId), isNull(r.resolution)))
      .orderBy(r.requestedAt, r.itemId),
  );
  return rows.map(requestRow);
}
