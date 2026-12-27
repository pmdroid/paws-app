import {
  and,
  asc,
  desc,
  eq,
  exists,
  gt,
  isNotNull,
  isNull,
  lt,
  notExists,
  notInArray,
  sql,
} from "drizzle-orm";
import { type Q, type Db } from "./db";
import { endRevokedRunnerAuthoritySteps } from "./runner-lease";
import type { workspaceSession } from "./schema-pg";
import { claimWorkspaceModeSteps } from "./workspace-mode";

export type WorkspaceRole = "admin" | "member";
type WorkspaceRecord = {
  id: string;
  organizationId: string | null;
  name: string;
};
export type WorkspaceMember = {
  workspaceId: string;
  userId: string;
  linearUserId: string | null;
  name: string;
  email: string;
  role: WorkspaceRole;
  source: "linear" | "manual" | "invite" | "local";
  active: boolean;
  revokedAt: number | null;
  revokedBy: string | null;
  checkedAt: number;
  teamIds: string[];
};
export const MEMBERSHIP_BACKSTOP_MS = 6 * 60 * 60_000;

export function standaloneTeamId(workspaceId: string): string {
  return workspaceId;
}

/* Invariant: The owner of a local Paws has no outside account to check again, so that membership never goes stale. */
export function membershipFresh(member: WorkspaceMember, now: number): boolean {
  return (
    member.source === "local" ||
    (member.checkedAt <= now && now - member.checkedAt < MEMBERSHIP_BACKSTOP_MS)
  );
}

export type WorkspaceSession = typeof workspaceSession.$inferSelect;

const SESSION_SEEN_INTERVAL_MS = 60_000;

function* findWorkspaceSteps(q: Q, column: "id" | "linearOrganizationId", value: string) {
  const { workspace } = q.t;
  const row = yield* q.one(
    q.orm
      .select({
        id: workspace.id,
        organizationId: workspace.linearOrganizationId,
        name: workspace.name,
      })
      .from(workspace)
      .where(eq(workspace[column], value)),
  );
  return row ?? null;
}

export function* getWorkspaceSteps(q: Q, id: string) {
  return yield* findWorkspaceSteps(q, "id", id);
}

export function* workspaceForOrganizationSteps(q: Q, organizationId: string) {
  return yield* findWorkspaceSteps(q, "linearOrganizationId", organizationId);
}

export function* linearTrackerWorkspaceSteps(q: Q, organizationId: string) {
  const t = q.t.issueSourceInstall;
  return (
    (yield* q.one(
      q.orm
        .select({ id: t.workspaceId })
        .from(t)
        .where(
          and(eq(t.source, "linear"), eq(t.accountId, organizationId), eq(t.state, "connected")),
        ),
    )) ?? null
  );
}

export function* lockLinearOrganizationSteps(q: Q, organizationId: string) {
  yield* q.exec(
    q.orm
      .select({
        lock: sql`pg_advisory_xact_lock(hashtextextended(${"linear-org:" + organizationId},0))`,
      })
      .from(sql`(SELECT 1) AS lock_scope`),
  );
}

/* Invariant: The workspace of a Paws where people sign in with GitHub and not Linear. Never the one of a local Paws, whose owner has no outside sign-in. */
export function* standaloneWorkspaceSteps(q: Q) {
  const { workspace, workspaceMember: member } = q.t;
  const row = yield* q.one(
    q.orm
      .select({
        id: workspace.id,
        organizationId: workspace.linearOrganizationId,
        name: workspace.name,
      })
      .from(workspace)
      .where(
        and(
          isNull(workspace.linearOrganizationId),
          notExists(
            q.orm
              .select({ one: sql`1` })
              .from(member)
              .where(and(eq(member.workspaceId, workspace.id), eq(member.source, "local"))),
          ),
        ),
      )
      .orderBy(asc(workspace.createdAt))
      .limit(1),
  );
  return row ?? null;
}

export async function standaloneWorkspace(store: Db): Promise<WorkspaceRecord | null> {
  return store.run((q) => standaloneWorkspaceSteps(q));
}

