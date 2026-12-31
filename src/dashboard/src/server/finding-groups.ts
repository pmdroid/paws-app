import { ContractResponseError, ContractBodyError, readBody, send } from "../../../http-contract";
import { dashboardContracts as routes } from "../../http-contracts";
import {
  workspaceMemberUsable,
  auditWorkspaceAccessSteps,
  alreadyFiledFindingSteps,
  claimFindingGroupAction,
  claimFindingGroupActionSteps,
  type SaveFindingGroup,
  memberRepositoriesSteps,
  closeFindingGroupSteps,
  enqueueJobOnce,
  findingGroupingEnabled,
  findingWorkSteps,
  nativeItemIds,
  nativeItemVisibilityKey,
  firstWorkspaceId,
  reviewFindingsByIdsSteps,
  getFindingGroup,
  hiddenFindingLinksSteps,
  lastFindingGroupRun,
  listFindingGroups,
  markReviewFindingFiledSteps,
  oldFindingsClosedSteps,
  releaseFindingGroupAction,
  releaseFindingGroupActionSteps,
  reviewFindingItemsSteps,
  setReviewFindingStatusSteps,
  workspaceMemberSteps,
  workspaceSessionIdsSteps,
  type FindingGroup,
  type Q,
  type ReviewFindingItem,
  type ReviewFindingRecord,
  type Steps,
  itemVisibleWith,
} from "../../../db";
import { journalCaught } from "../journal";
import { findingView, type FindingsOptions } from "./findings";
import { FINDING_GROUPS_API_PATH, type FindingGroupsResponse } from "../finding-groups";

