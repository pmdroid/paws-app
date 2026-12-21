import { and, asc, eq, isNull } from "drizzle-orm";
import { type Q, type Steps, type Db } from "./db";
import {
  auditWorkspaceAccessSteps,
  consumeWorkspaceBootstrapSteps,
  standaloneTeamId,
  workspaceMemberSteps,
  workspaceMemberUsable,
  type WorkspaceRole,
} from "./workspace";
import { requireWorkspaceAdminSteps } from "./workspace-auth";

export type WorkspaceInvite = {
  id: string;
  githubLogin: string;
  role: WorkspaceRole;
  invitedBy: string;
  invitedByName: string;
  createdAt: number;
};

/** A GitHub account as GitHub reported it during sign-in. */
export type GitHubSignInIdentity = { id: number; login: string; name: string; email: string };

export type GitHubSignInResult =
  | { outcome: "signed-in"; userId: string }
  | { outcome: "revoked" }
  | { outcome: "not-invited" };

function* openInvitesSteps(q: Q, workspaceId: string) {
  const { workspaceInvite: invite, workspaceUser: user } = q.t;
  return yield* q.all(
    q.orm
      .select({
        id: invite.id,
        githubLogin: invite.githubLogin,
        role: invite.role,
        invitedBy: invite.invitedBy,
        invitedByName: user.name,
        createdAt: invite.createdAt,
      })
      .from(invite)
      .innerJoin(user, eq(user.id, invite.invitedBy))
      .where(
        and(
          eq(invite.workspaceId, workspaceId),
          isNull(invite.acceptedAt),
          isNull(invite.revokedAt),
        ),
      )
      .orderBy(asc(invite.githubLogin)),
  );
}

export function* listWorkspaceInvitesSteps(q: Q, workspaceId: string): Steps<WorkspaceInvite[]> {
  return (yield* openInvitesSteps(q, workspaceId)).map((row) => ({
    ...row,
    role: row.role as WorkspaceRole,
  }));
}

export async function listWorkspaceInvites(store: Db, workspaceId: string) {
  return store.run((q) => listWorkspaceInvitesSteps(q, workspaceId));
}

type InviteInput = {
  id: string;
  workspaceId: string;
  actorId: string;
  githubLogin: string;
  role: WorkspaceRole;
  now: number;
};

/** An admin invites a GitHub account. Only an invited account can sign in to the workspace. */
export function* createWorkspaceInviteSteps(q: Q, input: InviteInput): Steps<void> {
  yield* requireWorkspaceAdminSteps(q, input.workspaceId, input.actorId);
  const githubLogin = input.githubLogin.toLowerCase();
  const created = yield* q.all(
    q.orm
      .insert(q.t.workspaceInvite)
      .values({
        id: input.id,
        workspaceId: input.workspaceId,
        githubLogin,
        role: input.role,
        invitedBy: input.actorId,
        createdAt: input.now,
      })
      .onConflictDoNothing()
      .returning({ id: q.t.workspaceInvite.id }),
  );
  if (created.length !== 1) throw new Error("This GitHub account already has an open invite.");
  yield* auditWorkspaceAccessSteps(q, {
    workspaceId: input.workspaceId,
    userId: input.actorId,
    action: "invite.created",
    subject: githubLogin,
    now: input.now,
  });
}

export async function createWorkspaceInvite(store: Db, input: InviteInput): Promise<void> {
  await store.transaction((q) => createWorkspaceInviteSteps(q, input));
}

type InviteRevocation = { workspaceId: string; actorId: string; inviteId: string; now: number };

export function* revokeWorkspaceInviteSteps(q: Q, input: InviteRevocation): Steps<void> {
  yield* requireWorkspaceAdminSteps(q, input.workspaceId, input.actorId);
  const { workspaceInvite: invite } = q.t;
  const revoked = yield* q.all(
    q.orm
      .update(invite)
      .set({ revokedAt: input.now })
      .where(
        and(
          eq(invite.id, input.inviteId),
          eq(invite.workspaceId, input.workspaceId),
          isNull(invite.acceptedAt),
          isNull(invite.revokedAt),
        ),
      )
      .returning({ login: invite.githubLogin }),
  );
  if (revoked.length !== 1) throw new Error("Choose an open invite.");
  yield* auditWorkspaceAccessSteps(q, {
    workspaceId: input.workspaceId,
    userId: input.actorId,
    action: "invite.revoked",
    subject: revoked[0]!.login,
    now: input.now,
  });
}

export async function revokeWorkspaceInvite(store: Db, input: InviteRevocation): Promise<void> {
  await store.transaction((q) => revokeWorkspaceInviteSteps(q, input));
}

/** Finds the person signed in with this GitHub account, or adds them with a new id. */
function* githubUserSteps(q: Q, github: GitHubSignInIdentity, newUserId: string) {
  const { workspaceUser: user } = q.t;
  const known = yield* q.one(
    q.orm.select({ id: user.id }).from(user).where(eq(user.githubId, github.id)),
  );
  if (known !== undefined) {
    yield* q.exec(
      q.orm
        .update(user)
        .set({ name: github.name, email: github.email })
        .where(eq(user.id, known.id)),
    );
    return known.id;
  }
  yield* q.exec(
    q.orm.insert(user).values({
      id: newUserId,
      linearUserId: null,
      githubId: github.id,
      name: github.name,
      email: github.email,
    }),
  );
  return newUserId;
}