/* Invariant: The one stored workspace that belongs to a Linear organization. Null when there is none, more than one, or it belongs to another organization than the expected one. */
export async function storedLinearWorkspace(
  store: Db,
  expected: string | null = null,
): Promise<{ id: string; name: string } | null> {
  const rows = await store.run((q) => {
    const { workspace: w } = q.t;
    return q.all(
      q.orm
        .select({ id: w.linearOrganizationId, name: w.name })
        .from(w)
        .where(
          expected === null
            ? isNotNull(w.linearOrganizationId)
            : eq(w.linearOrganizationId, expected),
        )
        .limit(2),
    );
  });
  const [row] = rows;
  if (rows.length !== 1 || row?.id == null) return null;
  return { id: row.id, name: row.name };
}

export async function workspaceForOrganization(
  store: Db,
  organizationId: string,
): Promise<WorkspaceRecord | null> {
  return store.run((q) => workspaceForOrganizationSteps(q, organizationId));
}

type WorkspaceUserInput = { id: string; linearUserId: string; name: string; email: string };

export function* putWorkspaceUserSteps(q: Q, input: WorkspaceUserInput) {
  const { workspaceUser } = q.t;
  const rows = yield* q.all(
    q.orm
      .insert(workspaceUser)
      .values(input)
      .onConflictDoUpdate({
        target: workspaceUser.linearUserId,
        set: { name: input.name, email: input.email },
      })
      .returning({ id: workspaceUser.id }),
  );
  return rows[0]!.id;
}

export async function putWorkspaceUser(store: Db, input: WorkspaceUserInput): Promise<string> {
  return store.run((q) => putWorkspaceUserSteps(q, input));
}

export function* workspaceUserIdForLinearUserSteps(q: Q, linearUserId: string) {
  const { workspaceUser: u } = q.t;
  const row = yield* q.one(
    q.orm.select({ id: u.id }).from(u).where(eq(u.linearUserId, linearUserId)),
  );
  return row?.id ?? null;
}

export function* workspaceUserContactSteps(q: Q, userId: string) {
  const { workspaceUser: u } = q.t;
  const row = yield* q.one(
    q.orm.select({ name: u.name, email: u.email }).from(u).where(eq(u.id, userId)),
  );
  return row ?? null;
}

export function* workspaceMemberSteps(q: Q, workspaceId: string, userId: string) {
  const { workspaceMember: m, workspaceUser: u, workspaceUserTeam: team } = q.t;
  const row = yield* q.one(
    q.orm
      .select({
        workspaceId: m.workspaceId,
        userId: m.userId,
        linearUserId: u.linearUserId,
        name: u.name,
        email: u.email,
        role: m.role,
        source: m.source,
        active: m.active,
        revokedAt: m.revokedAt,
        revokedBy: m.revokedBy,
        checkedAt: m.checkedAt,
      })
      .from(m)
      .innerJoin(u, eq(u.id, m.userId))
      .where(and(eq(m.workspaceId, workspaceId), eq(m.userId, userId))),
  );
  if (row === undefined) return null;
  const teams = yield* q.all(
    q.orm
      .select({ teamId: team.teamId })
      .from(team)
      .where(and(eq(team.workspaceId, workspaceId), eq(team.userId, userId)))
      .orderBy(asc(team.teamId)),
  );
  return {
    ...row,
    role: row.role as WorkspaceRole,
    source: row.source as WorkspaceMember["source"],
    active: row.active === 1,
    teamIds: teams.map((t) => t.teamId),
  } satisfies WorkspaceMember;
}

export async function workspaceMember(
  store: Db,
  workspaceId: string,
  userId: string,
): Promise<WorkspaceMember | null> {
  return store.run((q) => workspaceMemberSteps(q, workspaceId, userId));
}

export function* workspaceLinearMemberSteps(q: Q, workspaceId: string, linearUserId: string) {
  const userId = yield* workspaceUserIdForLinearUserSteps(q, linearUserId);
  return userId === null ? null : yield* workspaceMemberSteps(q, workspaceId, userId);
}

