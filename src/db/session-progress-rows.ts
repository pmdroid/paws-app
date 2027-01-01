import { and, desc, eq, gt, inArray, isNull, like, lt, lte, max, or, sql } from "drizzle-orm";
import type { SessionPlanStep } from "../core";
import { type Q, type Steps } from "./db";
import { jsonFromText, jsonText } from "./json-text";
import { enqueueOutboxOnceSteps, NO_LINEAR_SESSION } from "./outbox";
import type { sessionProgress } from "./schema-pg";
import { emitSessionMirrorUpdateSteps } from "./session-mirror";

export function* sessionFenceGenerationSteps(q: Q, sessionId: string): Steps<number> {
  const f = q.t.outboxSessionFence;
  const row = yield* q.one(
    q.orm
      .select({ generation: f.generation })
      .from(f)
      .where(and(eq(f.target, "linear"), eq(f.orderingKey, sessionId))),
  );
  return row?.generation ?? 0;
}

export type SavedSessionProgress = {
  plan: readonly SessionPlanStep[];
  agentSteps?: readonly SessionPlanStep[];
  hostPlan?: readonly SessionPlanStep[];
  phase?: string;
  waits?: readonly SessionPlanStep[];
  restartVersion?: number;
};

type ProgressOwner = { sessionId: string; generation: number; identifier: string };

function savedProgress(row: typeof sessionProgress.$inferSelect): SavedSessionProgress {
  const { agentSteps, hostPlan, phase, waits, restartVersion } = row;
  const steps = (value: unknown) => value as readonly SessionPlanStep[];
  return {
    plan: steps(row.plan),
    ...(agentSteps === null ? {} : { agentSteps: steps(agentSteps) }),
    ...(hostPlan === null ? {} : { hostPlan: steps(hostPlan) }),
    ...(phase === null ? {} : { phase }),
    ...(waits === null ? {} : { waits: steps(waits) }),
    ...(restartVersion === null ? {} : { restartVersion }),
  };
}

export function* saveSessionProgressSteps(
  q: Q,
  owner: ProgressOwner,
  saved: SavedSessionProgress,
  now: number,
): Steps<void> {
  const t = q.t.sessionProgress;
  const row = {
    plan: saved.plan,
    agentSteps: saved.agentSteps ?? null,
    hostPlan: saved.hostPlan ?? null,
    phase: saved.phase ?? null,
    waits: saved.waits ?? null,
    restartVersion: saved.restartVersion ?? null,
    updatedAt: now,
  };
  yield* q.exec(
    q.orm
      .insert(t)
      .values({ ...owner, ...row })
      .onConflictDoUpdate({ target: [t.sessionId, t.generation, t.identifier], set: row }),
  );
}

export function* sessionProgressRowSteps(
  q: Q,
  owner: ProgressOwner,
): Steps<SavedSessionProgress | null> {
  const t = q.t.sessionProgress;
  const row = yield* q.one(
    q.orm
      .select()
      .from(t)
      .where(
        and(
          eq(t.sessionId, owner.sessionId),
          eq(t.generation, owner.generation),
          eq(t.identifier, owner.identifier),
        ),
      ),
  );
  return row === undefined ? null : savedProgress(row);
}

/* Why: A stop starts a new generation, and its plan goes on from the newest one before it. */
export function* newestSessionPlanSteps(
  q: Q,
  sessionId: string,
  identifier: string,
): Steps<readonly SessionPlanStep[]> {
  const t = q.t.sessionProgress;
  const row = yield* q.one(
    q.orm
      .select()
      .from(t)
      .where(and(eq(t.sessionId, sessionId), eq(t.identifier, identifier)))
      .orderBy(desc(t.generation))
      .limit(1),
  );
  return row === undefined ? [] : savedProgress(row).plan;
}

export type SessionMetadataPublish = {
  sessionId: string;
  generation: number;
  op: string;
  field: "plan" | "summary";
  value: unknown;
  payload: Record<string, unknown>;
  final: boolean;
  idempotencyKey: string;
  intervalMs: number;
  at: number;
};

