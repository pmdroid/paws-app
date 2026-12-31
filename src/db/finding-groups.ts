import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lte,
  notExists,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { findingsMovedSteps } from "./findings-import";
import { ITEM_DEPENDENCY } from "./task-blocks";
import { LINEAR_PROVIDER, TERMINAL_WORK_ITEM_STATES } from "../core";
import { type Q, type Steps, type Db } from "./db";
import { workspaceMemberUsableWhere } from "./workspace";
import { nativeItemVisibilityKey } from "./visible-items";
import type { ReviewFindingRecord, ReviewFindingItem } from "./review-findings";

// Security: The helper can repeat a title in any group. Offer only workspace-wide native work.
export function* findingWorkSteps(q: Q, workspaceId: string, ids?: readonly string[]) {
  if (ids && !ids.length) return [];
  const { workStart: s, workItem: w, itemFiledIssue: origin } = q.t;
  const inherited = q.orm
    .select({ item: origin.itemId })
    .from(origin)
    .where(and(eq(origin.sourceKind, ITEM_DEPENDENCY), eq(origin.sourceRef, w.id)));
  const rows = yield* q.all(
    q.orm
      .select({ item: w.id, identifier: w.pawsKey, title: w.title, repository: s.repository })
      .from(s)
      .innerJoin(w, eq(w.id, s.itemId))
      .where(
        and(
          eq(s.workspaceId, workspaceId),
          isNotNull(s.repository),
          isNotNull(w.pawsKey),
          isNull(w.sessionKey),
          isNull(w.linearIssueId),
          isNull(w.issueProvider),
          notExists(inherited),
          notInArray(w.state, [...TERMINAL_WORK_ITEM_STATES]),
          ids ? inArray(w.id, [...ids]) : undefined,
        ),
      )
      .orderBy(desc(w.createdAt), w.id)
      .limit(200),
  );
  return rows.flatMap(({ item, identifier, title, repository }) =>
    identifier && repository && title ? [{ item, identifier, title, repository }] : [],
  );
}

export type SaveFindingGroup = (
  q: Q,
  input: {
    group: FindingGroup;
    actor: { workspaceId: string; userId: string };
    rows: ReviewFindingRecord[];
    items: Map<number, ReviewFindingItem[]>;
    sessions: readonly string[] | undefined;
    now: number;
  },
) => Steps<string>;

// Security: A public finding can share a follow-up with a private finding.
export function* hiddenFindingLinksSteps(
  q: Q,
  keys: readonly (string | null)[],
  sessions: readonly string[] | undefined,
): Steps<Set<string>> {
  const requested = [...new Set(keys.filter((key) => key !== null))];
  if (!sessions || !requested.length) return new Set();
  const { workItem } = q.t;
  const targets = yield* q.all(
    q.orm
      .select({ id: workItem.id, key: workItem.pawsKey })
      .from(workItem)
      .where(inArray(workItem.pawsKey, requested)),
  );
  const visible = new Set(sessions);
  return new Set(
    targets.flatMap(({ id, key }) =>
      key && !visible.has(nativeItemVisibilityKey(id)) ? [key] : [],
    ),
  );
}

export type FindingGroup = {
  id: string;
  workspaceId: string;
  repository: string;
  teamId: string;
  title: string;
  summary: string;
  scope: string;
  suggestedIssue: string | null;
  memberIds: number[];
  createdAt: number;
  runId: string;
  status: "open" | "filed" | "added" | "dismissed";
  statusReason: string | null;
  filedIssue: string | null;
  action: "file" | "add" | "dismiss" | null;
};
export type FindingGroupRun = {
  id: string;
  startedAt: number;
  finishedAt: number | null;
  status: "running" | "completed" | "failed";
  tokens: number | null;
  groupCount: number;
  error: string | null;
  skipReason?: string | null;
};
function groupColumns(q: Q) {
  const { findingGroup } = q.t;
  return {
    id: findingGroup.id,
    workspaceId: findingGroup.workspaceId,
    repository: findingGroup.repository,
    teamId: findingGroup.teamId,
    title: findingGroup.title,
    summary: findingGroup.summary,
    scope: findingGroup.scope,
    suggestedIssue: findingGroup.suggestedIssue,
    members: findingGroup.memberIds,
    createdAt: findingGroup.createdAt,
    runId: findingGroup.runId,
    status: sql<FindingGroup["status"]>`${findingGroup.status}`,
    statusReason: findingGroup.statusReason,
    filedIssue: findingGroup.filedIssue,
    action: sql<FindingGroup["action"]>`${findingGroup.action}`,
  };
}

