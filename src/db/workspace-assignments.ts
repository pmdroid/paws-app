import { and, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { type Q, type Steps } from "./db";
import { jsonFromText, jsonText } from "./json-text";

export type WorkspaceAssignmentStatus = "pending" | "ready" | "accepted" | "continued" | "invalid";

export type WorkspaceAssignmentHold = {
  sessionId: string;
  generation: number;
  workspaceId: string;
  actorId: string;
  tokenHash: string;
  linkId: string | null;
  linkExpiresAt: number | null;
  fingerprint: string;
  event: string;
  expiresAt: number;
  status: WorkspaceAssignmentStatus;
};

function holdColumns(q: Q) {
  const hold = q.t.workspaceAssignment;
  return {
    sessionId: hold.sessionId,
    generation: hold.generation,
    workspaceId: hold.workspaceId,
    actorId: hold.actorId,
    tokenHash: hold.tokenHash,
    linkId: hold.linkId,
    linkExpiresAt: hold.linkExpiresAt,
    fingerprint: hold.fingerprint,
    event: jsonText(hold.event),
    expiresAt: hold.expiresAt,
    status: sql<WorkspaceAssignmentStatus>`${hold.status}`,
  };
}

export function* latestWorkspaceAssignmentSteps(
  q: Q,
  sessionId: string,
): Steps<WorkspaceAssignmentHold | null> {
  const { workspaceAssignment: hold } = q.t;
  const row = yield* q.one(
    q.orm
      .select(holdColumns(q))
      .from(hold)
      .where(eq(hold.sessionId, sessionId))
      .orderBy(desc(hold.generation))
      .limit(1),
  );
  return row ?? null;
}

export function* workspaceAssignmentByTokenSteps(
  q: Q,
  tokenHash: string,
): Steps<WorkspaceAssignmentHold | null> {
  const { workspaceAssignment: hold } = q.t;
  const row = yield* q.one(
    q.orm.select(holdColumns(q)).from(hold).where(eq(hold.tokenHash, tokenHash)),
  );
  return row ?? null;
}

export function* workspaceAssignmentTokenForLinkSteps(q: Q, linkId: string): Steps<string | null> {
  const { workspaceAssignment: hold } = q.t;
  const row = yield* q.one(
    q.orm.select({ tokenHash: hold.tokenHash }).from(hold).where(eq(hold.linkId, linkId)),
  );
  return row?.tokenHash ?? null;
}

type PendingAssignments = { linked: boolean } | { workspaceId: string; actorId: string };

export function* pendingWorkspaceAssignmentTokensSteps(
  q: Q,
  scope: PendingAssignments,
): Steps<string[]> {
  const { workspaceAssignment: hold } = q.t;
  const filter =
    "linked" in scope
      ? scope.linked
        ? isNotNull(hold.linkId)
        : isNull(hold.linkId)
      : and(eq(hold.workspaceId, scope.workspaceId), eq(hold.actorId, scope.actorId));
  const rows = yield* q.all(
    q.orm
      .select({ tokenHash: hold.tokenHash })
      .from(hold)
      .where(and(eq(hold.status, "pending"), filter)),
  );
  return rows.map((row) => row.tokenHash);
}

type NewWorkspaceAssignment = Omit<WorkspaceAssignmentHold, "status" | "linkId"> & {
  linkId: string;
};

export function* insertWorkspaceAssignmentSteps(q: Q, row: NewWorkspaceAssignment): Steps<boolean> {
  const { workspaceAssignment: hold } = q.t;
  const inserted = yield* q.all(
    q.orm
      .insert(hold)
      .values({ ...row, event: jsonFromText(row.event), status: "pending" })
      .onConflictDoNothing({ target: [hold.sessionId, hold.generation] })
      .returning({ tokenHash: hold.tokenHash }),
  );
  return inserted.length === 1;
}

export function* invalidateWorkspaceAssignmentSteps(q: Q, tokenHash: string): Steps<void> {
  const { workspaceAssignment: hold } = q.t;
  yield* q.exec(
    q.orm
      .update(hold)
      .set({ status: "invalid" })
      .where(
        and(eq(hold.tokenHash, tokenHash), inArray(hold.status, ["pending", "ready", "accepted"])),
      ),
  );
}

type AssignmentMove =
  | { from: "pending"; to: "ready"; completedAt: number }
  | { from: "ready"; to: "accepted" }
  | { from: "accepted"; to: "continued" };

export function* moveWorkspaceAssignmentSteps(
  q: Q,
  tokenHash: string,
  move: AssignmentMove,
): Steps<void> {
  const { workspaceAssignment: hold } = q.t;
  yield* q.exec(
    q.orm
      .update(hold)
      .set({ status: move.to, ...("completedAt" in move ? { completedAt: move.completedAt } : {}) })
      .where(and(eq(hold.tokenHash, tokenHash), eq(hold.status, move.from))),
  );
}

export function* linkWorkspaceAssignmentSteps(
  q: Q,
  tokenHash: string,
  link: { linkId: string; expiresAt: number; tokenHash: string },
): Steps<void> {
  const { workspaceAssignment: hold } = q.t;
  yield* q.exec(
    q.orm
      .update(hold)
      .set({
        linkId: link.linkId,
        linkExpiresAt: link.expiresAt,
        expiresAt: link.expiresAt,
        tokenHash: link.tokenHash,
      })
      .where(and(eq(hold.tokenHash, tokenHash), eq(hold.status, "pending"), isNull(hold.linkId))),
  );
}