function mirrorUpdate(field: "plan" | "summary", value: unknown): object | null {
  if (field === "summary")
    return typeof value === "string" && value.trim() !== "" ? { body: value } : null;
  if (!Array.isArray(value)) return null;
  const steps = value.flatMap((step: { content?: unknown; status?: unknown }) =>
    typeof step?.content === "string" && typeof step.status === "string"
      ? [{ content: step.content, status: step.status }]
      : [],
  );
  return steps.length > 0 ? { steps } : null;
}

export function* publishSessionMetadataSteps(q: Q, input: SessionMetadataPublish) {
  const mirrored = mirrorUpdate(input.field, input.value);
  if (mirrored !== null)
    yield* emitSessionMirrorUpdateSteps(q, {
      sessionKey: input.sessionId,
      kind: input.field,
      payload: mirrored,
      now: input.at,
    });
  const o = q.t.outbox;
  const scope = and(
    eq(o.target, "linear"),
    eq(o.orderingKey, input.sessionId),
    eq(o.deliveryGeneration, input.generation),
  );
  const inFlight = and(eq(o.status, "pending"), gt(o.lockedUntil, input.at));
  const pending = yield* q.one(
    q.orm
      .select({ id: o.id })
      .from(o)
      .where(
        and(
          scope,
          eq(o.op, input.op),
          eq(o.status, "pending"),
          or(isNull(o.lockedUntil), lte(o.lockedUntil, input.at)),
        ),
      )
      .orderBy(desc(o.id))
      .limit(1),
  );
  const delivered = yield* q.one(
    q.orm
      .select({ payload: jsonText(o.payload) })
      .from(o)
      .where(
        and(
          scope,
          eq(o.op, input.op),
          or(eq(o.status, "sent"), eq(o.error, NO_LINEAR_SESSION), inFlight),
        ),
      )
      .orderBy(desc(o.id))
      .limit(1),
  );
  if (
    delivered !== undefined &&
    Bun.deepEquals(
      (JSON.parse(delivered.payload) as Record<string, unknown>)[input.field],
      JSON.parse(JSON.stringify(input.value)),
      true,
    )
  ) {
    if (pending)
      yield* q.exec(
        q.orm
          .update(o)
          .set({ status: "dropped", error: "Matches the session metadata already sent." })
          .where(eq(o.id, pending.id)),
      );
    return;
  }
  if (pending) {
    yield* q.exec(
      q.orm
        .update(o)
        .set({
          payload: jsonFromText(JSON.stringify(input.payload)),
          ...(input.final ? { notBefore: 0 } : {}),
        })
        .where(eq(o.id, pending.id)),
    );
    return;
  }
  const last = yield* q.one(
    q.orm
      .select({
        at: max(sql<number>`CASE WHEN ${o.status} = 'sent' THEN ${o.sentAt} ELSE ${input.at} END`),
      })
      .from(o)
      .where(and(scope, like(o.op, "linear.session.%"), or(eq(o.status, "sent"), inFlight))),
  );
  const lastAt = last?.at == null ? null : Number(last.at);
  const id = yield* enqueueOutboxOnceSteps(q, {
    target: "linear",
    op: input.op,
    orderingKey: input.sessionId,
    priority: 6,
    generation: input.generation,
    idempotencyKey: input.idempotencyKey,
    payload: input.payload,
    notBefore: input.final || lastAt === null ? 0 : lastAt + input.intervalMs,
    now: input.at,
  });
  yield* q.exec(
    q.orm
      .update(o)
      .set({ status: "dropped", error: "Superseded by a newer session metadata version." })
      .where(and(scope, eq(o.op, input.op), lt(o.id, id), eq(o.status, "dead"))),
  );
}

export function* sessionLinkQueuedSteps(
  q: Q,
  sessionId: string,
  generation: number,
  url: string,
): Steps<boolean> {
  const o = q.t.outbox;
  const first = sql`(${o.payload} -> 'addedExternalUrls' -> 0 ->> 'url')`;
  const row = yield* q.one(
    q.orm
      .select({ id: o.id })
      .from(o)
      .where(
        and(
          eq(o.target, "linear"),
          eq(o.op, "linear.session.links"),
          eq(o.orderingKey, sessionId),
          eq(o.deliveryGeneration, generation),
          inArray(o.status, ["pending", "sent"]),
          sql`${first} = ${url}`,
        ),
      )
      .limit(1),
  );
  return row !== undefined;
}
