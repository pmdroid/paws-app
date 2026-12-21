import { isBlockerSatisfied, type WorkItemState } from "../src/core";
import {
  bindLinearSessionTaskSteps,
  getTaskModeSteps,
  getConfirmedRemoteMergeSteps,
  recordConfirmedRemoteMerge,
  recordLinearInstallationSteps,
  type Db,
  type Q,
  type ReadinessInputs,
  type Steps,
} from "../src/db";
import { and, asc, desc, eq, inArray, isNotNull, notExists, notInArray, sql } from "drizzle-orm";
import { itemDependenciesCurrentSteps, recordItemDependenciesSteps } from "../src/intake";
import { createAdmission, dispatch, type ItemAdmission } from "../src/scheduler";

type AdmissionOptions = Omit<Parameters<typeof createAdmission>[0], "db">;
type Session = {
  sessionId: string;
  organizationId: string | null;
  clientId: string | null;
  appUserId: string | null;
  teamId: string | null;
};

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
  const fallback =
    (yield* q.one(
      q.orm
        .select({ org: q.t.workspace.linearOrganizationId })
        .from(q.t.workspace)
        .orderBy(asc(q.t.workspace.createdAt), asc(q.t.workspace.id))
        .limit(1),
    ))?.org ?? "org";
  const items = yield* q.all(
    q.orm
      .select({ id: item.id, sessionId: item.sessionKey })
      .from(item)
      .where(and(eq(item.delegationId, delegationId), open(q), present(q))),
  );
  if (items.length === 0) return;
  // Work started in Paws belongs to its workspace through its start, not a Linear session. Only
  // work with no Linear session can have started in Paws, so Linear work skips the lookup.
  const unbound = items.filter((row) => row.sessionId === null).map((row) => row.id);
  const started =
    unbound.length > 0 &&
    (yield* q.one(
      q.orm
        .select({ itemId: q.t.workStart.itemId })
        .from(q.t.workStart)
        .where(inArray(q.t.workStart.itemId, unbound))
        .limit(1),
    ));
  if (started) return;
  if (items.every((row) => row.sessionId === null)) {
    const sessionId = `session-${delegationId}`;
    yield* installSteps(q, { sessionId, organizationId: fallback });
    yield* bindLinearSessionTaskSteps(q, sessionId, delegationId);
  }
  const session = q.t.linearSession;
  const sessions: Session[] = yield* q.all(
    q.orm
      .selectDistinct({
        sessionId: sql<string>`${item.sessionKey}`,
        organizationId: session.organizationId,
        clientId: session.oauthClientId,
        appUserId: session.appUserId,
        teamId: session.teamId,
      })
      .from(item)
      .leftJoin(session, eq(session.sessionId, item.sessionKey))
      .where(and(eq(item.delegationId, delegationId), isNotNull(item.sessionKey), open(q))),
  );
  for (const row of sessions) {
    const organizationId = row.organizationId ?? fallback;
    yield* ensureWorkspaceSteps(q, organizationId);
    if (row.organizationId && row.clientId && row.appUserId && row.teamId) continue;
    yield* installSteps(q, { ...row, organizationId });
  }
  for (const { id: itemId } of items) {
    const workspaceId = (yield* q.one(
      q.orm
        .select({ id: q.t.workspace.id })
        .from(item)
        .innerJoin(session, eq(session.sessionId, item.sessionKey))
        .innerJoin(q.t.workspace, eq(q.t.workspace.linearOrganizationId, session.organizationId))
        .where(eq(item.id, itemId)),
    ))?.id;
    if (workspaceId === undefined) continue;
    const target = { itemId, workspaceId };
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

function* installSteps(
  q: Q,
  session: Partial<Session> & { sessionId: string; organizationId: string },
): Steps<void> {
  yield* ensureWorkspaceSteps(q, session.organizationId);
  yield* recordLinearInstallationSteps(q, {
    sessionId: session.sessionId,
    organizationId: session.organizationId,
    oauthClientId: session.clientId ?? "client",
    appUserId: session.appUserId ?? "app",
    teamId: session.teamId ?? "team",
    observedAtMs: 0,
  });
}

function* ensureWorkspaceSteps(q: Q, organizationId: string): Steps<void> {
  yield* q.exec(
    q.orm
      .insert(q.t.workspace)
      .values({
        id: organizationId === "org" ? "workspace" : `workspace-${organizationId}`,
        linearOrganizationId: organizationId,
        name: "Workspace",
        createdAt: 0,
      })
      .onConflictDoNothing({ target: q.t.workspace.linearOrganizationId }),
  );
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
        .select({ id: item.id, state: sql<WorkItemState>`${item.state}` })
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

/** Record the evidence a real merge writes before a fixture enters merged. */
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
