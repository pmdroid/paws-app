import { itemKeySql } from "./item-key";
import {
  and,
  asc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { BLOCKING_QUESTION_EVENT } from "../core";
import { type Q } from "./db";

export type MergeWaitMarkKind = "review_started" | "review_ended" | "enqueued";

export type StageMarkRow = { itemId: string; head: string; kind: MergeWaitMarkKind; at: number };

const DONE = ["completed", "merged", "cancelled"];

export function* recordMergeWaitMarkSteps(
  q: Q,
  mark: { itemId: string; head: string; kind: MergeWaitMarkKind; at: number },
) {
  yield* q.exec(q.orm.insert(q.t.mergeWaitMark).values(mark).onConflictDoNothing());
}

export function* stageHistorySteps(
  q: Q,
  window: { from: number; to: number; repository?: { owner: string; repo: string } },
) {
  const { workItem: w, workItemEvent: e, workItemRepository: r, question, mergeWaitMark } = q.t;
  const touched = yield* q.all(
    q.orm.selectDistinct({ id: e.itemId }).from(e).where(gte(e.at, window.from)),
  );
  const open = yield* q.all(
    q.orm
      .select({ id: w.id })
      .from(w)
      .where(and(notInArray(w.state, DONE), lt(w.createdAt, window.to))),
  );
  const ids = [...new Set([...touched, ...open].map((row) => row.id))];
  if (ids.length === 0) return { items: [], events: [], questions: [], marks: [] };
  const repository = window.repository;
  const items = yield* q.all(
    q.orm
      .select({
        id: w.id,
        identifier: itemKeySql(w),
        title: w.title,
        createdAt: w.createdAt,
        state: w.state,
        owner: r.owner,
        repo: r.repo,
      })
      .from(w)
      .leftJoin(r, eq(r.itemId, w.id))
      .where(
        and(
          inArray(w.id, ids),
          ...(repository ? [eq(r.owner, repository.owner), eq(r.repo, repository.repo)] : []),
        ),
      )
      .orderBy(asc(w.createdAt), asc(w.id)),
  );
  const kept = items.map((item) => item.id);
  if (kept.length === 0) return { items, events: [], questions: [], marks: [] };
  const events = yield* q.all(
    q.orm
      .select({ itemId: e.itemId, at: e.at, fromState: e.fromState, toState: e.toState })
      .from(e)
      .where(and(inArray(e.itemId, kept), lt(e.at, window.to)))
      .orderBy(asc(e.itemId), asc(e.version)),
  );
  const questions = yield* q.all(
    q.orm
      .select({
        id: question.id,
        itemId: question.itemId,
        reason: question.reason,
        createdAt: question.createdAt,
        answeredAt: question.answeredAt,
        cancelledAt: question.cancelledAt,
      })
      .from(question)
      .where(and(inArray(question.itemId, kept), lt(question.createdAt, window.to))),
  );
  const marks = (yield* q.all(
    q.orm
      .select({
        itemId: mergeWaitMark.itemId,
        head: mergeWaitMark.head,
        kind: mergeWaitMark.kind,
        at: mergeWaitMark.at,
      })
      .from(mergeWaitMark)
      .where(and(inArray(mergeWaitMark.itemId, kept), lt(mergeWaitMark.at, window.to)))
      .orderBy(asc(mergeWaitMark.at)),
  )) as StageMarkRow[];
  return { items, events, questions, marks };
}

export function* closeoutCheckRunsSteps(
  q: Q,
  window: { from: number; to: number; repository?: { owner: string; repo: string } },
) {
  const { closeoutStep: s, closeoutProgress: p, workItemRepository: r } = q.t;
  const repository = window.repository;
  return yield* q.all(
    q.orm
      .select({
        stepId: s.stepId,
        startedAt: s.startedAt,
        finishedAt: s.finishedAt,
        durationMs: s.durationMs,
        timedOut: s.timedOut,
        exitCode: s.exitCode,
        owner: r.owner,
        repo: r.repo,
      })
      .from(s)
      .innerJoin(p, eq(p.id, s.progressId))
      .leftJoin(r, eq(r.itemId, p.itemId))
      .where(
        and(
          isNotNull(s.finishedAt),
          gte(s.startedAt, window.from),
          lt(s.startedAt, window.to),
          ...(repository ? [eq(r.owner, repository.owner), eq(r.repo, repository.repo)] : []),
        ),
      ),
  );
}

export function* closeoutTestTimingsSteps(
  q: Q,
  window: { from: number; split: number; to: number },
) {
  const { closeoutStep: s } = q.t;
  const current = sql<boolean>`${s.finishedAt} >= ${window.split}::bigint`.as("current_window");
  const fileCount = sql`case when jsonb_typeof(${s.testSelection}->'files') = 'number'
    then (${s.testSelection}->>'files')::numeric end`;
  // Host replay timestamps are based on the runner's command duration after lane admission.
  const executionMs = sql`coalesce(${s.durationMs}, ${s.finishedAt} - ${s.startedAt})`;
  return yield* q.all(
    q.orm
      .select({
        current,
        count: sql<number>`count(*)`.mapWith(Number),
        medianFiles: sql<number>`percentile_cont(0.5) within group (order by ${fileCount})`,
        medianSecondsPerFile: sql<number>`percentile_cont(0.5) within group (
          order by ${executionMs} / (1000 * nullif(${fileCount}, 0))
        )`,
      })
      .from(s)
      .where(
        and(
          eq(s.stepId, "test"),
          eq(s.kind, "command"),
          gte(s.finishedAt, window.from),
          lt(s.finishedAt, window.to),
          sql`${executionMs} > 0`,
          // Paws persists selected checks from its runner command path, including host replays.
          // Standalone local Closeout does not write these rows.
          sql`${fileCount} > 0`,
        ),
      )
      .groupBy(current),
  );
}

export function* closeoutLatencyEpisodesSteps(
  q: Q,
  window: { from: number; to: number; repository?: { owner: string; repo: string } },
) {
  const { workItemEvent: e, workItemRepository: r, closeoutStep: s, closeoutProgress: p } = q.t;
  const repository = window.repository;
  const boundaries = q.orm.$with("closeout_boundaries").as(
    q.orm
      .select({
        eventId: e.id,
        itemId: e.itemId,
        version: e.version,
        event: e.event,
        turnEndedAt: e.at,
        endVersion: sql<number | null>`
          min(${e.version}) filter (where ${e.event} <> 'turn_ended') over (
            partition by ${e.itemId} order by ${e.version} desc
            rows between unbounded preceding and current row
          )
        `.as("end_version"),
      })
      .from(e)
      .leftJoin(r, eq(r.itemId, e.itemId))
      .where(
        and(
          lt(e.at, window.to),
          inArray(e.event, [
            "turn_ended",
            "closeout_accepted",
            "restart",
            BLOCKING_QUESTION_EVENT,
            "cancel",
            "run_failed",
          ]),
          ...(repository ? [eq(r.owner, repository.owner), eq(r.repo, repository.repo)] : []),
        ),
      ),
  );
  const end = alias(e, "episode_end");
  const episode = q.orm
    .select({
      eventId: boundaries.eventId,
      itemId: boundaries.itemId,
      version: boundaries.version,
      turnEndedAt: boundaries.turnEndedAt,
      acceptedAt: sql<number | null>`${end.at}`.mapWith(Number).as("accepted_at"),
    })
    .from(boundaries)
    .leftJoin(end, and(eq(end.itemId, boundaries.itemId), eq(end.version, boundaries.endVersion)))
    .where(
      and(
        eq(boundaries.event, "turn_ended"),
        or(isNull(end.id), and(eq(end.event, "closeout_accepted"), gte(end.at, window.from))),
      ),
    )
    .as("episode");

  // The episode's wall time includes lane admission. The check intervals cover execution.
  const checks = q.orm
    .select({
      intervals: sql`
        range_agg(int8range(${s.startedAt}, least(${s.finishedAt}, ${episode.acceptedAt})))
          filter (where ${episode.acceptedAt} is not null and ${s.finishedAt} > ${s.startedAt})
      `.as("intervals"),
      executing: sql<boolean>`
        coalesce(bool_or(
          ${s.state} = 'running' and ${s.finishedAt} is null and ${p.finishedAt} is null
        ), false)
      `.as("executing"),
    })
    .from(p)
    .innerJoin(s, eq(s.progressId, p.id))
    .where(
      and(
        eq(p.itemId, episode.itemId),
        gte(s.startedAt, episode.turnEndedAt),
        sql`${s.startedAt} <= coalesce(${episode.acceptedAt}, ${window.to}::bigint)`,
        // Reused in-turn results keep their original timestamps. Carried and CI results
        // have equal start and finish times, so the interval filter excludes them.
        sql`coalesce(${s.detail}, '') not like 'passed in the agent''s turn at %'`,
      ),
    )
    .as("checks");

  return yield* q.all(
    q.orm
      .with(boundaries)
      .select({
        eventId: episode.eventId,
        itemId: episode.itemId,
        turnEndedAt: episode.turnEndedAt,
        acceptedAt: sql<number | null>`${episode.acceptedAt}`.mapWith(Number),
        executing: checks.executing,
        checkMs: sql<number>`coalesce((
          select sum(upper(interval) - lower(interval)) from unnest(${checks.intervals}) as intervals(interval)
        ), 0)`.mapWith(Number),
      })
      .from(episode)
      .innerJoinLateral(checks, sql`true`)
      .orderBy(asc(episode.itemId), asc(episode.version)),
  );
}
