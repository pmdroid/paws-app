import { hostname } from "node:os";
import { and, desc, eq, gt, isNull, max } from "drizzle-orm";
import { type Q, type Steps, type Db } from "./db";
import { migrationTags, PG_MIGRATIONS_FOLDER } from "./migrate";
import { ulid } from "../core";

export const INSTANCE_HEARTBEAT_MS = 10_000;
export const INSTANCE_DEAD_MS = 60_000;

export type InstanceRole = "all" | "web" | "worker";

export type RoleComponents = { web: boolean; worker: boolean };

export function roleComponents(role: InstanceRole): RoleComponents {
  return { web: role !== "worker", worker: role !== "web" };
}

export function roleRunsJobs(role: InstanceRole): boolean {
  return roleComponents(role).worker;
}

export type Instance = {
  id: string;
  role: InstanceRole;
  host: string;
  startedAt: number;
  heartbeatAt: number;
  version: string | null;
  pid: number | null;
  migrationCount: number | null;
};

function columns(q: Q) {
  const { instance } = q.t;
  return {
    id: instance.id,
    role: instance.role,
    host: instance.host,
    startedAt: instance.startedAt,
    heartbeatAt: instance.heartbeatAt,
    version: instance.version,
    pid: instance.pid,
    migrationCount: instance.migrationCount,
  };
}

export function* registerInstanceSteps(
  q: Q,
  input: { role: InstanceRole; host: string; version: string | null; now: number; pid?: number },
): Steps<Instance> {
  const row: Instance = {
    id: ulid(input.now),
    role: input.role,
    host: input.host,
    startedAt: input.now,
    heartbeatAt: input.now,
    version: input.version,
    pid: input.pid ?? null,
    migrationCount: migrationTags(PG_MIGRATIONS_FOLDER).length,
  };
  yield* q.exec(q.orm.insert(q.t.instance).values(row));
  return row;
}

export async function registerInstance(
  store: Db,
  input: { role: InstanceRole; host: string; version: string | null; now: number; pid?: number },
): Promise<Instance> {
  return store.run((q) => registerInstanceSteps(q, input));
}

export function* heartbeatInstanceSteps(q: Q, id: string, now: number) {
  const { instance } = q.t;
  const updated = yield* q.all(
    q.orm
      .update(instance)
      .set({ heartbeatAt: now })
      .where(eq(instance.id, id))
      .returning({ id: instance.id }),
  );
  return updated.length > 0;
}

export async function heartbeatInstance(store: Db, id: string, now: number): Promise<boolean> {
  return store.run((q) => heartbeatInstanceSteps(q, id, now));
}

export function* stopInstanceSteps(q: Q, id: string, now: number) {
  const { instance } = q.t;
  yield* q.exec(
    q.orm.update(instance).set({ heartbeatAt: now, stoppedAt: now }).where(eq(instance.id, id)),
  );
}

/**
 * Record a clean stop at `now`. The row keeps the last heartbeat, so the instance that takes over
 * its runs can credit runner leases for the time no instance was alive.
 */
export async function stopInstance(store: Db, id: string, now: number): Promise<void> {
  await store.run((q) => stopInstanceSteps(q, id, now));
}

export function* lastInstanceHeartbeatSteps(q: Q) {
  const { instance } = q.t;
  const row = yield* q.one(q.orm.select({ at: max(instance.heartbeatAt) }).from(instance));
  return row?.at ?? null;
}

/** The latest heartbeat of any instance, stopped or not, or null when none registered. */
export async function lastInstanceHeartbeat(store: Db): Promise<number | null> {
  return store.run((q) => lastInstanceHeartbeatSteps(q));
}

export function* liveInstancesSteps(q: Q, now: number) {
  const { instance } = q.t;
  const rows = yield* q.all(
    q.orm
      .select(columns(q))
      .from(instance)
      .where(and(gt(instance.heartbeatAt, now - INSTANCE_DEAD_MS), isNull(instance.stoppedAt)))
      .orderBy(desc(instance.heartbeatAt), instance.id),
  );
  return rows as Instance[];
}

export async function liveInstances(store: Db, now: number): Promise<Instance[]> {
  return store.run((q) => liveInstancesSteps(q, now));
}

export function* ownerGoneSteps(q: Q, self: string | undefined, now: number) {
  const instances = q.t.instance;
  const rows = yield* q.all(
    q.orm
      .select({
        id: instances.id,
        host: instances.host,
        heartbeatAt: instances.heartbeatAt,
        pid: instances.pid,
        stoppedAt: instances.stoppedAt,
      })
      .from(instances),
  );
  const host = self === undefined ? hostname() : rows.find((row) => row.id === self)?.host;
  const live = new Set(
    rows
      .filter((row) => row.stoppedAt === null && row.heartbeatAt > now - INSTANCE_DEAD_MS)
      .filter(
        (row) =>
          row.host !== host ||
          row.pid === null ||
          (self === undefined && row.pid === process.pid) ||
          processRuns(row.pid),
      )
      .map((row) => row.id),
  );
  return (owner: string) => owner !== self && !live.has(owner);
}

function processRuns(pid: number): boolean {
  if (pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function* jobInstanceElsewhereSteps(q: Q, selfId: string | undefined, now: number) {
  const live = yield* liveInstancesSteps(q, now);
  return live.some((entry) => entry.id !== selfId && roleRunsJobs(entry.role));
}

export function* newerMigrationsElsewhereSteps(q: Q, selfId: string, now: number) {
  const live = yield* liveInstancesSteps(q, now);
  const own = live.find((entry) => entry.id === selfId)?.migrationCount ?? null;
  if (own === null) return null;
  const counts = live
    .filter((entry) => roleRunsJobs(entry.role))
    .map((entry) => entry.migrationCount ?? own);
  const newer = Math.max(own, ...counts);
  return newer > own ? { own, newer } : null;
}