export async function workspaceLinearMember(store: Db, workspaceId: string, linearUserId: string) {
  return store.run((q) => workspaceLinearMemberSteps(q, workspaceId, linearUserId));
}

type WorkspaceMemberSync = {
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
  active: boolean;
  teamIds: readonly string[];
  now: number;
};

export function* syncWorkspaceMemberSteps(q: Q, input: WorkspaceMemberSync) {
  const { workspaceMember: member, workspaceSession, workspaceUserTeam } = q.t;
  const previous = yield* workspaceMemberSteps(q, input.workspaceId, input.userId);
  if (
    previous !== null &&
    (previous.checkedAt > input.now ||
      (previous.checkedAt === input.now && input.active && !previous.active))
  )
    return false;
  yield* q.exec(
    q.orm
      .insert(member)
      .values({
        workspaceId: input.workspaceId,
        userId: input.userId,
        role: input.role,
        source: "linear",
        active: input.active ? 1 : 0,
        checkedAt: input.now,
      })
      .onConflictDoUpdate({
        target: [member.workspaceId, member.userId],
        set: {
          active: sql`excluded.active`,
          checkedAt: sql`excluded.checked_at`,
        },
      }),
  );
  if (!input.active) yield* endRevokedRunnerAuthoritySteps(q, input.now);
  const memberTeams = and(
    eq(workspaceUserTeam.workspaceId, input.workspaceId),
    eq(workspaceUserTeam.userId, input.userId),
  );
  yield* q.exec(q.orm.delete(workspaceUserTeam).where(memberTeams));
  if (input.active)
    for (const teamId of new Set(input.teamIds))
      yield* q.exec(
        q.orm
          .insert(workspaceUserTeam)
          .values({ workspaceId: input.workspaceId, userId: input.userId, teamId }),
      );
  if (!input.active)
    yield* q.exec(
      q.orm
        .delete(workspaceSession)
        .where(
          and(
            eq(workspaceSession.workspaceId, input.workspaceId),
            eq(workspaceSession.userId, input.userId),
          ),
        ),
    );
  const current = (yield* workspaceMemberSteps(q, input.workspaceId, input.userId))!;
  if (
    previous === null ||
    previous.active !== input.active ||
    previous.role !== current.role ||
    previous.teamIds.join() !== current.teamIds.join()
  )
    yield* auditWorkspaceAccessSteps(q, {
      workspaceId: input.workspaceId,
      userId: input.userId,
      action: input.active ? "membership.synced" : "membership.revoked",
      subject: input.userId,
      now: input.now,
    });
  return true;
}

export async function syncWorkspaceMember(store: Db, input: WorkspaceMemberSync): Promise<boolean> {
  return store.transaction((q) => syncWorkspaceMemberSteps(q, input));
}

type LinearUserChange = {
  organizationId: string;
  userId: string;
  active: boolean | null;
  guest: boolean | null;
  now: number;
};

export function* applyLinearUserChangeSteps(q: Q, input: LinearUserChange) {
  const workspace = yield* workspaceForOrganizationSteps(q, input.organizationId);
  const member = workspace && (yield* workspaceLinearMemberSteps(q, workspace.id, input.userId));
  if (!member) return false;
  if (input.active === false || input.guest === true)
    return yield* syncWorkspaceMemberSteps(q, {
      workspaceId: member.workspaceId,
      userId: member.userId,
      active: false,
      role: "member",
      teamIds: member.teamIds,
      now: Math.max(input.now, member.checkedAt),
    });
  const { workspaceMember: row } = q.t;
  yield* q.exec(
    q.orm
      .update(row)
      .set({ checkedAt: 0 })
      .where(and(eq(row.workspaceId, member.workspaceId), eq(row.userId, member.userId))),
  );
  return true;
}

type WorkspaceBootstrapInput = {
  tokenHash: string;
  organizationId: string | null;
  expiresAt: number;
};

export function* createWorkspaceBootstrapSteps(q: Q, input: WorkspaceBootstrapInput) {
  yield* q.exec(q.orm.insert(q.t.workspaceBootstrap).values(input));
}

