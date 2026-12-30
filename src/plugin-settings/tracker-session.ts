import { and, eq } from "drizzle-orm";
import {
  DEFAULT_TRACKER_SESSION,
  projectTimingSteps,
  PROJECT_TRACKER,
  itemOwnerScopeRowSteps,
  SESSION_DONE,
  workspaceMemberUsableWhere,
  type Q,
  type TrackerSession,
} from "../db";
import { vmSettingValues, type PluginDefinition } from "../plugins";
import { readPluginSettingsSteps, type PluginValues } from "./rows";
import { readScopedPluginSettingsSteps } from "./scoped";

const UPDATES = ["quiet", "standard", "detailed"] as const;
const SCOPE = "member" as const;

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
