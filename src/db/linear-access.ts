import {
  and,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  not,
  sql,
  type SQL,
} from "drizzle-orm";
import { type Q, type Steps, type Db } from "./db";
import { ensureLinearSessionSteps } from "./linear-sessions";

export type LinearInstallationScope = {
  organizationId: string;
  oauthClientId: string;
  appUserId: string;
};

export type LinearSessionAccess = "allowed" | "revoked" | "team_removed" | "unknown";

type LinearInstallationObservation = LinearInstallationScope & {
  sessionId: string;
  teamId: string | null;
  issueId?: string | null;
  observedAtMs: number;
};

function* recordLinearInstallationSteps(q: Q, input: LinearInstallationObservation): Steps<void> {
  validate(input.organizationId, input.oauthClientId, input.appUserId, input.sessionId);
  validateTime(input.observedAtMs);
  if (input.teamId !== null) validate(input.teamId);
  const { linearSession } = q.t;
  yield* ensureLinearSessionSteps(q, input);
  const current = (yield* q.one(
    q.orm
      .select({
        oauthClientId: linearSession.oauthClientId,
        teamId: linearSession.teamId,
        installationObservedAt: linearSession.installationObservedAt,
      })
      .from(linearSession)
      .where(eq(linearSession.sessionId, input.sessionId)),
  ))!;
  if (current.oauthClientId !== null && current.oauthClientId !== input.oauthClientId)
    throw new Error("Linear session OAuth client ownership changed");
  if (current.installationObservedAt !== null) {
    if (current.installationObservedAt > input.observedAtMs) return;
    if (current.installationObservedAt === input.observedAtMs) {
      if (input.teamId === null) return;
      if (current.teamId !== null && current.teamId !== input.teamId)
        throw new Error("Linear session team observations conflict");
    }
  }
  yield* q.exec(
    q.orm
      .update(linearSession)
      .set({
        oauthClientId: input.oauthClientId,
        teamId: input.teamId,
        installationObservedAt: input.observedAtMs,
      })
      .where(eq(linearSession.sessionId, input.sessionId)),
  );
}

export async function recordLinearInstallation(
  store: Db,
  input: LinearInstallationObservation,
): Promise<void> {
  await store.transaction((q) => recordLinearInstallationSteps(q, input));
}

function linearSessionAccessParts(q: Q) {
  const { linearSession: s, linearAppRevocation: r, linearTeamAccess: t } = q.t;
  const known = and(
    ne(s.organizationId, ""),
    ne(s.oauthClientId, ""),
    ne(s.appUserId, ""),
    isNotNull(s.installationObservedAt),
  )!;
  const revoked = exists(
    q.orm
      .select({ one: sql`1` })
      .from(r)
      .where(
        and(
          eq(r.organizationId, s.organizationId),
          eq(r.oauthClientId, s.oauthClientId),
          isNull(r.restoredAfter),
        ),
      ),
  );
  const removed = exists(
    q.orm
      .select({ one: sql`1` })
      .from(t)
      .where(
        and(
          eq(t.organizationId, s.organizationId),
          eq(t.oauthClientId, s.oauthClientId),
          eq(t.appUserId, s.appUserId),
          eq(t.teamId, s.teamId),
          eq(t.allowed, 0),
        ),
      ),
  );
  const allowed = and(known, not(revoked), isNotNull(s.teamId), not(removed))!;
  return { known, revoked, removed, allowed };
}

export function linearSessionAllowedSql(q: Q): SQL {
  return linearSessionAccessParts(q).allowed;
}

export function* getLinearSessionAccessSteps(q: Q, sessionId: string): Steps<LinearSessionAccess> {
  const { linearSession: s } = q.t;
  const parts = linearSessionAccessParts(q);
  const row = yield* q.one(
    q.orm
      .select({
        allowed: sql<boolean | null>`${parts.allowed}`,
        known: sql<boolean | null>`${parts.known}`,
        revoked: sql<boolean>`${parts.revoked}`,
        removed: sql<boolean>`${parts.removed}`,
        teamId: s.teamId,
      })
      .from(s)
      .where(eq(s.sessionId, sessionId)),
  );
  if (row?.allowed) return "allowed";
  if (!row?.known) return "unknown";
  if (row.revoked) return "revoked";
  if (row.teamId === null) return "unknown";
  return row.removed ? "team_removed" : "unknown";
}

export async function getLinearSessionAccess(
  store: Db,
  sessionId: string,
): Promise<LinearSessionAccess> {
  return store.run((q) => getLinearSessionAccessSteps(q, sessionId));
}

function validate(...values: string[]): void {
  if (values.some((value) => value.trim() === ""))
    throw new Error("Linear access identity is missing");
}

function validateTime(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new Error("Linear access timestamp is invalid");
}

export function* pruneLinearAccessEventsSteps(q: Q, cutoff: number, limit: number): Steps<number> {
  const { linearAccessEvent: a } = q.t;
  const deleted = yield* q.all(
    q.orm
      .delete(a)
      .where(
        inArray(
          a.eventKey,
          q.orm
            .select({ eventKey: a.eventKey })
            .from(a)
            .where(lt(a.createdAt, cutoff))
            .limit(limit),
        ),
      )
      .returning({ eventKey: a.eventKey }),
  );
  return deleted.length;
}
