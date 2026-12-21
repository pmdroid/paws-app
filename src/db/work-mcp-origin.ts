import { and, eq, inArray, notInArray, sql } from "drizzle-orm";
import { TERMINAL_WORK_ITEM_STATES } from "../core";
import type { Q, Steps } from "./db";

/** What `add_work` stores about how a work item came in through MCP. */
export type McpWorkOriginInsert = {
  itemId: string;
  workspaceId: string;
  grantId: string;
  requestDigest: string;
  createdAt: number;
};

/**
 * How a work item came in through MCP: the connection that added it, the client name that
 * connection recorded, and a digest of the first `add_work` request. `clientName` is read through
 * the connection, whose row stays after it is revoked; it is untrusted text. A start the
 * connection asked for is an `mcp_start_request` row, not part of the origin.
 */
export type McpWorkOrigin = McpWorkOriginInsert & {
  clientId: string | null;
  clientName: string | null;
  /** The member behind the connection. */
  userId: string | null;
};

/** Store that `add_work` saved this item through this connection. Call in the save's transaction. */
export function* insertMcpWorkOriginSteps(q: Q, input: McpWorkOriginInsert): Steps<void> {
  yield* q.exec(
    q.orm.insert(q.t.workMcpOrigin).values({
      itemId: input.itemId,
      workspaceId: input.workspaceId,
      grantId: input.grantId,
      requestDigest: input.requestDigest,
      createdAt: input.createdAt,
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
    })
    .from(o)
    .leftJoin(g, eq(g.id, o.grantId))
    .leftJoin(c, and(eq(c.workspaceId, g.workspaceId), eq(c.clientId, g.clientId)));
}

/** The MCP origin of one work item, or null when the item was not added through MCP. */
export function* mcpWorkOriginSteps(q: Q, itemId: string): Steps<McpWorkOrigin | null> {
  const row = yield* q.one(originSelect(q).where(eq(q.t.workMcpOrigin.itemId, itemId)));
  return row ?? null;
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
  for (const row of rows) origins.set(row.itemId, row);
  return origins;
}

/**
 * How many unfinished work items a member added through MCP, across all their connections in the
 * workspace. Proposed items count; items in a terminal state do not. Locks the member's row
 * first, so two adds by the same member count one after the other and the cap holds.
 */
export function* unfinishedMcpWorkCountSteps(
  q: Q,
  workspaceId: string,
  userId: string,
): Steps<number> {
  const o = q.t.workMcpOrigin;
  const g = q.t.mcpGrant;
  const w = q.t.workItem;
  const u = q.t.workspaceUser;
  yield* q.all(q.orm.select({ id: u.id }).from(u).where(eq(u.id, userId)).for("update"));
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
