import { recordConfirmedRemoteMerge, type Db, type Q, type Steps } from "../src/db";
import { and, asc, eq, notExists, notInArray, sql } from "drizzle-orm";
import { createAdmission, dispatch, type Admission, type ItemAdmission } from "../src/scheduler";

type AdmissionOptions = Omit<Parameters<typeof createAdmission>[0], "db">;

export function workspaceAdmission(store: Db, options: AdmissionOptions = {}): ItemAdmission {
  const admission = createAdmission({ db: store, ...options });
  const steps = (check: (q: Q, id: string) => Steps<Admission>) =>
    function* (q: Q, id: string): Steps<Admission> {
      yield* joinFakeWorkspaceSteps(q, id, true);
      return yield* check(q, id);
    };
  const canStart = steps(admission.steps.canStart);
  const canMerge = steps(admission.steps.canMerge);
  return {
    ...admission,
    canStart: (id) => store.run((q) => canStart(q, id)),
    canMerge: (id) => store.run((q) => canMerge(q, id)),
    steps: { canStart, canMerge },
  };
}

export function workspaceDispatchPg(
  db: Db,
  options: Omit<Parameters<typeof dispatch>[1], "admission">,
): Promise<string[]> {
  return dispatch(db, { ...options, admission: workspaceAdmission(db) });
}

export function joinFakeWorkspacePg(db: Db, delegationId: string): Promise<void> {
  return db.run((q) => joinFakeWorkspaceSteps(q, delegationId, false));
}

const open = (q: Q) => notInArray(q.t.workItem.state, ["completed", "merged", "cancelled"]);

const present = (q: Q) =>
  notExists(
    q.orm
      .select({ one: sql`1` })
      .from(q.t.workItemSpecification)
      .where(
        and(
          eq(q.t.workItemSpecification.itemId, q.t.workItem.id),
          eq(q.t.workItemSpecification.present, 0),
        ),
      ),
  );

function* joinFakeWorkspaceSteps(q: Q, id: string, byItem: boolean): Steps<void> {
  const item = q.t.workItem;
  const delegationId = byItem
    ? (yield* q.one(q.orm.select({ id: item.delegationId }).from(item).where(eq(item.id, id))))?.id
    : id;
  if (delegationId === undefined) return;
  const items = yield* q.all(
    q.orm
      .select({ id: item.id, workspaceId: q.t.workStart.workspaceId })
      .from(item)
      .leftJoin(q.t.workStart, eq(q.t.workStart.itemId, item.id))
      .where(and(eq(item.delegationId, delegationId), open(q), present(q))),
  );
  const unstarted = items.filter((row) => row.workspaceId === null);
  if (unstarted.length === 0) return;
  const workspaceId = yield* fakeWorkspaceSteps(q);
  for (const row of unstarted)
    yield* q.exec(
      q.orm.insert(q.t.workStart).values({
        itemId: row.id,
        workspaceId,
        idempotencyKey: `fake:${row.id}`,
        mode: "code",
        proposedBy: FAKE_STARTER,
        proposedAt: 0,
        startedBy: FAKE_STARTER,
        startedAt: 0,
      }),
    );
}

const FAKE_STARTER = "fake-starter";

function* fakeWorkspaceSteps(q: Q): Steps<string> {
  const { workspace, workspaceUser } = q.t;
  yield* q.exec(
    q.orm
      .insert(workspaceUser)
      .values({
        id: FAKE_STARTER,
        linearUserId: null,
        githubId: 2,
        name: "Starter",
        email: "starter@example.invalid",
      })
      .onConflictDoNothing(),
  );
  const first = yield* q.one(
    q.orm
      .select({ id: workspace.id })
      .from(workspace)
      .orderBy(asc(workspace.createdAt), asc(workspace.id))
      .limit(1),
  );
  if (first) return first.id;
  yield* q.exec(
    q.orm
      .insert(workspace)
      .values({ id: "workspace", linearOrganizationId: null, name: "Workspace", createdAt: 0 }),
  );
  return "workspace";
}

export async function confirmFakeMergePg(db: Db, itemId: string): Promise<void> {
  await recordConfirmedRemoteMerge(db, {
    itemId,
    repositoryOwner: "owner",
    repositoryName: "repo",
    pullNumber: 1,
    pullUrl: null,
    mergeSha: `merge-${itemId}`,
    confirmedAt: 1000,
  });
}
