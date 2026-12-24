import { standaloneTeamId } from "../../../src/db";
import type { ProofContext } from "../harness";

export const WORKSPACE = "01JZSTANDALONE00000000000W";
export const ADMIN = "01JZSTANDALONE00000000000U";

/**
 * The workspace a GitHub sign-in claims: no Linear organization, one team, one admin, and the
 * fixture repository connected through the GitHub App's catalog.
 */
export async function seedStandaloneWorkspace(proof: ProofContext): Promise<void> {
  await proof.store.transaction(function* (q) {
    yield* q.exec(
      q.orm
        .insert(q.t.workspace)
        .values({ id: WORKSPACE, linearOrganizationId: null, name: "Acme", createdAt: 1 }),
    );
    yield* q.exec(
      q.orm.insert(q.t.workspaceUser).values({
        id: ADMIN,
        linearUserId: null,
        githubId: 1,
        name: "Ada",
        email: "ada@example.test",
      }),
    );
    yield* q.exec(
      q.orm.insert(q.t.workspaceMember).values({
        workspaceId: WORKSPACE,
        userId: ADMIN,
        role: "admin",
        source: "invite",
        active: 1,
        checkedAt: Date.now(),
      }),
    );
    yield* q.exec(
      q.orm
        .insert(q.t.workspaceUserTeam)
        .values({ workspaceId: WORKSPACE, userId: ADMIN, teamId: standaloneTeamId(WORKSPACE) }),
    );
  });
  await connectRepository(proof, WORKSPACE);
}

export async function connectRepository(proof: ProofContext, workspaceId: string) {
  await proof.store.transaction(function* (q) {
    yield* q.exec(
      q.orm.insert(q.t.repositoryCatalog).values({
        repository: "acme/widgets",
        owner: "acme",
        repo: "widgets",
        remoteUrl: proof.origin,
        defaultBranch: "main",
        refreshedAt: Date.now(),
      }),
    );
    yield* q.exec(
      q.orm.insert(q.t.workspaceRepository).values({
        workspaceId,
        teamId: standaloneTeamId(workspaceId),
        repository: "acme/widgets",
      }),
    );
  });
}