export async function createWorkspaceBootstrap(
  store: Db,
  input: WorkspaceBootstrapInput,
): Promise<void> {
  await store.run((q) => createWorkspaceBootstrapSteps(q, input));
}

type WorkspaceBootstrapClaim = WorkspaceRecord & { tokenHash: string; userId: string; now: number };

export function* consumeWorkspaceBootstrapSteps(q: Q, input: WorkspaceBootstrapClaim) {
  const { workspace, workspaceBootstrap: bootstrap, workspaceMember: member } = q.t;
  const claimed = yield* q.all(
    q.orm
      .update(bootstrap)
      .set({ consumedAt: input.now })
      .where(
        and(
          eq(bootstrap.tokenHash, input.tokenHash),
          input.organizationId === null
            ? isNull(bootstrap.organizationId)
            : eq(bootstrap.organizationId, input.organizationId),
          gt(bootstrap.expiresAt, input.now),
          isNull(bootstrap.consumedAt),
        ),
      )
      .returning({ tokenHash: bootstrap.tokenHash }),
  );
  if (claimed.length !== 1) throw new Error("Workspace bootstrap is invalid or expired.");
  if (input.organizationId !== null) {
    yield* lockLinearOrganizationSteps(q, input.organizationId);
    if (yield* linearTrackerWorkspaceSteps(q, input.organizationId))
      throw new Error("This Linear organization is already connected to a workspace.");
  }
  const existing =
    input.organizationId === null
      ? yield* standaloneWorkspaceSteps(q)
      : yield* workspaceForOrganizationSteps(q, input.organizationId);
  if (existing !== null) throw new Error("This workspace already has an admin.");
  if ((yield* claimWorkspaceModeSteps(q, "connected")).mode !== "connected")
    throw new Error("This Paws is local. Nobody can sign in to it.");
  yield* q.exec(
    q.orm.insert(workspace).values({
      id: input.id,
      linearOrganizationId: input.organizationId,
      name: input.name,
      createdAt: input.now,
    }),
  );
  yield* q.exec(
    q.orm.insert(member).values({
      workspaceId: input.id,
      userId: input.userId,
      role: "admin",
      source: "manual",
      active: 1,
      checkedAt: input.now,
    }),
  );
  yield* auditWorkspaceAccessSteps(q, {
    workspaceId: input.id,
    userId: input.userId,
    action: "workspace.bootstrapped",
    subject: input.id,
    now: input.now,
  });
  return { id: input.id, organizationId: input.organizationId, name: input.name };
}

export async function consumeWorkspaceBootstrap(
  store: Db,
  input: WorkspaceBootstrapClaim,
): Promise<WorkspaceRecord> {
  return store.transaction((q) => consumeWorkspaceBootstrapSteps(q, input));
}

export function* saveWorkspaceSessionSteps(q: Q, session: WorkspaceSession) {
  yield* q.exec(q.orm.insert(q.t.workspaceSession).values(session));
}

export async function saveWorkspaceSession(store: Db, session: WorkspaceSession): Promise<void> {
  await store.run((q) => saveWorkspaceSessionSteps(q, session));
}

/* Why: `hold` locks the row until the surrounding transaction ends, so a sign-out waits for a write that was checked against this session. */
export function* readWorkspaceSessionSteps(
  q: Q,
  tokenHash: string,
  now: number,
  lifetime: number,
  hold = false,
) {
  const { workspaceSession } = q.t;
  const live = q.orm
    .select()
    .from(workspaceSession)
    .where(and(eq(workspaceSession.tokenHash, tokenHash), gt(workspaceSession.expiresAt, now)));
  const session = yield* q.one(hold ? live.for("no key update") : live);
  if (session === undefined) {
    yield* deleteWorkspaceSessionSteps(q, tokenHash);
    return null;
  }
  if (now < session.authenticatedAt) return null;
  if (now - session.lastSeenAt < SESSION_SEEN_INTERVAL_MS) return session;
  const expiresAt = now + lifetime;
  yield* q.exec(
    q.orm
      .update(workspaceSession)
      .set({ lastSeenAt: now, expiresAt })
      .where(
        and(
          eq(workspaceSession.tokenHash, tokenHash),
          eq(workspaceSession.lastSeenAt, session.lastSeenAt),
        ),
      ),
  );
  return { ...session, lastSeenAt: now, expiresAt };
}