function memberIds(q: Q, members: unknown): number[] {
  return members as number[];
}

export function* listFindingGroupsSteps(
  q: Q,
  workspaceId: string,
  limit = -1,
): Steps<FindingGroup[]> {
  const { findingGroup, findingGroupRun: run } = q.t;
  const ordered = q.orm
    .select({ ...groupColumns(q), fingerprint: run.fingerprint })
    .from(findingGroup)
    .leftJoin(run, and(eq(run.id, findingGroup.runId), eq(run.workspaceId, workspaceId)))
    .where(eq(findingGroup.workspaceId, workspaceId))
    .orderBy(
      sql`(${findingGroup.status}='open') DESC`,
      desc(findingGroup.createdAt),
      findingGroup.id,
    );
  const rows = yield* q.all(limit < 0 ? ordered : ordered.limit(limit));
  // Security: Older runs could repeat a private Linear title even when all surviving members are visible.
  return rows.map(({ members, fingerprint, ...row }) => ({
    ...row,
    ...(!fingerprint?.startsWith("paws-v2:") && {
      title: "Review findings",
      summary: "See the findings below.",
      scope: "",
      suggestedIssue: null,
    }),
    memberIds: memberIds(q, members),
  }));
}

export async function listFindingGroups(
  store: Db,
  workspaceId: string,
  limit = -1,
): Promise<FindingGroup[]> {
  return store.run((q) => listFindingGroupsSteps(q, workspaceId, limit));
}

export function* getFindingGroupSteps(
  q: Q,
  workspaceId: string,
  id: string,
): Steps<FindingGroup | null> {
  const { findingGroup } = q.t;
  const row = yield* q.one(
    q.orm
      .select(groupColumns(q))
      .from(findingGroup)
      .where(and(eq(findingGroup.workspaceId, workspaceId), eq(findingGroup.id, id))),
  );
  if (!row) return null;
  const { members, ...group } = row;
  return { ...group, memberIds: memberIds(q, members) };
}

export async function getFindingGroup(
  store: Db,
  workspaceId: string,
  id: string,
): Promise<FindingGroup | null> {
  return store.run((q) => getFindingGroupSteps(q, workspaceId, id));
}

// Security: The helper's original description may quote a source the remaining readers cannot see.
const reducedGroup = {
  title: "Review remaining findings",
  summary: "Some findings in this group have already been handled.",
  scope: "",
  teamId: "",
  suggestedIssue: null,
};

export function* removeFindingFromOpenGroupsSteps(
  q: Q,
  workspaceId: string,
  id: number,
): Steps<void> {
  const { findingGroup } = q.t;
  const untouched = and(
    eq(findingGroup.workspaceId, workspaceId),
    eq(findingGroup.status, "open"),
    isNull(findingGroup.action),
  );
  const members = findingGroup.memberIds;
  yield* q.exec(
    q.orm
      .update(findingGroup)
      .set({
        ...reducedGroup,
        memberIds: sql`COALESCE((SELECT jsonb_agg(e.value ORDER BY e.position) FROM jsonb_array_elements(${members}) WITH ORDINALITY AS e(value, position) WHERE e.value<>to_jsonb(${id}::bigint)), '[]'::jsonb)`,
      })
      .where(and(untouched, sql`${members} @> to_jsonb(${id}::bigint)`)),
  );
  yield* q.exec(
    q.orm.delete(findingGroup).where(and(untouched, sql`jsonb_array_length(${members})=0`)),
  );
}

export async function removeFindingFromOpenGroups(
  store: Db,
  workspaceId: string,
  id: number,
): Promise<void> {
  await store.run((q) => removeFindingFromOpenGroupsSteps(q, workspaceId, id));
}

export function* lastFindingGroupRunSteps(
  q: Q,
  workspaceId: string,
): Steps<FindingGroupRun | null> {
  const { findingGroupRun } = q.t;
  return (
    (yield* q.one(
      q.orm
        .select({
          id: findingGroupRun.id,
          startedAt: findingGroupRun.startedAt,
          finishedAt: findingGroupRun.finishedAt,
          status: sql<FindingGroupRun["status"]>`${findingGroupRun.status}`,
          tokens: findingGroupRun.tokens,
          groupCount: findingGroupRun.groupCount,
          error: findingGroupRun.error,
          skipReason: findingGroupRun.skipReason,
        })
        .from(findingGroupRun)
        .where(eq(findingGroupRun.workspaceId, workspaceId))
        .orderBy(desc(findingGroupRun.startedAt), desc(findingGroupRun.day))
        .limit(1),
    )) ?? null
  );
}

