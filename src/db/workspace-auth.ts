import { and, asc, count, eq, gt, isNotNull, isNull, lte } from "drizzle-orm";
import { type Q, type Steps, type Db } from "./db";
import {
  auditWorkspaceAccessSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  workspaceMemberUsableWhere,
  syncWorkspaceMemberSteps,
  type WorkspaceRole,
} from "./workspace";

export type WorkspaceOAuthRequest = {
  stateHash: string;
  browserHash: string;
  bootstrapHash: string | null;
  assignmentHash?: string | null;
  sealedSetup?: string;
  expiresAt: number;
};

export function* saveWorkspaceOAuthRequestSteps(
  q: Q,
  input: WorkspaceOAuthRequest,
): Steps<boolean> {
  const { workspaceOauthRequest: request } = q.t;
  yield* q.exec(q.orm.delete(request).where(lte(request.expiresAt, input.expiresAt - 600_000)));
  const stored = yield* q.one(q.orm.select({ count: count() }).from(request));
  if (stored!.count >= 1_000) return false;
  yield* q.exec(
    q.orm.insert(request).values({
      stateHash: input.stateHash,
      browserHash: input.browserHash,
      // Security: GitHub PKCE uses a browser secret. Only the one-time encrypted App setup uses this slot.
      verifier: input.sealedSetup ?? "",
      bootstrapHash: input.bootstrapHash,
      expiresAt: input.expiresAt,
      assignmentHash: input.assignmentHash ?? null,
      provider: "github",
    }),
  );
  return true;
}

export function* consumeWorkspaceOAuthRequestSteps(
  q: Q,
  stateHash: string,
  browserHash: string,
  now: number,
): Steps<WorkspaceOAuthRequest | null> {
  const { workspaceOauthRequest: request } = q.t;
  const row = yield* q.one(
    q.orm
      .delete(request)
      .where(
        and(
          eq(request.stateHash, stateHash),
          eq(request.browserHash, browserHash),
          eq(request.provider, "github"),
          gt(request.expiresAt, now),
        ),
      )
      .returning({
        stateHash: request.stateHash,
        browserHash: request.browserHash,
        bootstrapHash: request.bootstrapHash,
        assignmentHash: request.assignmentHash,
        sealedSetup: request.verifier,
        expiresAt: request.expiresAt,
      }),
  );
  return row ?? null;
}

export function* listUserWorkspacesSteps(q: Q, userId: string) {
  const { workspace: w, workspaceMember: m } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ id: w.id, name: w.name, role: m.role })
      .from(w)
      .innerJoin(m, eq(m.workspaceId, w.id))
      .where(and(eq(m.userId, userId), workspaceMemberUsableWhere(m)))
      .orderBy(asc(w.name), asc(w.id)),
  );
  return rows as { id: string; name: string; role: WorkspaceRole }[];
}

export async function listUserWorkspaces(store: Db, userId: string) {
  return store.run((q) => listUserWorkspacesSteps(q, userId));
}

export function* listWorkspaceMembersSteps(q: Q, workspaceId: string) {
  const { workspaceMember: m, workspaceUser: u } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({
        id: u.id,
        name: u.name,
        role: m.role,
        active: m.active,
        revokedAt: m.revokedAt,
        revokedBy: m.revokedBy,
      })
      .from(m)
      .innerJoin(u, eq(u.id, m.userId))
      .where(eq(m.workspaceId, workspaceId))
      .orderBy(asc(u.name), asc(u.id)),
  );
  return rows as ((typeof rows)[number] & { role: WorkspaceRole })[];
}

export function* activeWorkspaceLinearUserIdsSteps(q: Q, workspaceId: string) {
  const { workspaceMember: member, workspaceUser: user } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ id: user.linearUserId })
      .from(member)
      .innerJoin(user, eq(user.id, member.userId))
      .where(and(eq(member.workspaceId, workspaceId), eq(member.active, 1)))
      .orderBy(asc(user.id)),
  );
  return rows.flatMap(({ id }) => (id === null ? [] : [id]));
}

export async function listWorkspaceMembers(store: Db, workspaceId: string) {
  return store.run((q) => listWorkspaceMembersSteps(q, workspaceId));
}

export function* requireWorkspaceAdminSteps(
  q: Q,
  workspaceId: string,
  actorId: string,
): Steps<void> {
  const actor = yield* workspaceMemberSteps(q, workspaceId, actorId);
  if (actor?.role !== "admin" || !workspaceMemberUsable(actor))
    throw new Error("Workspace administration is required.");
}

type RoleChange = {
  workspaceId: string;
  actorId: string;
  userId: string;
  role: WorkspaceRole;
  now: number;
};

