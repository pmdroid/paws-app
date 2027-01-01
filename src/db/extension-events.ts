import { and, desc, eq, getTableColumns, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { Q, Steps } from "./db";
import { itemWorkspaceIdsSteps } from "./item-phase-sources";
import { itemKeyOf } from "./items";
import { jsonField } from "./json-text";
import { enqueueOutboxOnceSteps } from "./outbox";
import { listWorkItemRepositoriesSteps } from "./repositories";
import { repositoryIdOf } from "../core";
import {
  deleteSettingSteps,
  readSettingsByPrefixSteps,
  readSettingSteps,
  updateSettingSteps,
} from "./settings";

const failure = z.object({
  event: z.string(),
  at: z.number(),
  attempt: z.number(),
  reason: z.string(),
  /* Invariant: False once Paws gave up on the event. */
  again: z.boolean(),
});
export type ExtensionFailure = z.infer<typeof failure>;

const PREFIX = "extension-failure.v1:";
type Owner = { workspaceId: string; package: string };
const key = (owner: Owner) => `${PREFIX}${owner.package}:${owner.workspaceId}`;

export function* extensionFailureSteps(q: Q, owner: Owner) {
  const value = yield* readSettingSteps(q, key(owner));
  return value === null ? null : failure.parse(JSON.parse(value));
}

/* Security: The outbox and the log only say that the plugin failed. Its own words can quote a finding, so they stand here alone. */
export function* saveExtensionFailureSteps(q: Q, owner: Owner, failed: ExtensionFailure) {
  yield* updateSettingSteps(q, key(owner), () => JSON.stringify(failed), failed.at);
}

export function* forgetExtensionFailuresSteps(q: Q, name: string) {
  for (const saved of (yield* readSettingsByPrefixSteps(q, `${PREFIX}${name}:`)).keys())
    yield* deleteSettingSteps(q, saved);
}

/* Invariant: Without a workspace it ends the plugin's events in all of them. */
export function* endExtensionEventsSteps(
  q: Q,
  { plugin, workspaceId }: { plugin: string; workspaceId?: string },
  reason: string,
) {
  const { outbox } = q.t;
  yield* q.exec(
    q.orm
      .update(outbox)
      .set({ status: "dropped", error: reason })
      .where(
        and(
          eq(outbox.target, "extension"),
          eq(outbox.status, "pending"),
          eq(jsonField(outbox.payload, "plugin"), plugin),
          workspaceId === undefined
            ? undefined
            : eq(jsonField(outbox.payload, "workspaceId"), workspaceId),
        ),
      ),
  );
}

export type StatusWork = Readonly<{
  itemId: string;
  workspaceId: string;
  repository: string;
  key: string;
  title: string;
}>;

/* Invariant: Only work that belongs to a repository, because the repository chooses its plugins. Work that waits for its start has
 * the one it was handed over with. */
export function* statusWorkSteps(q: Q, itemIds: readonly string[]): Steps<StatusWork[]> {
  if (itemIds.length === 0) return [];
  const { workItem: i, workStart: s } = q.t;
  const { brief: _, ...columns } = getTableColumns(i);
  const workspaces = yield* itemWorkspaceIdsSteps(q, itemIds);
  const bindings = yield* listWorkItemRepositoriesSteps(q, itemIds);
  const rows = yield* q.all(
    q.orm
      .select({ ...columns, asked: s.repository })
      .from(i)
      .leftJoin(s, eq(s.itemId, i.id))
      .where(inArray(i.id, [...itemIds])),
  );
  return rows.flatMap((row) => {
    const binding = bindings.get(row.id);
    const workspaceId = workspaces.get(row.id);
    const repository = binding ? repositoryIdOf(binding) : row.asked;
    return repository && workspaceId
      ? [
          {
            ...{ itemId: row.id, workspaceId, title: row.title },
            ...{ repository, key: itemKeyOf(row) },
          },
        ]
      : [];
  });
}

export type WaitingStatus = Readonly<{
  workspaceId: string;
  package: string;
  plugin: string;
  itemId: string;
}>;

/* Invariant: At most one status of this work waits for the plugin, without words, and it goes out after the one that is on its way.
 * A row that was tried keeps its time. */
export function* waitForStatusEventSteps(
  q: Q,
  payload: WaitingStatus,
  at: number,
  now: number,
): Steps<void> {
  const { outbox: o } = q.t;
  const orderingKey = `status:${payload.package}:${payload.itemId}`;
  const last = yield* q.one(
    q.orm
      .select({ id: o.id, status: o.status, attempts: o.attempts, lockedUntil: o.lockedUntil })
      .from(o)
      .where(and(eq(o.target, "extension"), eq(o.orderingKey, orderingKey)))
      .orderBy(desc(o.id))
      .limit(1),
  );
  if (last?.status === "pending" && (last.lockedUntil ?? 0) <= now) {
    yield* q.exec(
      q.orm
        .update(o)
        .set({ notBefore: sql`least(${o.notBefore}, ${at})` })
        .where(and(eq(o.id, last.id), eq(o.attempts, 0))),
    );
    return;
  }
  yield* enqueueOutboxOnceSteps(q, {
    ...{ target: "extension", op: "status.changed", payload, orderingKey, notBefore: at, now },
    idempotencyKey: `extension:${orderingKey}:${last?.id ?? 0}`,
    // Why: What people wait for goes first.
    priority: 9,
  });
}