export function* deleteWorkspaceSessionSteps(q: Q, tokenHash: string) {
  const { workspaceSession } = q.t;
  yield* q.exec(q.orm.delete(workspaceSession).where(eq(workspaceSession.tokenHash, tokenHash)));
}

export async function deleteWorkspaceSession(store: Db, tokenHash: string): Promise<void> {
  await store.run((q) => deleteWorkspaceSessionSteps(q, tokenHash));
}

type WorkspaceAuditInput = {
  workspaceId: string | null;
  userId: string | null;
  action: string;
  subject: string;
  now: number;
};

export function* auditWorkspaceAccessSteps(q: Q, input: WorkspaceAuditInput) {
  yield* q.exec(
    q.orm.insert(q.t.workspaceAccessAudit).values({
      workspaceId: input.workspaceId,
      userId: input.userId,
      action: input.action,
      subject: input.subject,
      createdAt: input.now,
    }),
  );
}

export async function auditWorkspaceAccess(store: Db, input: WorkspaceAuditInput): Promise<void> {
  await store.run((q) => auditWorkspaceAccessSteps(q, input));
}

export function* pruneWorkspaceAccessAuditSteps(q: Q, cutoff: number, limit: number) {
  const { workspaceAccessAudit: audit } = q.t;
  const deleted = yield* q.all(
    q.orm
      .delete(audit)
      .where(sql`${audit.id} IN (
        SELECT a.id FROM workspace_access_audit a
        WHERE a.created_at < ${cutoff}
          AND NOT (a.action IN ('runner.active','runner.draining') AND EXISTS (
            SELECT 1 FROM runner r WHERE r.id = a.subject AND r.status <> 'revoked'
          ) AND NOT EXISTS (
            SELECT 1 FROM workspace_access_audit newer
            WHERE newer.workspace_id = a.workspace_id AND newer.subject = a.subject
              AND newer.action IN ('runner.active','runner.draining') AND newer.id > a.id
          ))
          AND NOT (a.action = 'execution.pause' AND EXISTS (
            SELECT 1 FROM work_item i WHERE i.id = a.subject
              AND i.state NOT IN ('merged','completed','cancelled')
          ))
          AND NOT (a.action = 'session.created' AND EXISTS (
            SELECT 1 FROM workspace_member m
            WHERE m.workspace_id = a.workspace_id AND m.user_id = a.subject
          ) AND NOT EXISTS (
            SELECT 1 FROM workspace_access_audit newer
            WHERE newer.workspace_id = a.workspace_id AND newer.subject = a.subject
              AND newer.action = 'session.created'
              AND (newer.created_at, newer.id) > (a.created_at, a.id)
          ))
        ORDER BY a.created_at, a.id LIMIT ${limit}
      )`)
      .returning({ id: audit.id }),
  );
  return deleted.length;
}

export function* listWorkspaceAuditSteps(q: Q, workspaceId: string, before: number) {
  const { workspaceAccessAudit: audit, workspaceUser: user } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        id: audit.id,
        actorId: audit.userId,
        actorName: user.name,
        action: audit.action,
        subject: audit.subject,
        createdAt: audit.createdAt,
      })
      .from(audit)
      .leftJoin(user, eq(user.id, audit.userId))
      .where(and(eq(audit.workspaceId, workspaceId), lt(audit.id, before)))
      .orderBy(desc(audit.id))
      .limit(51),
  );
  const entries = rows.slice(0, 50);
  return { entries, nextBefore: rows.length > 50 ? entries.at(-1)!.id : null };
}

export async function listWorkspaceAudit(store: Db, workspaceId: string, before: number) {
  return store.run((q) => listWorkspaceAuditSteps(q, workspaceId, before));
}

export function* workspaceInLinearOrganizationSteps(
  q: Q,
  workspaceId: string,
  organizationId: string | null,
) {
  if (organizationId === null) return false;
  const { workspace: w } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ id: w.id })
      .from(w)
      .where(and(eq(w.id, workspaceId), eq(w.linearOrganizationId, organizationId))),
  );
  return row !== undefined;
}

