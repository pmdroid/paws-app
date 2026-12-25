import { and, eq, isNotNull, isNull, notInArray } from "drizzle-orm";
import { getWorkspaceSteps } from "./workspace";
import { workspaceIssueHasOpenItemSteps } from "./parent-delegations";
import { LINEAR_PROVIDER, TERMINAL_WORK_ITEM_STATES } from "../core";
import type { Q, Steps } from "./db";
import { readSettingSteps, updateSettingSteps } from "./settings";

export const LINEAR_PLUGIN_PATH_MODES = ["builtin", "watch", "plugin"] as const;
export type LinearPluginPathMode = (typeof LINEAR_PLUGIN_PATH_MODES)[number];

export type LinearDeliveryPath = "builtin" | "plugin";

export type LinearPluginPathSetting = {
  mode: LinearPluginPathMode;
  changedBy: string | null;
  changedAt: number | null;
};

function isLinearPluginPathMode(value: unknown): value is LinearPluginPathMode {
  return (LINEAR_PLUGIN_PATH_MODES as readonly unknown[]).includes(value);
}

/* Invariant: The setting that holds the path every workspace without its own choice uses. */
export const LINEAR_PATH_DEFAULT_SETTING = "linear.path.default";

/* Invariant: Every workspace's path unless it chose its own. With no setting, the Linear plugin. */
export function* linearPathDefaultSteps(q: Q): Steps<LinearPluginPathSetting> {
  const stored = yield* readSettingSteps(q, LINEAR_PATH_DEFAULT_SETTING);
  return parseDefault(stored);
}

export function* setLinearPathDefaultSteps(
  q: Q,
  input: { mode: LinearPluginPathMode; changedBy: string | null; now: number },
): Steps<void> {
  yield* updateSettingSteps(
    q,
    LINEAR_PATH_DEFAULT_SETTING,
    () => JSON.stringify({ mode: input.mode, changedBy: input.changedBy, changedAt: input.now }),
    input.now,
  );
}

function parseDefault(stored: string | null): LinearPluginPathSetting {
  const none = { mode: "plugin", changedBy: null, changedAt: null } as const;
  if (stored === null) return none;
  try {
    const value: unknown = JSON.parse(stored);
    if (typeof value !== "object" || value === null) return none;
    const record = value as Record<string, unknown>;
    if (!isLinearPluginPathMode(record["mode"])) return none;
    return {
      mode: record["mode"],
      changedBy: typeof record["changedBy"] === "string" ? record["changedBy"] : null,
      changedAt: typeof record["changedAt"] === "number" ? record["changedAt"] : null,
    };
  } catch {
    return none;
  }
}

export function* linearWorkspaceIdsSteps(q: Q): Steps<string[]> {
  const { workspace } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ id: workspace.id })
      .from(workspace)
      .where(isNotNull(workspace.linearOrganizationId))
      .orderBy(workspace.id),
  );
  return rows.map((row) => row.id);
}

export function* linearWorkspaceForOrganizationSteps(
  q: Q,
  organizationId: string,
): Steps<string | null> {
  const { workspace } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ id: workspace.id })
      .from(workspace)
      .where(eq(workspace.linearOrganizationId, organizationId))
      .orderBy(workspace.id),
  );
  return rows.length === 1 ? rows[0]!.id : null;
}

export function* clearLinearPluginPathSteps(q: Q, workspaceId: string): Steps<void> {
  const { linearPluginPath } = q.t;
  yield* q.exec(
    q.orm.delete(linearPluginPath).where(eq(linearPluginPath.workspaceId, workspaceId)),
  );
}

export type EffectiveLinearPluginPath = {
  mode: LinearPluginPathMode;
  override: LinearPluginPathSetting | null;
  default: LinearPluginPathSetting;
};

/* Why: The workspace's path: its own choice when it made one, otherwise the default. */
export function* effectiveLinearPluginPathSteps(
  q: Q,
  workspaceId: string,
): Steps<EffectiveLinearPluginPath> {
  const own = yield* linearPluginPathSteps(q, workspaceId);
  const fallback = yield* linearPathDefaultSteps(q);
  if ((yield* getWorkspaceSteps(q, workspaceId))?.organizationId === null)
    return { mode: "plugin", override: null, default: fallback };
  const override = own.changedAt === null ? null : own;
  return { mode: override?.mode ?? fallback.mode, override, default: fallback };
}

function* linearPluginPathSteps(q: Q, workspaceId: string): Steps<LinearPluginPathSetting> {
  const { linearPluginPath } = q.t;
  const row = yield* q.one(
    q.orm.select().from(linearPluginPath).where(eq(linearPluginPath.workspaceId, workspaceId)),
  );
  if (!row || !isLinearPluginPathMode(row.mode))
    return { mode: "builtin", changedBy: null, changedAt: null };
  return { mode: row.mode, changedBy: row.changedBy, changedAt: row.changedAt };
}