export function* setWorkspaceRoleSteps(q: Q, input: RoleChange): Steps<void> {
  const { workspaceMember: m } = q.t;
  const member = yield* workspaceMemberSteps(q, input.workspaceId, input.userId);
  if (member === null || !workspaceMemberUsable(member))
    throw new Error("An active workspace member is required.");
  if (member.role === "admin" && input.role !== "admin") {
    const admins = yield* q.one(
      q.orm
        .select({ count: count() })
        .from(m)
        .where(
          and(
            eq(m.workspaceId, input.workspaceId),
            eq(m.role, "admin"),
            workspaceMemberUsableWhere(m),
          ),
        ),
    );
    if (admins!.count <= 1) throw new Error("The workspace must keep an active admin.");
  }
  yield* q.exec(
    q.orm
      .update(m)
      .set({ role: input.role, manualRole: input.role, source: "manual" })
      .where(and(eq(m.workspaceId, input.workspaceId), eq(m.userId, input.userId))),
  );
  yield* auditWorkspaceAccessSteps(q, {
    workspaceId: input.workspaceId,
    userId: input.actorId,
    action: "member.role.changed",
    subject: `${input.userId}:${input.role}`,
    now: input.now,
  });
}

type RoleChangeInput = RoleChange & {
  verified?: { active: boolean; guest: boolean; teamIds: readonly string[] };
};

export function* changeWorkspaceRoleSteps(q: Q, input: RoleChangeInput) {
  yield* requireWorkspaceAdminSteps(q, input.workspaceId, input.actorId);
  if (input.verified !== undefined) {
    if (
      !(yield* syncWorkspaceMemberSteps(q, {
        ...input,
        active: input.verified.active && !input.verified.guest,
        role: "member",
        teamIds: input.verified.teamIds,
      }))
    )
      throw new Error("Linear membership changed. Try again.");
    if (input.verified.guest) return "Linear guests can't use Paws.";
    if (!input.verified.active) return "Current Linear membership is required.";
  }
  yield* setWorkspaceRoleSteps(q, input);
  return null;
}

export async function changeWorkspaceRole(store: Db, input: RoleChangeInput): Promise<void> {
  const error = await store.transaction((q) => changeWorkspaceRoleSteps(q, input));
  if (error !== null) throw new Error(error);
}

type RepositoriesChange = {
  workspaceId: string;
  actorId: string;
  repositories: readonly { repository: string; teamId: string }[];
  now: number;
};

export function* replaceWorkspaceRepositoriesSteps(q: Q, input: RepositoriesChange): Steps<void> {
  const { workspaceRepository: repository } = q.t;
  yield* requireWorkspaceAdminSteps(q, input.workspaceId, input.actorId);
  yield* q.exec(q.orm.delete(repository).where(eq(repository.workspaceId, input.workspaceId)));
  for (const entry of input.repositories)
    yield* q.exec(
      q.orm.insert(repository).values({
        workspaceId: input.workspaceId,
        repository: entry.repository,
        teamId: entry.teamId,
      }),
    );
  yield* auditWorkspaceAccessSteps(q, {
    workspaceId: input.workspaceId,
    userId: input.actorId,
    action: "repositories.changed",
    subject: input.workspaceId,
    now: input.now,
  });
}

export async function replaceWorkspaceRepositories(
  store: Db,
  input: RepositoriesChange,
): Promise<void> {
  await store.transaction((q) => replaceWorkspaceRepositoriesSteps(q, input));
}

