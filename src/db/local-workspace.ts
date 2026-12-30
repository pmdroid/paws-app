import { startOnboardingSteps } from "./onboarding";
import { eq, isNotNull, or } from "drizzle-orm";
import type { Db, Q, Steps } from "./db";
import { auditWorkspaceAccessSteps } from "./workspace";
import {
  claimWorkspaceModeSteps,
  storedWorkspaceModeSteps,
  type StoredWorkspaceMode,
} from "./workspace-mode";

const LOCAL_OWNER = { name: "Owner", email: "owner@paws.invalid", localOwner: 1 };

/* Invariant: The same traces that migration 0208 looks for. One of them means that this Paws was already connected, so it never opens as local. */
function* connectedTraceSteps(q: Q): Steps<boolean> {
  const { workspaceUser } = q.t;
  for (const table of [
    q.t.workspace,
    q.t.workspaceInvite,
    q.t.workspaceGithubConnection,
    q.t.issueSourceInstall,
    q.t.linearInstallationPermission,
  ] as const)
    if ((yield* q.all(q.orm.select().from(table).limit(1))).length > 0) return true;
  const signedIn = yield* q.all(
    q.orm
      .select({ id: workspaceUser.id })
      .from(workspaceUser)
      .where(or(isNotNull(workspaceUser.linearUserId), isNotNull(workspaceUser.githubId)))
      .limit(1),
  );
  return signedIn.length > 0;
}

/* Invariant: The stored mode wins. A trace of a connected Paws without a stored mode is stored as connected. */
export function* knownWorkspaceModeSteps(q: Q): Steps<StoredWorkspaceMode | null> {
  const stored = yield* storedWorkspaceModeSteps(q);
  if (stored !== null || !(yield* connectedTraceSteps(q))) return stored;
  return (yield* claimWorkspaceModeSteps(q, "connected")).mode;
}

export type LocalWorkspaceInput = { workspaceId: string; userId: string; now: number };

/* Invariant: The mode, the workspace and its one owner are written in one transaction, so no start finds a local Paws without its owner. */
export async function openLocalWorkspace(
  store: Db,
  input: LocalWorkspaceInput,
): Promise<StoredWorkspaceMode> {
  return store.transaction(function* (q) {
    const { workspace, workspaceMember, workspaceUser } = q.t;
    const known = yield* knownWorkspaceModeSteps(q);
    if (known !== null) return known;
    const { mode, claimed } = yield* claimWorkspaceModeSteps(q, "local");
    if (!claimed) return mode;
    yield* q.exec(
      q.orm.insert(workspace).values({
        id: input.workspaceId,
        linearOrganizationId: null,
        name: "Paws",
        createdAt: input.now,
      }),
    );
    yield* q.exec(q.orm.insert(workspaceUser).values({ id: input.userId, ...LOCAL_OWNER }));
    yield* q.exec(
      q.orm.insert(workspaceMember).values({
        workspaceId: input.workspaceId,
        userId: input.userId,
        role: "admin",
        source: "local",
        active: 1,
        checkedAt: input.now,
      }),
    );
    yield* startOnboardingSteps(q, { ...input, role: "admin" }, input.now);
    yield* auditWorkspaceAccessSteps(q, {
      workspaceId: input.workspaceId,
      userId: input.userId,
      action: "workspace.opened_locally",
      subject: input.workspaceId,
      now: input.now,
    });
    return mode;
  });
}

export function* localOwnerSteps(q: Q): Steps<{ workspaceId: string; userId: string } | null> {
  const { workspaceMember: member } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ workspaceId: member.workspaceId, userId: member.userId })
      .from(member)
      .where(eq(member.source, "local")),
  );
  return row ?? null;
}