function* joinStandaloneTeamSteps(q: Q, workspaceId: string, userId: string) {
  yield* q.exec(
    q.orm
      .insert(q.t.workspaceUserTeam)
      .values({ workspaceId, userId, teamId: standaloneTeamId(workspaceId) })
      .onConflictDoNothing(),
  );
}

type GitHubSignIn = {
  workspaceId: string;
  github: GitHubSignInIdentity;
  newUserId: string;
  now: number;
};

/**
 * Lets a GitHub account into a workspace with no Linear organization. A member signs in again;
 * an account with an open invite becomes a member; anyone else is refused. Write access to a
 * connected repository lets nobody in.
 */
export function* signInWithGitHubSteps(q: Q, input: GitHubSignIn): Steps<GitHubSignInResult> {
  const { workspaceUser: user, workspaceInvite: invite, workspaceMember: member } = q.t;
  const known = yield* q.one(
    q.orm.select({ id: user.id }).from(user).where(eq(user.githubId, input.github.id)),
  );
  const current =
    known === undefined ? null : yield* workspaceMemberSteps(q, input.workspaceId, known.id);
  if (current !== null) {
    if (current.revokedAt !== null || !current.active) return { outcome: "revoked" };
    yield* githubUserSteps(q, input.github, input.newUserId);
    yield* joinStandaloneTeamSteps(q, input.workspaceId, current.userId);
    return { outcome: "signed-in", userId: current.userId };
  }
  const open = yield* q.one(
    q.orm
      .select({ id: invite.id, role: invite.role })
      .from(invite)
      .where(
        and(
          eq(invite.workspaceId, input.workspaceId),
          eq(invite.githubLogin, input.github.login.toLowerCase()),
          isNull(invite.acceptedAt),
          isNull(invite.revokedAt),
        ),
      ),
  );
  if (open === undefined) return { outcome: "not-invited" };
  const userId = yield* githubUserSteps(q, input.github, input.newUserId);
  yield* q.exec(
    q.orm.insert(member).values({
      workspaceId: input.workspaceId,
      userId,
      role: open.role,
      source: "invite",
      active: 1,
      checkedAt: input.now,
    }),
  );
  yield* joinStandaloneTeamSteps(q, input.workspaceId, userId);
  yield* q.exec(
    q.orm
      .update(invite)
      .set({ acceptedAt: input.now, acceptedUserId: userId })
      .where(eq(invite.id, open.id)),
  );
  yield* auditWorkspaceAccessSteps(q, {
    workspaceId: input.workspaceId,
    userId,
    action: "invite.accepted",
    subject: input.github.login.toLowerCase(),
    now: input.now,
  });
  return { outcome: "signed-in", userId };
}

export async function signInWithGitHub(store: Db, input: GitHubSignIn) {
  return store.transaction((q) => signInWithGitHubSteps(q, input));
}

type StandaloneClaim = {
  tokenHash: string;
  workspaceId: string;
  name: string;
  github: GitHubSignInIdentity;
  newUserId: string;
  now: number;
};

/** The first person to open the setup link creates the workspace and becomes its admin. */
export function* claimStandaloneWorkspaceSteps(q: Q, input: StandaloneClaim) {
  const userId = yield* githubUserSteps(q, input.github, input.newUserId);
  const workspace = yield* consumeWorkspaceBootstrapSteps(q, {
    id: input.workspaceId,
    organizationId: null,
    name: input.name,
    tokenHash: input.tokenHash,
    userId,
    now: input.now,
  });
  yield* joinStandaloneTeamSteps(q, workspace.id, userId);
  return { workspace, userId };
}

export async function claimStandaloneWorkspace(store: Db, input: StandaloneClaim) {
  return store.transaction((q) => claimStandaloneWorkspaceSteps(q, input));
}

/**
 * Who may decide on a work item that has no source: the person who started it,
 * and an admin of the workspace that person belongs to. Anyone else may not.
 * An item with no recorded starter can be decided by an admin of the
 * workspace that has no Linear organization.
 */
export function* sourcelessItemDeciderSteps(
  q: Q,
  input: { itemId: string; workspaceId: string; userId: string },
): Steps<boolean> {
  const { workItem, workspace } = q.t;
  const member = yield* workspaceMemberSteps(q, input.workspaceId, input.userId);
  if (!workspaceMemberUsable(member)) return false;
  const row = yield* q.one(
    q.orm
      .select({ owner: workItem.ownerUserId })
      .from(workItem)
      .where(eq(workItem.id, input.itemId)),
  );
  if (row === undefined) return false;
  if (row.owner === input.userId) return true;
  if (member.role !== "admin") return false;
  if (row.owner !== null) {
    const owner = yield* workspaceMemberSteps(q, input.workspaceId, row.owner);
    return owner !== null;
  }
  const standalone = yield* q.one(
    q.orm
      .select({ id: workspace.id })
      .from(workspace)
      .where(and(eq(workspace.id, input.workspaceId), isNull(workspace.linearOrganizationId))),
  );
  return standalone !== undefined;
}
