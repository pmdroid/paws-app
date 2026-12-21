import { asc, eq } from "drizzle-orm";
import type { Q, Steps } from "./db";

export type WorkStartAuditAction = "start" | "dismiss";
/** How the person reached the decision: the dashboard, or a later MCP advance. */
export type WorkStartWayIn = "dashboard" | "mcp_advance";

export type WorkStartAuditEntry = {
  workspaceId: string;
  itemId: string;
  userId: string;
  action: WorkStartAuditAction;
  wayIn: WorkStartWayIn;
  /** The MCP connection behind the item, when it came in through MCP. */
  grantId: string | null;
  outcome: "allowed" | "denied";
  /** The refusal reason code for a denied attempt. Never a message, token or brief. */
  reason: string | null;
  now: number;
};

export type WorkStartAuditRecord = Omit<WorkStartAuditEntry, "now"> & { createdAt: number };

/** Record one start or dismiss of proposed work, or a refused one. */
export function* recordWorkStartAuditSteps(q: Q, entry: WorkStartAuditEntry): Steps<void> {
  const { now, ...row } = entry;
  yield* q.exec(q.orm.insert(q.t.workStartAudit).values({ ...row, createdAt: now }));
}

/** Every recorded start or dismiss of one item, oldest first. */
export function* workStartAuditSteps(q: Q, itemId: string): Steps<WorkStartAuditRecord[]> {
  const a = q.t.workStartAudit;
  const rows = yield* q.all(
    q.orm
      .select({
        workspaceId: a.workspaceId,
        itemId: a.itemId,
        userId: a.userId,
        action: a.action,
        wayIn: a.wayIn,
        grantId: a.grantId,
        outcome: a.outcome,
        reason: a.reason,
        createdAt: a.createdAt,
      })
      .from(a)
      .where(eq(a.itemId, itemId))
      .orderBy(asc(a.id)),
  );
  return rows as WorkStartAuditRecord[];
}