export function* listWorkspaceRepositoryNamesSteps(q: Q, workspaceId?: string): Steps<string[]> {
  const { workspaceGithubConnection: connection, workspaceRepository: repository } = q.t;
  const mapped = yield* q.all(
    q.orm
      .select({ repository: repository.repository })
      .from(repository)
      .where(workspaceId === undefined ? undefined : eq(repository.workspaceId, workspaceId))
      .orderBy(asc(repository.repository)),
  );
  const connections = yield* q.all(
    q.orm
      .select({ repositories: connection.repositories })
      .from(connection)
      .where(workspaceId === undefined ? undefined : eq(connection.workspaceId, workspaceId))
      .orderBy(asc(connection.workspaceId)),
  );
  const connected = connections.flatMap((row) => {
    try {
      const names: unknown = JSON.parse(row.repositories);
      return Array.isArray(names)
        ? names.filter((name): name is string => typeof name === "string")
        : [];
    } catch {
      return [];
    }
  });
  const seen = new Set<string>();
  return [...mapped.map((row) => row.repository), ...connected].filter((name) => {
    const key = name.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function* listWorkspaceRepositoriesSteps(q: Q, workspaceId: string) {
  const { workspaceRepository: repository } = q.t;
  return yield* q.all(
    q.orm
      .select({ repository: repository.repository, teamId: repository.teamId })
      .from(repository)
      .where(eq(repository.workspaceId, workspaceId))
      .orderBy(asc(repository.repository), asc(repository.teamId)),
  );
}

export async function listWorkspaceRepositories(store: Db, workspaceId: string) {
  return store.run((q) => listWorkspaceRepositoriesSteps(q, workspaceId));
}

export function* memberRepositoriesSteps(
  q: Q,
  workspaceId: string,
  userId: string,
): Steps<string[]> {
  const member = yield* workspaceMemberSteps(q, workspaceId, userId);
  if (!workspaceMemberUsable(member)) return [];
  if (member.role === "admin") return yield* listWorkspaceRepositoryNamesSteps(q, workspaceId);
  return [
    ...new Set(
      (yield* listWorkspaceRepositoriesSteps(q, workspaceId))
        .filter((entry) => member.teamIds.includes(entry.teamId))
        .map((entry) => entry.repository),
    ),
  ];
}

export function* countWorkspaceRepositoriesSteps(q: Q, workspaceId: string): Steps<number> {
  const { workspaceRepository: repository } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ count: count() })
      .from(repository)
      .where(eq(repository.workspaceId, workspaceId)),
  );
  return Number(row?.count ?? 0);
}

export function* distinctWorkspaceRepositoriesSteps(q: Q) {
  const { workspaceRepository: repository } = q.t;
  const rows = yield* q.all(
    q.orm
      .selectDistinct({ repository: repository.repository })
      .from(repository)
      .orderBy(asc(repository.repository)),
  );
  return rows.map((row) => row.repository);
}

export function* workspaceMemberNamesSteps(q: Q, workspaceId: string | null) {
  const { workspaceMember: m, workspaceUser: u } = q.t;
  const columns = { id: u.id, linearUserId: u.linearUserId, name: u.name };
  if (workspaceId === null) return yield* q.all(q.orm.select(columns).from(u));
  return yield* q.all(
    q.orm
      .select(columns)
      .from(m)
      .innerJoin(u, eq(u.id, m.userId))
      .where(eq(m.workspaceId, workspaceId)),
  );
}

export function* holdGitHubAdminSteps(q: Q, workspaceId: string, userId: string, githubId: number) {
  const { workspaceUser: user, workspaceMember: member } = q.t;
  const admin = yield* q.one(
    q.orm
      .select({ id: user.id })
      .from(user)
      .innerJoin(member, eq(member.userId, user.id))
      .where(
        and(
          eq(user.id, userId),
          eq(user.githubId, githubId),
          eq(member.workspaceId, workspaceId),
          eq(member.role, "admin"),
          workspaceMemberUsableWhere(member),
        ),
      )
      .for("update"),
  );
  if (!admin) throw new Error("The same active GitHub administrator is required.");
}

/* Security: The owner of a local Paws never signs in with GitHub, so the account that they linked under Your account names them. In a Paws with sign-in a link starts no work. */
function* linkedLocalOwnerSteps(q: Q, workspaceId: string, githubId: number) {
  const { workspaceUser: user, verifiedGithubAttribution: link } = q.t;
  return yield* q.one(
    q.orm
      .select({ userId: user.id })
      .from(link)
      .innerJoin(user, eq(user.id, link.userId))
      .where(
        and(
          eq(user.localOwner, 1),
          eq(link.workspaceId, workspaceId),
          eq(link.githubId, githubId),
          isNotNull(link.consentedAt),
          isNull(link.revokedAt),
        ),
      ),
  );
}

export function* githubIssueMemberSteps(
  q: Q,
  workspaceId: string,
  repository: string,
  githubId: number,
) {
  const user = q.t.workspaceUser;
  const signedIn = yield* q.one(
    q.orm.select({ userId: user.id }).from(user).where(eq(user.githubId, githubId)),
  );
  const row = signedIn ?? (yield* linkedLocalOwnerSteps(q, workspaceId, githubId));
  if (!row) return null;
  const member = yield* workspaceMemberSteps(q, workspaceId, row.userId);
  if (!workspaceMemberUsable(member) || !["admin", "member"].includes(member.role)) return null;
  const names = yield* memberRepositoriesSteps(q, workspaceId, row.userId);
  return names.some((name) => name.toLowerCase() === repository.toLowerCase())
    ? { workspaceId, userId: row.userId }
    : null;
}
