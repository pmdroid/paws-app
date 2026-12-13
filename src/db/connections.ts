import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Q } from "./db";
import type { connection as connectionTable } from "./schema-pg";

export type ConnectionRow = typeof connectionTable.$inferSelect;
export type NewConnectionRow = typeof connectionTable.$inferInsert;
export type ConnectionOwner = { workspaceId: string; memberId: string | null };
export type ConnectionState = "active" | "needs_secret" | "disconnected" | "revoked";
export type ConnectionChange = Partial<
  Pick<ConnectionRow, "state" | "health" | "failureReason" | "expiresAt" | "endpoint">
>;

const LIVE: ConnectionState[] = ["active", "needs_secret"];

function ownedBy(q: Q, owner: ConnectionOwner) {
  const { connection } = q.t;
  return and(
    eq(connection.workspaceId, owner.workspaceId),
    owner.memberId === null ? isNull(connection.memberId) : eq(connection.memberId, owner.memberId),
  );
}

export function* insertConnectionSteps(q: Q, row: NewConnectionRow) {
  const { connection } = q.t;
  const rows = yield* q.all(
    q.orm.insert(connection).values(row).onConflictDoNothing().returning({ id: connection.id }),
  );
  return rows.length > 0;
}

/** Whether `memberId` belongs to `workspaceId`, so a personal grant can only name a member there. */
export function* connectionMemberSteps(q: Q, workspaceId: string, memberId: string) {
  const { workspaceMember } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ userId: workspaceMember.userId })
      .from(workspaceMember)
      .where(
        and(eq(workspaceMember.workspaceId, workspaceId), eq(workspaceMember.userId, memberId)),
      ),
  );
  return row !== undefined && row !== null;
}

export function* ownedConnectionSteps(q: Q, owner: ConnectionOwner, id: string) {
  const { connection } = q.t;
  const row = yield* q.one(
    q.orm
      .select()
      .from(connection)
      .where(and(eq(connection.id, id), ownedBy(q, owner))),
  );
  return row ?? null;
}

export function* ownedConnectionsSteps(q: Q, owner: ConnectionOwner) {
  const { connection } = q.t;
  return yield* q.all(
    q.orm
      .select()
      .from(connection)
      .where(ownedBy(q, owner))
      .orderBy(connection.provider, connection.id),
  );
}

export function* installationConnectionsSteps(
  q: Q,
  provider: string,
  externalInstallationId: string,
) {
  const { connection } = q.t;
  return yield* q.all(
    q.orm
      .select()
      .from(connection)
      .where(
        and(
          eq(connection.provider, provider),
          eq(connection.identityKind, "app_installation"),
          eq(connection.externalInstallationId, externalInstallationId),
          isNull(connection.memberId),
          inArray(connection.state, LIVE),
        ),
      )
      .orderBy(connection.id),
  );
}

export function* changeConnectionSteps(
  q: Q,
  owner: ConnectionOwner,
  id: string,
  expectedRevision: number,
  change: ConnectionChange,
  now: number,
  states: readonly ConnectionState[] = LIVE,
  bump = true,
) {
  const { connection } = q.t;
  const rows = yield* q.all(
    q.orm
      .update(connection)
      .set({
        ...change,
        updatedAt: now,
        ...(bump ? { revision: sql`${connection.revision} + 1` } : {}),
      })
      .where(
        and(
          eq(connection.id, id),
          ownedBy(q, owner),
          eq(connection.revision, expectedRevision),
          inArray(connection.state, [...states]),
        ),
      )
      .returning({ revision: connection.revision }),
  );
  return rows[0]?.revision ?? null;
}

export function* connectionSecretSteps(q: Q, id: string) {
  const { connectionSecret } = q.t;
  const row = yield* q.one(
    q.orm.select().from(connectionSecret).where(eq(connectionSecret.connectionId, id)),
  );
  return row ?? null;
}

export function* putConnectionSecretSteps(
  q: Q,
  input: { id: string; origin: string; ciphertext: string; revision: number; now: number },
) {
  const { connectionSecret } = q.t;
  const set = {
    origin: input.origin,
    ciphertext: input.ciphertext,
    revision: input.revision,
    updatedAt: input.now,
  };
  yield* q.exec(
    q.orm
      .insert(connectionSecret)
      .values({ connectionId: input.id, ...set })
      .onConflictDoUpdate({ target: connectionSecret.connectionId, set }),
  );
}

export function* deleteConnectionSecretSteps(q: Q, id: string) {
  const { connectionSecret } = q.t;
  yield* q.exec(q.orm.delete(connectionSecret).where(eq(connectionSecret.connectionId, id)));
}
