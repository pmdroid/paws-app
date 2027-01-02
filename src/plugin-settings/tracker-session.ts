import { and, eq, inArray } from "drizzle-orm";
import {
  DEFAULT_TRACKER_SESSION,
  projectTimingSteps,
  PROJECT_TRACKER,
  itemOwnerScopeRowSteps,
  itemWorkspaceIdsSteps,
  SESSION_DONE,
  workspaceMemberUsableWhere,
  type Q,
  type TrackerSession,
} from "../db";
import { settingNames, vmSettingValues, type PluginDefinition } from "../plugins";
import { readPluginSettingsSteps, type PluginValues } from "./rows";
import { readScopedPluginSettingsSteps } from "./scoped";

const UPDATES = ["quiet", "standard", "detailed"] as const;
const SCOPE = "member" as const;
const SHARE_WORDS = "share_workflow_words";

function* usableMemberSteps(q: Q, workspaceId: string, userId: string | null) {
  const { workspaceMember } = q.t;
  if (userId === null) return false;
  const row = yield* q.one(
    q.orm
      .select({ userId: workspaceMember.userId })
      .from(workspaceMember)
      .where(
        and(
          eq(workspaceMember.workspaceId, workspaceId),
          eq(workspaceMember.userId, userId),
          workspaceMemberUsableWhere(workspaceMember),
        ),
      ),
  );
  return row !== undefined;
}

/* Invariant: A value the tracker doesn't declare, or declares differently, counts as the default. */
export function sessionOf(values: PluginValues): TrackerSession {
  const { updates, mirrorQuestions, sessionDone, sessionQuietMinutes: quiet } = values;
  const { sessionQuietMinutes } = DEFAULT_TRACKER_SESSION;
  return {
    updates: UPDATES.find((level) => level === updates) ?? DEFAULT_TRACKER_SESSION.updates,
    mirrorQuestions: mirrorQuestions !== false,
    sessionDone:
      SESSION_DONE.find((choice) => choice === sessionDone) ?? DEFAULT_TRACKER_SESSION.sessionDone,
    sessionQuietMinutes: typeof quiet === "number" && quiet > 0 ? quiet : sessionQuietMinutes,
  };
}

/* Invariant: The level is that of whoever started the item, else of its owner, else the workspace's. A tracker that isn't running has none of these settings, and what was saved for it stays. */
export function trackerSessionReader(
  trackers: readonly PluginDefinition[],
): NonNullable<Q["trackerSession"]> {
  const running = new Map(trackers.map((definition) => [definition.name, definition]));
  return function* (q, itemId) {
    const { workItem } = q.t;
    const item = yield* q.one(
      q.orm
        .select({ tracker: workItem.issueProvider, projectId: workItem.projectId })
        .from(workItem)
        .where(eq(workItem.id, itemId)),
    );
    const definition = item?.tracker ? running.get(item.tracker) : undefined;
    if (!definition) return DEFAULT_TRACKER_SESSION;
    const scope = yield* itemOwnerScopeRowSteps(q, itemId);
    const workspaceId = scope?.workspaceId;
    if (!workspaceId) return DEFAULT_TRACKER_SESSION;
    const saved = yield* readPluginSettingsSteps(q, { definition, workspaceId });
    const { values } = vmSettingValues(definition, saved.values);
    const userId = scope.startedBy ?? scope.ownerUserId;
    const own = (yield* usableMemberSteps(q, workspaceId, userId))
      ? yield* readScopedPluginSettingsSteps(q, { definition, workspaceId, scope: SCOPE }, [
          userId!,
        ])
      : null;
    const timing =
      item?.tracker === PROJECT_TRACKER && item.projectId
        ? yield* projectTimingSteps(q, workspaceId, item.projectId)
        : null;
    return sessionOf({ ...values, ...own?.rows[0]?.effective, ...timing });
  };
}

/* Security: Only what an admin saved for the workspace counts. A tracker that isn't running, or doesn't have the switch, gets none of
 * these words. */
export function trackerWordsReader(
  trackers: readonly PluginDefinition[],
): NonNullable<Q["trackerWords"]> {
  const running = new Map(trackers.map((definition) => [definition.name, definition]));
  return function* (q, itemIds) {
    const { workItem } = q.t;
    const rows = yield* q.all(
      q.orm
        .select({ id: workItem.id, tracker: workItem.issueProvider })
        .from(workItem)
        .where(inArray(workItem.id, [...itemIds])),
    );
    const workspaces = yield* itemWorkspaceIdsSteps(q, itemIds);
    const allowed = new Map<string, boolean>();
    const shared = new Set<string>();
    for (const { id, tracker } of rows) {
      const definition = tracker ? running.get(tracker) : undefined;
      const workspaceId = workspaces.get(id);
      if (!definition || !workspaceId) continue;
      const key = `${definition.name}\0${workspaceId}`;
      if (!allowed.has(key)) {
        const { values } = yield* readPluginSettingsSteps(q, { definition, workspaceId });
        const declared = definition.settings && settingNames(definition.settings);
        allowed.set(key, !!declared?.includes(SHARE_WORDS) && values[SHARE_WORDS] === true);
      }
      if (allowed.get(key)) shared.add(id);
    }
    return shared;
  };
}