export async function lastFindingGroupRun(
  store: Db,
  workspaceId: string,
): Promise<FindingGroupRun | null> {
  return store.run((q) => lastFindingGroupRunSteps(q, workspaceId));
}

type FindingGroupSource = { id: number; teamId: string; sessionId: string };

/* Security: The workspace and team of each finding's reporting sessions. Never infer a team from
 * model text.
 */
export function* findingGroupSourcesSteps(q: Q, workspaceId: string): Steps<FindingGroupSource[]> {
  const { linearSession, reviewFindingItem, workItem, workspace, workStart } = q.t;
  const linear = yield* q.all(
    q.orm
      .selectDistinct({
        id: reviewFindingItem.findingId,
        teamId: sql<string>`${linearSession.teamId}`,
        sessionId: linearSession.sessionId,
      })
      .from(reviewFindingItem)
      .innerJoin(workItem, eq(workItem.id, reviewFindingItem.itemId))
      .innerJoin(linearSession, eq(linearSession.sessionId, workItem.sessionKey))
      .innerJoin(workspace, eq(workspace.linearOrganizationId, linearSession.organizationId))
      .where(and(eq(workspace.id, workspaceId), isNotNull(linearSession.teamId)))
      .orderBy(linearSession.sessionId),
  );
  const local = yield* q.all(
    q.orm
      .selectDistinct({
        id: reviewFindingItem.findingId,
        item: workItem.id,
        provider: workItem.issueProvider,
        teamId: workItem.teamId,
        organizationId: workspace.linearOrganizationId,
      })
      .from(reviewFindingItem)
      .innerJoin(workItem, eq(workItem.id, reviewFindingItem.itemId))
      .innerJoin(workStart, eq(workStart.itemId, workItem.id))
      .innerJoin(workspace, eq(workspace.id, workStart.workspaceId))
      .where(and(isNull(workItem.sessionKey), eq(workStart.workspaceId, workspaceId)))
      .orderBy(workItem.id),
  );
  return [
    ...linear,
    ...local.map(({ id, item, provider, teamId, organizationId }) => ({
      id,
      teamId: provider === LINEAR_PROVIDER && organizationId ? (teamId ?? "") : "",
      sessionId: nativeItemVisibilityKey(item),
    })),
  ];
}

export function* findingGroupingAdminsSteps(
  q: Q,
  workspaceId: string,
): Steps<{ userId: string }[]> {
  const { workspaceMember } = q.t;
  return yield* q.all(
    q.orm
      .select({ userId: workspaceMember.userId })
      .from(workspaceMember)
      .where(
        and(
          eq(workspaceMember.workspaceId, workspaceId),
          workspaceMemberUsableWhere(workspaceMember),
          inArray(workspaceMember.role, ["owner", "admin"]),
        ),
      )
      .orderBy(workspaceMember.userId),
  );
}

export function* recoverFindingGroupRunsSteps(q: Q, now: number): Steps<void> {
  const { findingGroupRun } = q.t;
  yield* q.exec(
    q.orm
      .update(findingGroupRun)
      .set({ status: "failed", finishedAt: now, error: "Grouping interrupted before completion" })
      .where(
        and(
          eq(findingGroupRun.status, "running"),
          lte(findingGroupRun.startedAt, now - 11 * 60_000),
        ),
      ),
  );
}

export async function recoverFindingGroupRuns(store: Db, now: number): Promise<void> {
  await store.run((q) => recoverFindingGroupRunsSteps(q, now));
}

export function* findingGroupingEnabledSteps(q: Q, workspaceId: string): Steps<boolean> {
  if (yield* findingsMovedSteps(q)) return false;
  const { workspace } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ off: workspace.findingGroupingOff })
      .from(workspace)
      .where(eq(workspace.id, workspaceId)),
  );
  return !row?.off;
}

export async function findingGroupingEnabled(store: Db, workspaceId: string): Promise<boolean> {
  return store.run((q) => findingGroupingEnabledSteps(q, workspaceId));
}