export function* setLinearPluginPathSteps(
  q: Q,
  input: { workspaceId: string; mode: LinearPluginPathMode; changedBy: string | null; now: number },
): Steps<void> {
  const { linearPluginPath } = q.t;
  const values = { mode: input.mode, changedBy: input.changedBy, changedAt: input.now };
  yield* q.exec(
    q.orm
      .insert(linearPluginPath)
      .values({ workspaceId: input.workspaceId, ...values })
      .onConflictDoUpdate({ target: linearPluginPath.workspaceId, set: values }),
  );
}

/* Why: Claims the delivery's repeat key for a path, and returns the path that has it. A key that is already claimed keeps its path. So does a delivery for a session whose start one path took, so the switch moves only sessions that start after it flips. */
export function* claimLinearDeliverySteps(
  q: Q,
  input: {
    dedupeKey: string;
    sessionId: string | null;
    sessionStartKey: string | null;
    issueUpdateId?: string | null;
    workspaceId: string | null;
    path: LinearDeliveryPath;
    now: number;
  },
): Steps<LinearDeliveryPath> {
  const { linearDeliveryRoute } = q.t;
  const existing = yield* q.one(
    q.orm
      .select({ path: linearDeliveryRoute.path })
      .from(linearDeliveryRoute)
      .where(eq(linearDeliveryRoute.dedupeKey, input.dedupeKey)),
  );
  if (existing) return asPath(existing.path);
  let path = input.path;
  if (input.sessionStartKey !== null && input.sessionStartKey !== input.dedupeKey) {
    const start = yield* q.one(
      q.orm
        .select({ path: linearDeliveryRoute.path })
        .from(linearDeliveryRoute)
        .where(eq(linearDeliveryRoute.dedupeKey, input.sessionStartKey)),
    );
    if (start) path = asPath(start.path);
  }
  // Why: Comments and issue changes carry no session ID. Follow the open work through a switch.
  if (input.workspaceId && input.issueUpdateId && input.sessionId === null) {
    const { workItem, workStart } = q.t;
    const pluginWork = yield* q.one(
      q.orm
        .select({ id: workItem.id })
        .from(workItem)
        .innerJoin(workStart, eq(workStart.itemId, workItem.id))
        .where(
          and(
            eq(workStart.workspaceId, input.workspaceId),
            eq(workItem.issueProvider, LINEAR_PROVIDER),
            isNotNull(workItem.issueInstance),
            eq(workItem.issueExternalId, input.issueUpdateId),
            notInArray(workItem.state, [...TERMINAL_WORK_ITEM_STATES]),
          ),
        )
        .limit(1),
    );
    if (pluginWork) path = "plugin";
    else if (
      path === "plugin" &&
      (yield* workspaceIssueHasOpenItemSteps(q, input.workspaceId, input.issueUpdateId))
    )
      path = "builtin";
  }
  const inserted = yield* q.one(
    q.orm
      .insert(linearDeliveryRoute)
      .values({
        dedupeKey: input.dedupeKey,
        path,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        claimedAt: input.now,
      })
      .onConflictDoNothing({ target: linearDeliveryRoute.dedupeKey })
      .returning({ path: linearDeliveryRoute.path }),
  );
  if (inserted) return asPath(inserted.path);
  const raced = yield* q.one(
    q.orm
      .select({ path: linearDeliveryRoute.path })
      .from(linearDeliveryRoute)
      .where(eq(linearDeliveryRoute.dedupeKey, input.dedupeKey)),
  );
  return raced ? asPath(raced.path) : path;
}

function asPath(value: string): LinearDeliveryPath {
  return value === "plugin" ? "plugin" : "builtin";
}

/* Invariant: Open work that the old Linear path started. The Linear plugin finds work by its install, and these items have none, so nothing would reach them after the old path is gone. */
export function* openOldPathLinearItemsSteps(q: Q, limit: number): Steps<string[]> {
  const { workItem } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ key: workItem.linearIdentifier, title: workItem.title })
      .from(workItem)
      .where(
        and(
          isNotNull(workItem.linearIssueId),
          isNull(workItem.issueInstance),
          isNull(workItem.archivedAt),
          notInArray(workItem.state, [...TERMINAL_WORK_ITEM_STATES]),
        ),
      )
      .orderBy(workItem.createdAt)
      .limit(limit),
  );
  return rows.map((row) => row.key ?? row.title);
}
