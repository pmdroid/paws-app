import { and, eq, inArray } from "drizzle-orm";
import { MERGE_WAITS, type MergeReason } from "../core";
import type { Q } from "./db";
import { mergeExecutionSteps } from "./delivery-executions";
import { isOpenExecution } from "./executions";
import { clearWaitSteps, recordWaitSteps, updateWaitSteps } from "./wait-record";

export function* mergeWaitsSteps(q: Q, ids: readonly string[]) {
  const w = q.t.waitRecord;
  const rows = yield* q.all(
    q.orm
      .select()
      .from(w)
      .where(
        and(
          inArray(w.itemId, [...ids]),
          inArray(w.reason, Object.keys(MERGE_WAITS) as MergeReason[]),
        ),
      ),
  );
  return new Map(
    rows.filter((row) => row.detail.pausedAt === undefined).map((row) => [row.itemId, row]),
  );
}

export function* pauseCiSteps(q: Q, itemId: string, now: number) {
  const w = q.t.waitRecord;
  const ci = yield* q.one(
    q.orm
      .select()
      .from(w)
      .where(and(eq(w.itemId, itemId), eq(w.reason, "ci"))),
  );
  if (ci && ci.detail.pausedAt === undefined)
    yield* updateWaitSteps(q, ci, {
      detail: { ...ci.detail, pausedAt: now },
      deadlineAt: null,
      atDeadline: null,
      lookAt: null,
    });
}

export function* mergeClockSteps(
  q: Q,
  itemId: string,
  reason: MergeReason,
  head: string | undefined,
  now: number,
) {
  const w = q.t.waitRecord;
  const current = yield* q.one(
    q.orm
      .select()
      .from(w)
      .where(and(eq(w.itemId, itemId), eq(w.reason, reason))),
  );
  if (reason === "merge_outcome") {
    const merge = yield* mergeExecutionSteps(q, itemId);
    if (merge && isOpenExecution(merge.state)) return merge.createdAt;
  }
  if (reason === "github_queue" && !current) {
    const parked = (yield* mergeWaitsSteps(q, [itemId])).get(itemId);
    if (parked?.detail.queueHead === head && typeof parked?.detail.queueSince === "number")
      return parked.detail.queueSince;
  }
  if (!current || (reason === "github_queue" && current.detail.head !== head)) return now;
  const paused = current.detail.pausedAt;
  return current.since + (typeof paused === "number" ? now - paused : 0);
}

export function* saveMergeWaitSteps(
  q: Q,
  itemId: string,
  reason: MergeReason,
  line: string | null,
  now: number,
  lookAt: number,
  detail: Record<string, unknown> = {},
  since = now,
) {
  const active = (yield* mergeWaitsSteps(q, [itemId])).get(itemId);
  if (
    active &&
    ["rate_limit", "merge_unavailable", "merge_installation", "merge_plugin"].includes(reason)
  ) {
    const queueSince = active.reason === "github_queue" ? active.since : active.detail.queueSince;
    const queueHead =
      active.reason === "github_queue" ? active.detail.head : active.detail.queueHead;
    if (typeof queueSince === "number") detail = { ...detail, queueSince, queueHead };
  }
  if (
    active &&
    (active.reason !== reason ||
      (reason === "stopped_dependency" &&
        !Bun.deepEquals(active.detail.blockers, detail.blockers)) ||
      (reason === "github_queue" && active.detail.head !== detail.head))
  ) {
    if (active.reason === "ci") yield* pauseCiSteps(q, itemId, now);
    else yield* clearWaitSteps(q, itemId, active.reason, now);
  }
  if (reason === "ci") {
    const w = q.t.waitRecord;
    const ci =
      active?.reason === "ci"
        ? active
        : yield* q.one(
            q.orm
              .select()
              .from(w)
              .where(and(eq(w.itemId, itemId), eq(w.reason, "ci"))),
          );
    detail = { ...detail, firstStartedAt: ci?.detail.firstStartedAt ?? since };
  }
  const saved = yield* recordWaitSteps(q, { itemId, reason, line, detail, lookAt, since }, now);
  if (reason === "ci") {
    const patch = {
      since,
      lookAt,
      deadlineAt: since + MERGE_CI_DURATION,
      atDeadline: "ask" as const,
    };
    yield* updateWaitSteps(q, saved, patch);
    return { ...saved, ...patch };
  }
  if (saved.lookAt !== lookAt) yield* updateWaitSteps(q, saved, { lookAt });
  return { ...saved, lookAt };
}
const MERGE_CI_DURATION = MERGE_WAITS.ci.deadlineAfter!;