export function workspaceMemberUsable<
  T extends { active: boolean | number; revokedAt: number | null },
>(member: T | null | undefined): member is T {
  return (
    member != null && (member.active === true || member.active === 1) && member.revokedAt === null
  );
}

export function workspaceMemberUsableWhere(member: Q["t"]["workspaceMember"]) {
  return and(eq(member.active, 1), isNull(member.revokedAt));
}

export const WORKSPACE_REVOKED_SIGN_IN =
  "Your access to this Paws workspace was revoked. Ask an admin.";
export const WORKSPACE_REVOKED_RESPONSE =
  "Access to Paws was revoked for the person who delegated this. An admin can delegate it again.";

export function* lastPausedBySteps(q: Q, itemId: string) {
  const { workspaceAccessAudit, workspaceUser } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ name: workspaceUser.name })
      .from(workspaceAccessAudit)
      .innerJoin(workspaceUser, eq(workspaceUser.id, workspaceAccessAudit.userId))
      .where(
        and(
          eq(workspaceAccessAudit.action, "execution.pause"),
          eq(workspaceAccessAudit.subject, itemId),
        ),
      )
      .orderBy(desc(workspaceAccessAudit.id))
      .limit(1),
  );
  return row?.name ?? null;
}

export function* firstWorkspaceIdSteps(q: Q) {
  const { workspace: w } = q.t;
  const row = yield* q.one(q.orm.select({ id: w.id }).from(w).orderBy(asc(w.id)).limit(1));
  return row?.id ?? null;
}

export async function firstWorkspaceId(store: Db): Promise<string | null> {
  return store.run((q) => firstWorkspaceIdSteps(q));
}

export function* workspaceNameSteps(q: Q, id: string) {
  const { workspace: w } = q.t;
  return (yield* q.one(q.orm.select({ name: w.name }).from(w).where(eq(w.id, id))))?.name ?? null;
}

export function* oldestWorkspaceNameSteps(q: Q) {
  const { workspace: w } = q.t;
  const row = yield* q.one(
    q.orm.select({ name: w.name }).from(w).orderBy(asc(w.createdAt)).limit(1),
  );
  return row?.name ?? null;
}

export function* workspaceOrganizationIdsSteps(q: Q, limit: number) {
  const { workspace: w } = q.t;
  const rows = yield* q.all(
    q.orm.select({ id: w.linearOrganizationId }).from(w).orderBy(asc(w.id)).limit(limit),
  );
  return rows.flatMap((row) => (row.id === null ? [] : [row.id]));
}

export async function workspaceOrganizationIds(store: Db, limit: number): Promise<string[]> {
  return store.run((q) => workspaceOrganizationIdsSteps(q, limit));
}

export function* listWorkspaceIdsSteps(q: Q) {
  const { workspace: w } = q.t;
  return (yield* q.all(q.orm.select({ id: w.id }).from(w))).map((row) => row.id);
}

export async function listWorkspaceIds(store: Db): Promise<string[]> {
  return store.run((q) => listWorkspaceIdsSteps(q));
}

export function* openDelegationWorkspaceIdSteps(
  q: Q,
  organizationId: string,
  delegationId: string,
) {
  const { workspace: w, workItem: i } = q.t;
  const openWork = q.orm
    .select({ one: sql`1` })
    .from(i)
    .where(
      and(
        eq(i.delegationId, delegationId),
        notInArray(i.state, ["completed", "merged", "cancelled"]),
      ),
    );
  const row = yield* q.one(
    q.orm
      .select({ id: w.id })
      .from(w)
      .where(and(eq(w.linearOrganizationId, organizationId), exists(openWork))),
  );
  return row?.id ?? null;
}

export function* workspaceUserLinearIdSteps(q: Q, userId: string) {
  const { workspaceUser: u } = q.t;
  const row = yield* q.one(q.orm.select({ id: u.linearUserId }).from(u).where(eq(u.id, userId)));
  return row?.id ?? null;
}