const activeActions = new Set<string>();
type Snapshot = {
  rows: Map<number, ReviewFindingRecord>;
  items: Map<number, ReviewFindingItem[]>;
};
function* snapshotSteps(q: Q, ids: readonly number[]): Steps<Snapshot> {
  const rows = yield* reviewFindingsByIdsSteps(q, ids);
  return {
    rows: new Map(rows.map((f) => [f.id, f])),
    items: yield* reviewFindingItemsSteps(q, ids),
  };
}
function members(
  group: FindingGroup,
  snapshot: Snapshot,
  sessions?: readonly string[],
): { rows: ReviewFindingRecord[]; items: Map<number, ReviewFindingItem[]> } | null {
  const rows = group.memberIds.map((id) => snapshot.rows.get(id));
  if (rows.some((r) => r === undefined)) return null;
  const { items } = snapshot;
  if (
    sessions !== undefined &&
    group.memberIds.some(
      (id) =>
        !items
          .get(id)
          ?.every((i) => itemVisibleWith({ id: i.itemId, sessionKey: i.sessionKey }, sessions)),
    )
  )
    return null;
  return { rows: rows as ReviewFindingRecord[], items };
}
export async function handleFindingGroupsRequest(
  request: Request,
  options: FindingsOptions & {
    saveGroup?: SaveFindingGroup;
    clientId?: string;
  },
): Promise<Response | null> {
  if (new URL(request.url).pathname !== FINDING_GROUPS_API_PATH) return null;
  const { principal } = options;
  const { store } = options;
  const workspaceId = principal?.workspaceId ?? (await firstWorkspaceId(store)) ?? undefined;
  const member = principal
    ? await store.run((q) => workspaceMemberSteps(q, principal.workspaceId, principal.userId))
    : null;
  const isAdmin = workspaceMemberUsable(member) && member.role === "admin";
  if (request.method === "GET") {
    const enabled = !workspaceId || (await findingGroupingEnabled(store, workspaceId));
    const data: FindingGroupsResponse = {
      groups: [],
      lastRun: null,
      canRun: enabled && isAdmin,
      canChange: !principal || isAdmin,
      enabled,
    };
    if (workspaceId && (!principal || workspaceMemberUsable(member))) {
      const groups = await listFindingGroups(store, workspaceId, 200);
      const snapshot = await store.run((q) =>
        snapshotSteps(
          q,
          groups.flatMap((g) => g.memberIds),
        ),
      );
      const hidden = await store.run((q) =>
        hiddenFindingLinksSteps(
          q,
          [...groups, ...snapshot.rows.values()].map((entry) => entry.filedIssue),
          options.sessionIds,
        ),
      );
      for (const row of snapshot.rows.values())
        if (row.filedIssue && hidden.has(row.filedIssue)) row.filedIssue = null;
      const targets = await store.run((q) => suggestedSteps(q, groups, options.sessionIds));
      const repositories =
        principal && !isAdmin
          ? await store.run((q) => memberRepositoriesSteps(q, workspaceId, principal.userId))
          : null;
      data.groups = groups.flatMap((group) => {
        if (group.filedIssue && hidden.has(group.filedIssue)) return [];
        if (repositories && !repositories.includes(group.repository)) return [];
        const accessible = members(group, snapshot, options.sessionIds);
        if (!accessible) return [];
        const { items } = accessible;
        const rows =
          group.status === "open" && !group.action
            ? accessible.rows.filter((f) => f.status === "open")
            : accessible.rows;
        if (!rows.length) return [];
        return [
          {
            ...group,
            suggestedIssue: targets.get(group.id) ?? null,
            action: group.status === "open" && group.action === "add" ? "file" : group.action,
            memberIds: rows.map((f) => f.id),
            findings: rows.map((f) =>
              findingView(
                f,
                (items.get(f.id) ?? []).filter(
                  (i) =>
                    options.sessionIds === undefined ||
                    itemVisibleWith({ id: i.itemId, sessionKey: i.sessionKey }, options.sessionIds),
                ),
              ),
            ),
          },
        ];
      });
      data.lastRun = await lastFindingGroupRun(store, workspaceId);
    }
    return send(routes.groups, 200, data);
  }
  if (request.method !== "POST")
    return new Response(null, { status: 405, headers: { allow: "GET, POST" } });
  if (!principal) return send(routes.changeGroup, 401, { error: "Sign in to Paws." });
  if (!workspaceMemberUsable(member) || !isAdmin)
    return send(routes.changeGroup, 403, { error: "You cannot change finding groups." });
  let action;
  try {
    const headers = new Headers(request.headers);
    headers.set("content-type", "application/json");
    action = await readBody(routes.changeGroup, new Request(request, { headers }), 16 * 1024);
  } catch (error) {
    if (error instanceof ContractBodyError && error.issues.length)
      return send(routes.changeGroup, 400, {
        error: "Choose a group action and include a reason when dismissing.",
      });
    journalCaught(error, "finding-groups.json", null);
    return send(routes.changeGroup, 400, { error: "Send JSON." });
  }
  const now = (options.now ?? Date.now)();
  if (action.action === "run") {
    if (!options.saveGroup)
      return send(routes.changeGroup, 503, { error: "Finding grouping is unavailable." });
    if (!(await findingGroupingEnabled(store, principal.workspaceId)))
      return send(routes.changeGroup, 409, {
        error: "Daily grouping is off. Turn it on at the top of the Findings page.",
      });
    const day = new Date(now).toISOString().slice(0, 10);
    const last = await lastFindingGroupRun(store, principal.workspaceId);
    if (last && new Date(last.startedAt).toISOString().slice(0, 10) === day)
      return send(routes.changeGroup, 409, {
        error: "Grouping already ran today. The next helper turn is available tomorrow UTC.",
      });
    await enqueueJobOnce(store, {
      queue: "findings.group",
      jobKey: `findings.group.manual:${principal.workspaceId}:${day}`,
      payload: { workspaceId: principal.workspaceId },
      now,
    });
    return send(routes.changeGroup, 202, { queued: true });
  }
  const group = await getFindingGroup(store, principal.workspaceId, action.id);
  if (!group) return send(routes.changeGroup, 404, { error: "Group not found." });
  const accessible = members(
    group,
    await store.run((q) => snapshotSteps(q, group.memberIds)),
    options.sessionIds,
  );
  if (!accessible)
    return send(routes.changeGroup, 403, {
      error: "You cannot access every finding in this group.",
    });
  const rows = group.action ? accessible.rows : accessible.rows.filter((f) => f.status === "open");
  const resume = group.action === "add" && action.action === "file";
  if (group.status !== "open" || (group.action && group.action !== action.action && !resume))
    return send(routes.changeGroup, 409, {
      error: "This group has already been acted on. Refresh the page.",
    });
  if (!rows.length)
    return send(routes.changeGroup, 409, {
      error: "No open findings remain in this group. Refresh the page.",
    });
  const save = options.saveGroup;
  if (action.action === "file" && !save)
    return send(routes.changeGroup, 503, { error: "Follow-ups are unavailable." });
  if (activeActions.has(group.id))
    return send(routes.changeGroup, 409, { error: "This group action is still running." });
  // Security: Preserve every source grant even when only the open members change status.
  const ids = group.memberIds;
  if (
    action.action === "dismiss" &&
    !(await claimFindingGroupAction(store, group.id, action.action, ids, group))
  )
    return send(routes.changeGroup, 409, { error: "The group changed. Refresh the page." });
  activeActions.add(group.id);
  const by = member.name || member.email || principal.userId;
  let identifier: string | null = null;
  try {
    await store.transaction(function* (q) {
      if (yield* oldFindingsClosedSteps(q)) throw conflict();
      const live = yield* workspaceMemberSteps(q, principal.workspaceId, principal.userId);
      if (!workspaceMemberUsable(live) || live.role !== "admin") throw conflict();
      let sessions = options.sessionIds;
      if (options.clientId !== undefined) {
        const { workspaceId: scope, userId } = principal;
        const visible = yield* workspaceSessionIdsSteps(q, scope, userId, options.clientId);
        sessions = sessions?.filter((id) => visible.includes(id)) ?? visible;
      }
      const sources = members(group, yield* snapshotSteps(q, ids), sessions);
      if (!sources) throw conflict();
      if (resume) yield* releaseFindingGroupActionSteps(q, group.id, "add");
      if (action.action !== "dismiss") {
        if (!(yield* claimFindingGroupActionSteps(q, group.id, action.action, ids, group)))
          throw conflict();
        const findings = rows.map((row) => ({
          repository: row.repository,
          location: row.lines ? row.path + ":" + row.lines : row.path,
          text: row.text,
        }));
        if (yield* alreadyFiledFindingSteps(q, findings)) throw conflict();
        if (action.action === "add") {
          const targets = yield* suggestedSteps(q, [group], sessions);
          identifier = targets.get(group.id) ?? null;
          if (!identifier) throw conflict();
        } else if (save)
          identifier = yield* save(q, { group, actor: principal, ...sources, sessions, now });
      }
      for (const finding of rows) {
        if (action.action === "dismiss") {
          const changed = yield* setReviewFindingStatusSteps(q, {
            id: finding.id,
            status: "dismissed",
            reason: action.reason,
            by,
            now,
          });
          if (!changed) throw conflict();
        } else if (
          (finding.status !== "open" && finding.status !== "gone") ||
          !(yield* markReviewFindingFiledSteps(
            q,
            {
              key: finding.key,
              issue: identifier!,
              by,
              now,
            },
            finding.status,
          ))
        )
          throw conflict();
      }
      yield* closeFindingGroupSteps(q, {
        id: group.id,
        status:
          action.action === "file" ? "filed" : action.action === "add" ? "added" : "dismissed",
        reason: action.action === "dismiss" ? action.reason : null,
        by,
        now,
        filedIssue: identifier,
      });
      yield* auditWorkspaceAccessSteps(q, {
        workspaceId: principal.workspaceId,
        userId: principal.userId,
        action: `finding-group.${action.action}`,
        subject: group.id,
        now,
      });
    });
    return send(routes.changeGroup, 200, { ok: true, identifier });
  } catch (error) {
    if (error instanceof ContractResponseError) throw error;
    journalCaught(error, "finding-groups.action", null);
    if (error instanceof Error && "findingConflict" in error) {
      if (action.action === "dismiss")
        await releaseFindingGroupAction(store, group.id, action.action);
      return send(routes.changeGroup, 409, { error: error.message });
    }
    return send(routes.changeGroup, 500, { error: "Could not update this group in Paws." });
  } finally {
    activeActions.delete(group.id);
  }
}

function conflict() {
  return Object.assign(new Error("The group or its work changed. Refresh the page."), {
    findingConflict: true,
  });
}

function* suggestedSteps(q: Q, groups: FindingGroup[], sessions?: readonly string[]) {
  // Security: An old Linear identifier could equal a newly allocated Paws key. Only accept a native reference.
  const keys = groups.flatMap((g) => (g.suggestedIssue ? [g.suggestedIssue] : []));
  const targets = new Map<string, string>();
  if (groups.length) {
    const work = yield* findingWorkSteps(q, groups[0]!.workspaceId, nativeItemIds(keys));
    for (const group of groups)
      for (const target of work)
        if (
          nativeItemVisibilityKey(target.item) === group.suggestedIssue &&
          target.repository === group.repository &&
          (!sessions || itemVisibleWith({ id: target.item, sessionKey: null }, sessions))
        )
          targets.set(group.id, target.identifier);
  }
  return targets;
}
