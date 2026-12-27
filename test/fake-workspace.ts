import { isBlockerSatisfied, type WorkItemState } from "../src/core";
import {
  getTaskModeSteps,
  getConfirmedRemoteMergeSteps,
  recordConfirmedRemoteMerge,
  type Db,
  type Q,
  type ReadinessInputs,
  type Steps,
} from "../src/db";
import { and, asc, desc, eq, inArray, notExists, notInArray, sql } from "drizzle-orm";
import { itemDependenciesCurrentSteps, recordItemDependenciesSteps } from "../src/intake";
import { createAdmission, dispatch, type ItemAdmission } from "../src/scheduler";

type AdmissionOptions = Omit<Parameters<typeof createAdmission>[0], "db">;

export function workspaceAdmission(store: Db, options: AdmissionOptions = {}): ItemAdmission {
  const admission = createAdmission({ db: store, ...options });
  const joined =
    <R>(check: (q: Q, id: string) => Steps<R>, byItem: boolean) =>
    (id: string): Promise<R> =>
      store.run(function* (q) {
        yield* joinFakeWorkspaceSteps(q, id, byItem);
        return yield* check(q, id);
      });
  const joinedSteps = <R>(
    check: (q: Q, id: string, inputs?: ReadinessInputs) => Steps<R>,
    byItem: boolean,
  ) =>
    function* (q: Q, id: string, inputs?: ReadinessInputs): Steps<R> {
      if (!inputs) yield* joinFakeWorkspaceSteps(q, id, byItem);
      return yield* check(q, id, inputs);
    };
  return {
    canDispatchDelegation: joined(admission.steps.canDispatchDelegation, false),
    canStart: joined(admission.steps.canStart, true),
    canMerge: joined(admission.steps.canMerge, true),
    steps: {
      canDispatchDelegation: joinedSteps(admission.steps.canDispatchDelegation, false),
      canStart: joinedSteps(admission.steps.canStart, true),
      canMerge: joinedSteps(admission.steps.canMerge, true),
      *readiness(q: Q, itemIds: readonly string[]): Steps<ReadinessInputs> {
        for (const id of itemIds) yield* joinFakeWorkspaceSteps(q, id, true);
        return yield* admission.steps.readiness!(q, itemIds);
      },
    },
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
  if (items.length === 0) return;
  const unstarted = items.filter((row) => row.workspaceId === null);
  const workspaceId = unstarted.length > 0 ? yield* fakeWorkspaceSteps(q) : null;
  for (const row of unstarted)
    yield* q.exec(
      q.orm.insert(q.t.workStart).values({
        itemId: row.id,
        workspaceId: workspaceId!,
        idempotencyKey: `fake:${row.id}`,
        mode: "code",
        proposedBy: FAKE_STARTER,
        proposedAt: 0,
        startedBy: FAKE_STARTER,
        startedAt: 0,
      }),
    );
  for (const { id: itemId, workspaceId: own } of items) {
    const target = { itemId, workspaceId: own ?? workspaceId! };
    const fresh = yield* readsSteps(q, itemId);
    const snapshot = q.t.itemDependencySnapshot;
    const saved = yield* q.one(
      q.orm
        .select({ generation: snapshot.generation, blockerStates: snapshot.blockerStates })
        .from(snapshot)
        .where(eq(snapshot.itemId, itemId)),
    );
    const savedStates =
      typeof saved?.blockerStates === "string"
        ? saved.blockerStates
        : JSON.stringify(saved?.blockerStates);
    if (
      saved !== undefined &&
      savedStates === JSON.stringify([...fresh.states]) &&
      (yield* itemDependenciesCurrentSteps(q, target))
    )
      continue;
    try {
      yield* recordItemDependenciesSteps(
        q,
        { ...target, expectedGeneration: saved?.generation ?? 0 },
        fresh,
      );
    } catch {
      continue;
    }
  }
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
        githubId: null,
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

function* readsSteps(q: Q, itemId: string) {
  const item = q.t.workItem;
  const block = q.t.workDependency;
  const edges = yield* q.all(
    q.orm
      .select({
        blockerLinearIssueId: block.blockerRef,
        blockedLinearIssueId: block.blockedRef,
      })
      .from(block)
      .innerJoin(item, eq(item.linearIssueId, block.blockedRef))
      .where(eq(item.id, itemId)),
  );
  const delegationId = q.orm
    .select({ id: item.delegationId })
    .from(item)
    .where(eq(item.id, itemId));
  const states = new Map<string, "completed" | "started">();
  for (const { blockerLinearIssueId: id } of edges) {
    const blocker = yield* q.one(
      q.orm
        .select({
          id: item.id,
          state: sql<WorkItemState>`${item.state}`,
          delivery: item.delivery,
          deliveredHead: item.deliveredHead,
        })
        .from(item)
        .where(
          and(eq(item.linearIssueId, id), present(q), inArray(item.delegationId, delegationId)),
        )
        .orderBy(desc(item.position), desc(item.createdAt), desc(item.id))
        .limit(1),
    );
    const satisfied =
      !blocker ||
      isBlockerSatisfied({
        ...blocker,
        mode: yield* getTaskModeSteps(q, blocker.id),
        mergeSha: (yield* getConfirmedRemoteMergeSteps(q, blocker.id))?.mergeSha ?? null,
      });
    states.set(id, satisfied ? "completed" : "started");
  }
  return { edges, states, identifiers: new Map<string, string>(), evidence: {} };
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
