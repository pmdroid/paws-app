import { and, desc, eq, isNotNull, isNull, lt, ne, or, sql, max } from "drizzle-orm";
import { ulid } from "../core";
import type { Q } from "./db";
import { workScopeSteps } from "./work-commit";
import { workspaceMemberSteps, workspaceMemberUsable } from "./workspace";
import { workStartSteps } from "./work-start";

type Scope = { workspaceId: string; repository: string };
type Pending = Scope & { itemId: string; revision: number };
type Cursor = { itemId: string; at: number };

function workOnly(q: Q) {
  const u = q.t.runnerExecutionUsage;
  return and(eq(u.role, "implementer"), eq(u.purpose, "work"));
}

function* markWaitingSteps(
  q: Q,
  itemId: string,
  scope: Scope,
  at: number,
  backfillVersion?: number,
) {
  const i = q.t.sessionIndex;
  const row = { ...scope, itemId, state: "waiting" as const, at };
  yield* q.exec(
    q.orm
      .insert(i)
      .values({ ...row, revision: 1, rulesVersion: 0 })
      .onConflictDoUpdate({
        target: i.itemId,
        set: { ...row, revision: sql`${i.revision}+1` },
        setWhere:
          backfillVersion === undefined
            ? ne(i.state, "hidden")
            : and(eq(i.state, "done"), ne(i.rulesVersion, backfillVersion)),
      }),
  );
}

export function* transcriptReadySteps(q: Q, commandId: string, at: number) {
  const u = q.t.runnerExecutionUsage;
  const row = yield* q.one(
    q.orm
      .select({ itemId: u.itemId })
      .from(u)
      .where(and(eq(u.commandId, commandId), workOnly(q))),
  );
  if (!row?.itemId) return;
  const scope = yield* workScopeSteps(q, row.itemId);
  if (scope) yield* markWaitingSteps(q, row.itemId, scope, at);
}

export function* sessionBackfillSteps(q: Q, version: number, before?: Cursor) {
  const { runnerExecutionUsage: u, runnerTranscript: t, sessionIndex: i } = q.t;
  const at = max(u.startedAt);
  const rows = yield* q.all(
    q.orm
      .select({ itemId: u.itemId, at })
      .from(u)
      .innerJoin(t, eq(t.commandId, u.commandId))
      .leftJoin(i, eq(i.itemId, u.itemId))
      .where(
        and(
          workOnly(q),
          isNotNull(t.uri),
          isNotNull(u.itemId),
          or(isNull(i.itemId), and(eq(i.state, "done"), ne(i.rulesVersion, version))),
        ),
      )
      .groupBy(u.itemId)
      .having(before ? sql`(${at},${u.itemId}) < (${before.at},${before.itemId})` : undefined)
      .orderBy(desc(at), desc(u.itemId))
      .limit(100),
  );
  return rows.map((row) => ({ itemId: row.itemId!, at: row.at! }));
}

export function* backfillItemSteps(q: Q, item: Cursor, scope: Scope, version: number) {
  yield* markWaitingSteps(q, item.itemId, scope, item.at, version);
}

export function* indexedRepositoriesSteps(q: Q) {
  const i = q.t.sessionIndex;
  return yield* q.all(
    q.orm.selectDistinct({ repository: i.repository }).from(i).where(ne(i.state, "hidden")),
  );
}

export function* waitingSessionsSteps(q: Q, before?: Cursor) {
  const i = q.t.sessionIndex;
  return yield* q.all(
    q.orm
      .select()
      .from(i)
      .where(
        and(
          eq(i.state, "waiting"),
          before
            ? or(lt(i.at, before.at), and(eq(i.at, before.at), lt(i.itemId, before.itemId)))
            : undefined,
        ),
      )
      .orderBy(desc(i.at), desc(i.itemId))
      .limit(100),
  );
}

export function* forgetRepositorySteps(q: Q, repository: string) {
  const { sessionIndex: i, sessionPassage: p } = q.t;
  yield* q.exec(q.orm.delete(i).where(and(eq(i.repository, repository), ne(i.state, "hidden"))));
  yield* q.exec(q.orm.delete(p).where(eq(p.repository, repository)));
}

