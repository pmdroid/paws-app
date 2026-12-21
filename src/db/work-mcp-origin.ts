import { and, eq, notInArray, sql } from "drizzle-orm";
import { TERMINAL_WORK_ITEM_STATES } from "../core";
import type { Q, Steps } from "./db";

/** How a work item came in through MCP: the connection that added it and its first request. */
export type McpWorkOrigin = {
  itemId: string;
  workspaceId: string;
  grantId: string;
  requestDigest: string;
  createdAt: number;
};

/** Store that `add_work` saved this item through this connection. Call in the save's transaction. */
export function* insertMcpWorkOriginSteps(q: Q, input: McpWorkOrigin): Steps<void> {
  yield* q.exec(q.orm.insert(q.t.workMcpOrigin).values(input));
}

/** The MCP origin of one work item, or null when the item was not added through MCP. */
export function* mcpWorkOriginSteps(q: Q, itemId: string): Steps<McpWorkOrigin | null> {
  const o = q.t.workMcpOrigin;
  const row = yield* q.one(
    q.orm
      .select({
        itemId: o.itemId,
        workspaceId: o.workspaceId,
        grantId: o.grantId,
        requestDigest: o.requestDigest,
        createdAt: o.createdAt,
      })
      .from(o)
      .where(eq(o.itemId, itemId)),
  );
  return row ?? null;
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
