import { expect, test } from "bun:test";
import { standaloneTeamId, type Db } from "../src/db";
import { createAdmission } from "../src/scheduler";
import { saveAndStartWorkSteps } from "../src/work-start";
import { tempStore } from "./pglite";

const WORKSPACE = "01JZSTANDALONE00000000000W";
const ADMIN = "01JZSTANDALONE00000000000U";

async function standaloneWorkspace(db: Db) {
  await db.transaction(function* (q) {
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
        checkedAt: 1,
      }),
    );
    yield* q.exec(
      q.orm
        .insert(q.t.workspaceUserTeam)
        .values({ workspaceId: WORKSPACE, userId: ADMIN, teamId: standaloneTeamId(WORKSPACE) }),
    );
    yield* q.exec(
      q.orm.insert(q.t.repositoryCatalog).values({
        repository: "acme/widgets",
        owner: "acme",
        repo: "widgets",
        remoteUrl: "https://github.com/acme/widgets.git",
        defaultBranch: "main",
        refreshedAt: 1,
      }),
    );
    yield* q.exec(
      q.orm.insert(q.t.workspaceRepository).values({
        workspaceId: WORKSPACE,
        teamId: standaloneTeamId(WORKSPACE),
        repository: "acme/widgets",
      }),
    );
  });
  const started = await db.transaction((q) =>
    saveAndStartWorkSteps(q, {
      actor: { workspaceId: WORKSPACE, userId: ADMIN },
      idempotencyKey: "standalone-start",
      title: "Sort widgets by colour",
      brief: "Sort the widget list by colour.",
      repository: "acme/widgets",
      mode: "code",
    }),
  );
  if (!started.ok) throw new Error(started.refusal.message);
  return started.item.id;
}

test("admission lets work with no issue start and merge in a set up workspace, and holds starts without one", async () => {
  const { db, close } = await tempStore();
  try {
    const itemId = await standaloneWorkspace(db);
    const ready = createAdmission({ db, workspace: true });
    expect(await ready.canStart(itemId)).toEqual({ ok: true });
    expect(await ready.canMerge(itemId)).toEqual({ ok: true });
    expect(await ready.canMerge("absent")).toEqual({ ok: false, held: "missing" });
    const unset = createAdmission({ db, workspace: false });
    expect(await unset.canStart(itemId)).toEqual({ ok: false, held: "workspace" });
  } finally {
    await close();
  }
});