export function* sessionSourcesSteps(q: Q, { itemId, workspaceId }: Pending) {
  const {
    runnerExecutionUsage: u,
    runnerTranscript: t,
    question: a,
    sessionMessage: m,
    candidateRisk: r,
  } = q.t;
  const transcripts = yield* q.all(
    q.orm
      .selectDistinctOn([t.runId], { runId: t.runId, generation: t.generation, at: u.startedAt })
      .from(t)
      .innerJoin(u, eq(t.commandId, u.commandId))
      .where(
        and(eq(u.itemId, itemId), workOnly(q), eq(t.workspaceId, workspaceId), isNotNull(t.uri)),
      )
      .orderBy(t.runId, desc(t.generation)),
  );
  const messages = yield* q.all(
    q.orm
      .select({ at: m.createdAt, text: m.body })
      .from(m)
      .where(and(eq(m.itemId, itemId), eq(m.state, "delivered"), eq(m.workspaceId, workspaceId)))
      .orderBy(m.sequence),
  );
  const answers = yield* q.all(
    q.orm
      .select({ at: a.answeredAt, text: a.answer })
      .from(a)
      .where(and(eq(a.itemId, itemId), eq(a.status, "answered"), isNull(a.cancelledAt))),
  );
  for (const { at, text } of answers) if (text && at !== null) messages.push({ at, text });
  const risk = yield* q.one(
    q.orm
      .select({ paths: r.changedPaths, at: r.recordedAt })
      .from(r)
      .where(eq(r.itemId, itemId))
      .orderBy(sql`${r.recordedAt} desc nulls last`, desc(r.headSha))
      .limit(1),
  );
  const changedPaths = Array.isArray(risk?.paths)
    ? risk.paths.filter((path): path is string => typeof path === "string")
    : [];
  return { transcripts, messages, changedPaths, changedAt: risk?.at ?? undefined };
}

type Cleaned = {
  rulesVersion: number;
  leftOut: number;
  paths: string[];
  passages: { at: number; kind: "agent" | "person" | "plan" | "change"; text: string }[];
};

export function* replaceSessionSteps(q: Q, input: Pending, cleaned: Cleaned | null, at: number) {
  const { sessionIndex: i, sessionPassage: p } = q.t;
  const { workspaceId, repository, itemId, revision } = input;
  const updated = yield* q.one(
    q.orm
      .update(i)
      .set({
        state: cleaned ? "done" : "failed",
        rulesVersion: cleaned?.rulesVersion ?? 0,
        leftOut: cleaned?.leftOut ?? 0,
        at,
      })
      .where(
        and(
          eq(i.itemId, itemId),
          eq(i.workspaceId, workspaceId),
          eq(i.repository, repository),
          eq(i.revision, revision),
          eq(i.state, "waiting"),
        ),
      )
      .returning({ id: i.itemId }),
  );
  if (!updated) return false;
  yield* q.exec(q.orm.delete(p).where(eq(p.itemId, itemId)));
  if (cleaned)
    for (let offset = 0; offset < cleaned.passages.length; offset += 100) {
      yield* q.exec(
        q.orm.insert(p).values(
          cleaned.passages
            .slice(offset, offset + 100)
            .map(({ at: timestamp, kind, text }, index) => ({
              id: ulid(),
              itemId,
              workspaceId,
              repository,
              seq: offset + index,
              kind,
              at: timestamp,
              body: text,
              paths: cleaned.paths,
            })),
        ),
      );
    }
  return true;
}

export function* searchControlSteps(
  q: Q,
  itemId: string,
  actor: { workspaceId: string; userId: string },
) {
  const scope = yield* workScopeSteps(q, itemId);
  if (!scope || scope.workspaceId !== actor.workspaceId) return null;
  const member = yield* workspaceMemberSteps(q, actor.workspaceId, actor.userId);
  if (!workspaceMemberUsable(member)) return null;
  if (member?.role !== "admin" && (yield* workStartSteps(q, itemId))?.startedBy !== actor.userId)
    return null;
  const i = q.t.sessionIndex;
  const row = yield* q.one(q.orm.select({ state: i.state }).from(i).where(eq(i.itemId, itemId)));
  return { ...scope, itemId, hidden: row?.state === "hidden" };
}

export function* setSessionHiddenSteps(
  q: Q,
  input: Scope & { itemId: string },
  hidden: boolean,
  userId: string,
  at: number,
) {
  const { sessionIndex: i, sessionPassage: p } = q.t;
  const { itemId, workspaceId, repository } = input;
  const row = {
    workspaceId,
    repository,
    at,
    state: hidden ? ("hidden" as const) : ("waiting" as const),
    byUserId: hidden ? userId : null,
    rulesVersion: 0,
    leftOut: 0,
  };
  yield* q.exec(
    q.orm
      .insert(i)
      .values({ ...row, itemId, revision: 1 })
      .onConflictDoUpdate({ target: i.itemId, set: { ...row, revision: sql`${i.revision}+1` } }),
  );
  yield* q.exec(q.orm.delete(p).where(eq(p.itemId, itemId)));
}