export function* setFindingGroupingSteps(q: Q, workspaceId: string, on: boolean): Steps<void> {
  const { workspace } = q.t;
  yield* q.exec(
    q.orm
      .update(workspace)
      .set({ findingGroupingOff: on ? 0 : 1 })
      .where(eq(workspace.id, workspaceId)),
  );
}

export type FindingGroupRunCursor = {
  fingerprint: string;
  findingCursor: number;
  issueCursor: number;
  groupCount: number;
};

export function* lastCompletedFindingGroupRunSteps(
  q: Q,
  workspaceId: string,
): Steps<FindingGroupRunCursor | null> {
  const { findingGroupRun: run } = q.t;
  const row = yield* q.one(
    q.orm
      .select({
        fingerprint: run.fingerprint,
        findingCursor: run.findingCursor,
        issueCursor: run.issueCursor,
        groupCount: run.groupCount,
      })
      .from(run)
      .where(and(eq(run.workspaceId, workspaceId), eq(run.status, "completed")))
      .orderBy(desc(run.startedAt), desc(run.id))
      .limit(1),
  );
  return row ?? null;
}

export function* findingGroupRunExistsForDaySteps(
  q: Q,
  workspaceId: string,
  day: string,
): Steps<boolean> {
  const { findingGroupRun: run } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ id: run.id })
      .from(run)
      .where(and(eq(run.workspaceId, workspaceId), eq(run.day, day))),
  );
  return row !== undefined;
}

export type NewFindingGroupRun = Q["t"]["findingGroupRun"]["$inferInsert"];

export function* insertFindingGroupRunSteps(q: Q, row: NewFindingGroupRun): Steps<void> {
  yield* q.exec(q.orm.insert(q.t.findingGroupRun).values(row));
}

export function* setFindingGroupRunFingerprintSteps(
  q: Q,
  runId: string,
  fingerprint: string,
): Steps<void> {
  const { findingGroupRun: run } = q.t;
  yield* q.exec(q.orm.update(run).set({ fingerprint }).where(eq(run.id, runId)));
}

export function* findingGroupRunIsRunningSteps(q: Q, runId: string): Steps<boolean> {
  const { findingGroupRun: run } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ id: run.id })
      .from(run)
      .where(and(eq(run.id, runId), eq(run.status, "running"))),
  );
  return row !== undefined;
}

function untouchedGroups(q: Q, workspaceId: string) {
  const { findingGroup: group } = q.t;
  return and(eq(group.workspaceId, workspaceId), eq(group.status, "open"), isNull(group.action));
}

export function* dropProcessedFindingGroupMembersSteps(
  q: Q,
  workspaceId: string,
  processed: readonly number[],
  current: readonly number[],
): Steps<void> {
  const { findingGroup: group } = q.t;
  const done = JSON.stringify(processed);
  const open = JSON.stringify(current);
  const members = sql`(SELECT COALESCE(jsonb_agg(member.value ORDER BY member.position), '[]'::jsonb) FROM jsonb_array_elements(${group.memberIds}) WITH ORDINALITY AS member(value, position) WHERE member.value NOT IN (SELECT jsonb_array_elements(${done}::text::jsonb)) AND member.value IN (SELECT jsonb_array_elements(${open}::text::jsonb)))`;
  yield* q.exec(
    q.orm
      .update(group)
      .set({ ...reducedGroup, memberIds: members })
      .where(and(untouchedGroups(q, workspaceId), sql`${group.memberIds} <> ${members}`)),
  );
  const length = sql`jsonb_array_length`;
  yield* q.exec(
    q.orm
      .delete(group)
      .where(and(untouchedGroups(q, workspaceId), sql`${length}(${group.memberIds})=0`)),
  );
}

export function* deleteUntouchedFindingGroupsSteps(q: Q, workspaceId: string): Steps<void> {
  yield* q.exec(q.orm.delete(q.t.findingGroup).where(untouchedGroups(q, workspaceId)));
}

export function* heldFindingGroupMembersSteps(q: Q, workspaceId: string): Steps<number[]> {
  const { findingGroup: group } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ ids: group.memberIds })
      .from(group)
      .where(and(eq(group.workspaceId, workspaceId), eq(group.status, "open"))),
  );
  return rows.flatMap((row) => row.ids as number[]);
}

