import { and, asc, desc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import type { Q, Steps } from "./db";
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

export type LinearAppEvidence = {
  organizationId: string;
  oauthClientId: string;
  appUserId: string;
};

export type LinearInstallationFacts = {
  organizationId: string;
  organizationName: string;
  here: LinearAppEvidence | null;
  elsewhere: boolean;
  personLogin: boolean;
  revoked: boolean;
  allPublicTeams: boolean | null;
  teams: { id: string; allowed: boolean }[];
};

export type GithubInstallationFacts = {
  installationId: string | null;
  verified: boolean;
  repositories: string[];
  connectedBy: string | null;
};

function* appEvidenceSteps(q: Q, organizationId: string | null) {
  const { linearSession: s } = q.t;
  const row = yield* q.one(
    q.orm
      .select({
        organizationId: s.organizationId,
        oauthClientId: s.oauthClientId,
        appUserId: s.appUserId,
      })
      .from(s)
      .where(
        and(
          organizationId === null ? undefined : eq(s.organizationId, organizationId),
          ne(s.organizationId, ""),
          ne(s.oauthClientId, ""),
          ne(s.appUserId, ""),
        ),
      )
      .orderBy(desc(sql`coalesce(${s.installationObservedAt}, 0)`), desc(s.sessionId))
      .limit(1),
  );
  return row === undefined ? null : (row as LinearAppEvidence);
}

export function* linearInstallationFactsSteps(
  q: Q,
  workspaceId: string,
): Steps<LinearInstallationFacts | null> {
  const {
    workspace: w,
    workspaceUser: u,
    linearAppRevocation: r,
    linearInstallationPermission: p,
    linearTeamAccess: t,
  } = q.t;
  const found = yield* q.one(
    q.orm
      .select({ organizationId: w.linearOrganizationId, name: w.name })
      .from(w)
      .where(eq(w.id, workspaceId)),
  );
  // A workspace whose people sign in with GitHub has no Linear installation to describe.
  if (found === undefined || found.organizationId === null) return null;
  const organizationId = found.organizationId;
  const here = yield* appEvidenceSteps(q, organizationId);
  const elsewhere = here === null && (yield* appEvidenceSteps(q, null)) !== null;
  const person =
    here === null
      ? undefined
      : yield* q.one(
          q.orm.select({ id: u.id }).from(u).where(eq(u.linearUserId, here.appUserId)).limit(1),
        );
  const revocation = yield* q.one(
    q.orm
      .select({ one: sql`1` })
      .from(r)
      .where(and(eq(r.organizationId, organizationId), isNull(r.restoredAfter)))
      .limit(1),
  );
  const permission =
    here === null
      ? undefined
      : yield* q.one(
          q.orm
            .select({ allPublicTeams: p.allPublicTeams })
            .from(p)
            .where(
              and(
                eq(p.organizationId, here.organizationId),
                eq(p.oauthClientId, here.oauthClientId),
                eq(p.appUserId, here.appUserId),
              ),
            ),
        );
  const teams =
    here === null
      ? []
      : yield* q.all(
          q.orm
            .select({ id: t.teamId, allowed: t.allowed })
            .from(t)
            .where(
              and(
                eq(t.organizationId, here.organizationId),
                eq(t.oauthClientId, here.oauthClientId),
                eq(t.appUserId, here.appUserId),
              ),
            )
            .orderBy(asc(t.teamId)),
        );
  return {
    organizationId,
    organizationName: found.name,
    here,
    elsewhere,
    personLogin: person !== undefined,
    revoked: revocation !== undefined,
    allPublicTeams: permission === undefined ? null : permission.allPublicTeams === 1,
    teams: teams.map((row) => ({ id: row.id, allowed: row.allowed === 1 })),
  };
}

export function* githubInstallationFactsSteps(
  q: Q,
  workspaceId: string,
): Steps<GithubInstallationFacts | null> {
  const { workspaceGithubConnection: c, workspaceUser: u } = q.t;
  const row = yield* q.one(
    q.orm
      .select({
        installationId: c.installationId,
        secretId: c.secretId,
        repositories: c.repositories,
        actor: u.name,
      })
      .from(c)
      .leftJoin(u, eq(u.id, c.actorId))
      .where(eq(c.workspaceId, workspaceId)),
  );
  if (row === undefined) return null;
  return {
    installationId: row.installationId,
    verified: row.secretId !== null,
    repositories: JSON.parse(row.repositories) as string[],
    connectedBy: row.actor ?? null,
  };
}
