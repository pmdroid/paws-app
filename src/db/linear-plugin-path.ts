import { and, desc, eq, gte, isNotNull, isNull } from "drizzle-orm";
import { getWorkspaceSteps } from "./workspace";
import { ulid } from "../core";
import type { Q, Steps } from "./db";
import { readSettingSteps, updateSettingSteps } from "./settings";

/** Which path takes a workspace's Linear deliveries. */
export const LINEAR_PLUGIN_PATH_MODES = ["builtin", "watch", "plugin"] as const;
export type LinearPluginPathMode = (typeof LINEAR_PLUGIN_PATH_MODES)[number];

/** The path that acted on one delivery. Watch mode acts on the old path. */
export type LinearDeliveryPath = "builtin" | "plugin";

export type LinearPluginPathSetting = {
  mode: LinearPluginPathMode;
  changedBy: string | null;
  changedAt: number | null;
};

export function isLinearPluginPathMode(value: unknown): value is LinearPluginPathMode {
  return (LINEAR_PLUGIN_PATH_MODES as readonly unknown[]).includes(value);
}

/** The setting that holds the path every workspace without its own choice uses. */
export const LINEAR_PATH_DEFAULT_SETTING = "linear.path.default";

/** How long the old path stays a way back after the default moves to the plugin: decision 10. */
export const LINEAR_PATH_ROLLBACK_MS = 14 * 24 * 60 * 60_000;

/** Every workspace's path unless it chose its own. With no setting, the old path. */
export function* linearPathDefaultSteps(q: Q): Steps<LinearPluginPathSetting> {
  const stored = yield* readSettingSteps(q, LINEAR_PATH_DEFAULT_SETTING);
  return parseDefault(stored);
}

/** Set every workspace's default path. A workspace with its own choice keeps it. */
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
  const none = { mode: "builtin", changedBy: null, changedAt: null } as const;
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
    // A setting this code can't read keeps the old path.
    return none;
  }
}

/** The workspaces that have a Linear organization, so their Linear state can be copied. */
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

/** Drop a workspace's own choice, so it follows the default again. */
export function* clearLinearPluginPathSteps(q: Q, workspaceId: string): Steps<void> {
  const { linearPluginPath } = q.t;
  yield* q.exec(
    q.orm.delete(linearPluginPath).where(eq(linearPluginPath.workspaceId, workspaceId)),
  );
}

export type EffectiveLinearPluginPath = {
  /** The path the workspace's deliveries take. */
  mode: LinearPluginPathMode;
  /** The workspace's own choice, or null when it follows the default. */
  override: LinearPluginPathSetting | null;
  default: LinearPluginPathSetting;
};

/** The workspace's path: its own choice when it made one, otherwise the default. */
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

/** The workspace's own switch. With no row, the workspace follows the default. */
export function* linearPluginPathSteps(q: Q, workspaceId: string): Steps<LinearPluginPathSetting> {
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

/**
 * Claims the delivery's repeat key for a path, and returns the path that has it. A key that is
 * already claimed keeps its path. So does a delivery for a session whose start one path took, so
 * the switch moves only sessions that start after it flips.
 */
export function* claimLinearDeliverySteps(
  q: Q,
  input: {
    dedupeKey: string;
    sessionId: string | null;
    sessionStartKey: string | null;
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
  // Another process claimed it between the read and the insert.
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

export type LinearWatchRecordInput = {
  workspaceId: string | null;
  dedupeKey: string;
  deliveryId: string | null;
  receivedAt: number;
  builtin: unknown;
  plugin: unknown;
  matches: boolean;
  differences: readonly string[];
};

/** Keeps the first comparison for a delivery; a redelivery adds nothing. */
export function* recordLinearWatchSteps(q: Q, input: LinearWatchRecordInput): Steps<void> {
  const { linearWatchRecord } = q.t;
  yield* q.exec(
    q.orm
      .insert(linearWatchRecord)
      .values({
        id: ulid(),
        workspaceId: input.workspaceId,
        dedupeKey: input.dedupeKey,
        deliveryId: input.deliveryId,
        receivedAt: input.receivedAt,
        builtin: JSON.stringify(input.builtin),
        plugin: JSON.stringify(input.plugin),
        matches: input.matches,
        differences: JSON.stringify(input.differences),
      })
      .onConflictDoNothing({ target: linearWatchRecord.dedupeKey }),
  );
}

export type LinearWatchDifference = {
  dedupeKey: string;
  deliveryId: string | null;
  receivedAt: number;
  differences: string[];
};

export type LinearWatchSummary = {
  compared: number;
  matched: number;
  /** How many records name each kind of difference. Text differences alone still match. */
  kinds: Record<string, number>;
  /** The newest differences first, at most `limit`. */
  differences: LinearWatchDifference[];
  firstAt: number | null;
};

/** What watch mode recorded for the workspace since `sinceMs`. */
export function* linearWatchSummarySteps(
  q: Q,
  input: { workspaceId: string | null; sinceMs: number; limit?: number },
): Steps<LinearWatchSummary> {
  const { linearWatchRecord: record } = q.t;
  const scope =
    input.workspaceId === null
      ? isNull(record.workspaceId)
      : eq(record.workspaceId, input.workspaceId);
  const rows = yield* q.all(
    q.orm
      .select({
        dedupeKey: record.dedupeKey,
        deliveryId: record.deliveryId,
        receivedAt: record.receivedAt,
        matches: record.matches,
        differences: record.differences,
      })
      .from(record)
      .where(and(scope, gte(record.receivedAt, input.sinceMs)))
      .orderBy(desc(record.receivedAt)),
  );
  const limit = input.limit ?? 20;
  const differences: LinearWatchDifference[] = [];
  const kinds: Record<string, number> = {};
  for (const row of rows) {
    for (const kind of new Set(parseList(row.differences).map(differenceKind)))
      kinds[kind] = (kinds[kind] ?? 0) + 1;
    if (row.matches || differences.length >= limit) continue;
    differences.push({
      dedupeKey: row.dedupeKey,
      deliveryId: row.deliveryId,
      receivedAt: row.receivedAt,
      differences: parseList(row.differences),
    });
  }
  return {
    compared: rows.length,
    matched: rows.filter((row) => row.matches).length,
    kinds,
    differences,
    firstAt: rows.length ? rows[rows.length - 1]!.receivedAt : null,
  };
}

/** A difference between sends starts with its kind; the others are about reading a delivery. */
function differenceKind(difference: string): string {
  return /^([a-z ]+): /.exec(difference)?.[1] ?? "delivery";
}

function parseList(text: string): string[] {
  try {
    const value: unknown = JSON.parse(text);
    return Array.isArray(value) ? value.filter((entry) => typeof entry === "string") : [];
  } catch {
    return [];
  }
}