export type NewFindingGroup = {
  id: string;
  workspaceId: string;
  repository: string;
  teamId: string;
  title: string;
  summary: string;
  scope: string;
  suggestedIssue: string | null;
  memberIds: readonly number[];
  createdAt: number;
  runId: string;
};

export function* insertFindingGroupSteps(q: Q, row: NewFindingGroup): Steps<void> {
  yield* q.exec(q.orm.insert(q.t.findingGroup).values({ ...row, memberIds: row.memberIds }));
}

type FindingGroupRunResult = {
  finishedAt: number;
  tokens: number | null;
  groupCount: number;
  findingCursor: number;
  issueCursor: number;
};

export function* completeFindingGroupRunSteps(
  q: Q,
  runId: string,
  result: FindingGroupRunResult,
): Steps<boolean> {
  const { findingGroupRun: run } = q.t;
  const rows = yield* q.all(
    q.orm
      .update(run)
      .set({ status: "completed", ...result })
      .where(and(eq(run.id, runId), eq(run.status, "running")))
      .returning({ id: run.id }),
  );
  return rows.length === 1;
}

export function* failFindingGroupRunSteps(
  q: Q,
  runId: string,
  finishedAt: number,
  error: string,
): Steps<void> {
  const { findingGroupRun: run } = q.t;
  yield* q.exec(
    q.orm
      .update(run)
      .set({ status: "failed", finishedAt, error })
      .where(and(eq(run.id, runId), eq(run.status, "running"))),
  );
}

type GroupAction = NonNullable<FindingGroup["action"]>;

export function* claimFindingGroupActionSteps(
  q: Q,
  id: string,
  action: GroupAction,
  members: readonly number[],
  expected?: FindingGroup,
) {
  const { findingGroup: g } = q.t;
  const claimed = yield* q.all(
    q.orm
      .update(g)
      .set({ action, memberIds: members })
      .where(
        and(
          eq(g.id, id),
          eq(g.status, "open"),
          or(isNull(g.action), eq(g.action, action)),
          expected && eq(g.memberIds, expected.memberIds),
          expected && sql`${g.suggestedIssue} IS NOT DISTINCT FROM ${expected.suggestedIssue}`,
        ),
      )
      .returning({ id: g.id }),
  );
  return claimed.length;
}

export async function claimFindingGroupAction(
  store: Db,
  id: string,
  action: GroupAction,
  members: readonly number[],
  expected?: FindingGroup,
): Promise<number> {
  return store.run((q) => claimFindingGroupActionSteps(q, id, action, members, expected));
}

export type FindingGroupClose = {
  id: string;
  status: Exclude<FindingGroup["status"], "open">;
  reason: string | null;
  by: string;
  now: number;
  filedIssue: string | null;
};

export function* closeFindingGroupSteps(q: Q, input: FindingGroupClose) {
  const { findingGroup: g } = q.t;
  yield* q.exec(
    q.orm
      .update(g)
      .set({
        status: input.status,
        statusReason: input.reason,
        statusBy: input.by,
        statusAt: input.now,
        filedIssue: input.filedIssue,
      })
      .where(eq(g.id, input.id)),
  );
}

export function* releaseFindingGroupActionSteps(q: Q, id: string, action: GroupAction) {
  const { findingGroup: g } = q.t;
  yield* q.exec(
    q.orm
      .update(g)
      .set({ action: null })
      .where(and(eq(g.id, id), eq(g.status, "open"), eq(g.action, action))),
  );
}

export async function releaseFindingGroupAction(
  store: Db,
  id: string,
  action: GroupAction,
): Promise<void> {
  await store.run((q) => releaseFindingGroupActionSteps(q, id, action));
}

export function* findingHasGroupActionSteps(q: Q, workspaceId: string, findingId: number) {
  const { findingGroup: g } = q.t;
  const member = sql`${g.memberIds} @> jsonb_build_array(CAST(${findingId} AS bigint))`;
  const row = yield* q.one(
    q.orm
      .select({ one: sql`1` })
      .from(g)
      .where(and(eq(g.workspaceId, workspaceId), eq(g.status, "open"), isNotNull(g.action), member))
      .limit(1),
  );
  return row !== undefined;
}

export async function findingHasGroupAction(
  store: Db,
  workspaceId: string,
  findingId: number,
): Promise<boolean> {
  return store.run((q) => findingHasGroupActionSteps(q, workspaceId, findingId));
}
