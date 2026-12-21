import { and, eq, inArray, isNotNull, notInArray, sql } from "drizzle-orm";
import { TERMINAL_WORK_ITEM_STATES } from "../core";
import type { Q, Steps } from "./db";

/**
 * How a work item came in through MCP: the connection that added it, the client name that
 * connection recorded, and a digest of the first `add_work` request. `clientName` is read through
 * the connection, whose row stays after it is revoked; it is untrusted text.
 */
export type McpWorkOrigin = {
  itemId: string;
  workspaceId: string;
  grantId: string;
  clientId: string | null;
  clientName: string | null;
  /** The member behind the connection. */
  userId: string | null;
  requestDigest: string;
  createdAt: number;
  /** A start that `start_work` asked for and no person has acted on yet. */
  startRequest: { at: number; grantId: string } | null;
};

export type McpWorkOriginInsert = {
  itemId: string;
  workspaceId: string;
  grantId: string;
  requestDigest: string;
  now: number;
};

/** Store that `add_work` saved this item through this connection. Call in the save's transaction. */
export function* insertMcpWorkOriginSteps(q: Q, input: McpWorkOriginInsert): Steps<void> {
  yield* q.exec(
    q.orm.insert(q.t.workMcpOrigin).values({
      itemId: input.itemId,
      workspaceId: input.workspaceId,
      grantId: input.grantId,
      requestDigest: input.requestDigest,
      createdAt: input.now,
    }),
  );
}

function originSelect(q: Q) {
  const o = q.t.workMcpOrigin;
  const g = q.t.mcpGrant;
  const c = q.t.mcpClient;
  return q.orm
    .select({
      itemId: o.itemId,
      workspaceId: o.workspaceId,
      grantId: o.grantId,
      clientId: g.clientId,
      clientName: c.name,
      userId: g.userId,
      requestDigest: o.requestDigest,
      createdAt: o.createdAt,
      startRequestedAt: o.startRequestedAt,
      startRequestedGrantId: o.startRequestedGrantId,
    })
    .from(o)
    .leftJoin(g, eq(g.id, o.grantId))
    .leftJoin(c, and(eq(c.workspaceId, g.workspaceId), eq(c.clientId, g.clientId)));
}

type OriginRow = {
  itemId: string;
  workspaceId: string;
  grantId: string;
  clientId: string | null;
  clientName: string | null;
  userId: string | null;
  requestDigest: string;
  createdAt: number;
  startRequestedAt: number | null;
  startRequestedGrantId: string | null;
};

function originOf(row: OriginRow): McpWorkOrigin {
  const { startRequestedAt, startRequestedGrantId, ...rest } = row;
  return {
    ...rest,
    startRequest:
      startRequestedAt !== null && startRequestedGrantId !== null
        ? { at: startRequestedAt, grantId: startRequestedGrantId }
        : null,
  };
}

/** The MCP origin of one work item, or null when the item was not added through MCP. */
export function* mcpWorkOriginSteps(q: Q, itemId: string): Steps<McpWorkOrigin | null> {
  const row = yield* q.one(originSelect(q).where(eq(q.t.workMcpOrigin.itemId, itemId)));
  return row ? originOf(row) : null;
}

/**
 * The MCP origins of many work items in one query, keyed by item id. Items that were not added
 * through MCP have no entry.
 */
export function* mcpWorkOriginsSteps(
  q: Q,
  itemIds: readonly string[],
): Steps<Map<string, McpWorkOrigin>> {
  const origins = new Map<string, McpWorkOrigin>();
  if (itemIds.length === 0) return origins;
  const rows = yield* q.all(
    originSelect(q).where(inArray(q.t.workMcpOrigin.itemId, [...new Set(itemIds)])),
  );
  for (const row of rows) origins.set(row.itemId, originOf(row));
  return origins;
}

/**
 * How many unfinished work items a member added through MCP, across all their connections in the
 * workspace. Proposed items count; items in a terminal state do not.
 */
export function* unfinishedMcpWorkCountSteps(
  q: Q,
  workspaceId: string,
  userId: string,
): Steps<number> {
  const o = q.t.workMcpOrigin;
  const g = q.t.mcpGrant;
  const w = q.t.workItem;
  const row = yield* q.one(
    q.orm
      .select({ count: sql<number>`count(*)::int` })
      .from(o)
      .innerJoin(g, eq(g.id, o.grantId))
      .innerJoin(w, eq(w.id, o.itemId))
      .where(
        and(
          eq(o.workspaceId, workspaceId),
          eq(g.userId, userId),
          notInArray(w.state, [...TERMINAL_WORK_ITEM_STATES]),
        ),
      ),
  );
  return Number(row?.count ?? 0);
}

/**
 * Record that `start_work` asked to start an item through this connection. The first request is
 * kept; a later one changes nothing. Returns false when the item was not added through MCP.
 */
export function* requestMcpWorkStartSteps(
  q: Q,
  input: { itemId: string; grantId: string; now: number },
): Steps<boolean> {
  const o = q.t.workMcpOrigin;
  const found = yield* q.one(
    q.orm.select({ itemId: o.itemId }).from(o).where(eq(o.itemId, input.itemId)),
  );
  if (!found) return false;
  yield* q.exec(
    q.orm
      .update(o)
      .set({ startRequestedAt: input.now, startRequestedGrantId: input.grantId })
      .where(and(eq(o.itemId, input.itemId), sql`${o.startRequestedAt} IS NULL`)),
  );
  return true;
}

/** Clear a waiting start request, when a person starts or dismisses the item. */
export function* clearMcpWorkStartRequestSteps(q: Q, itemId: string): Steps<void> {
  const o = q.t.workMcpOrigin;
  yield* q.exec(
    q.orm
      .update(o)
      .set({ startRequestedAt: null, startRequestedGrantId: null })
      .where(and(eq(o.itemId, itemId), isNotNull(o.startRequestedAt))),
  );
}
