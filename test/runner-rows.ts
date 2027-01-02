import { insertQueuedItem } from "../src/db";
import type { Db, pgSchema } from "../src/db";
import { json, seed } from "./pglite-fixtures";
import type { RunnerStatus, RunStatus } from "../src/core";

export function seedRunner(
  db: Db,
  id: string,
  row: {
    status?: RunnerStatus;
    revokedAt?: number;
    lastSeenAt?: number;
    liveReportedAt?: number;
    ownerUserId?: string;
    workspaceId?: string;
    isolation?: "none" | "issue_vm";
  } = {},
) {
  return seed(db, (q) =>
    q.orm.insert(q.t.runner).values({
      id,
      workspaceId: "acme",
      ownerUserId: "owner",
      name: id,
      status: "active",
      createdAt: 0,
      ...row,
    }),
  );
}

export function seedRun(db: Db, id: string, itemId: string, status: RunStatus = "active") {
  return seed(db, (q) =>
    q.orm.insert(q.t.run).values({
      id,
      itemId,
      kind: "implement",
      agent: "codex",
      status,
      createdAt: 0,
      updatedAt: 0,
    }),
  );
}

export function seedWork(
  db: Db,
  runId: string,
  runnerId: string,
  row: {
    workspaceId?: string;
    generation?: number;
    commandId?: string;
    executionId?: string;
    leaseUntil?: number;
    endedAt?: number;
  } = {},
) {
  return seed(db, (q) =>
    q.orm.insert(q.t.runnerWork).values({
      runId,
      runnerId,
      workspaceId: "acme",
      generation: 1,
      runnerFence: 0,
      commandId: `command-${runId}`,
      leaseUntil: Number.MAX_SAFE_INTEGER,
      ...row,
    }),
  );
}

export function seedCommand(
  db: Db,
  id: string,
  row: {
    runnerId: string;
    runId: string;
    kind: pgSchema.RunnerCommandKind;
    generation?: number;
    expiresAt?: number;
    acknowledgedAt?: number;
    envelope?: unknown;
  },
) {
  const { envelope = {}, ...rest } = row;
  return seed(db, (q) =>
    q.orm.insert(q.t.runnerCommand).values({
      id,
      generation: 1,
      expiresAt: Number.MAX_SAFE_INTEGER,
      envelope: json(db, envelope),
      ...rest,
    }),
  );
}

export function seedResult(
  db: Db,
  runId: string,
  commandId: string,
  payload: unknown,
  generation = 1,
) {
  return seed(db, (q) =>
    q.orm
      .insert(q.t.runnerResult)
      .values({ runId, generation, commandId, payload: json(db, payload), receivedAt: 0 }),
  );
}

export async function seedSlotOccupant(db: Db, runnerId: string, workspaceId: string, now: number) {
  const item = await insertQueuedItem(db, { id: "slot-occupant", now });
  await seedRun(db, item.id, item.id);
  await seedWork(db, item.id, runnerId, { workspaceId });
  return item.id;
}
