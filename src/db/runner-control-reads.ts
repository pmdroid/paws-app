import { and, eq, isNotNull, lte, not, or, sql } from "drizzle-orm";
import type { Q, Steps } from "./db";
import { workspaceMemberUsableWhere } from "./workspace";

export function* expiredRunnerCertificatesSteps(q: Q, now: number): Steps<string[]> {
  const { runnerCertificate: c, runner: r, workspaceMember: m } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ fingerprint: c.fingerprint })
      .from(c)
      .innerJoin(r, eq(r.id, c.runnerId))
      .innerJoin(m, and(eq(m.workspaceId, r.workspaceId), eq(m.userId, r.ownerUserId)))
      .where(
        or(
          isNotNull(c.revokedAt),
          lte(c.acceptedUntil, now),
          isNotNull(r.revokedAt),
          eq(r.status, "revoked"),
          not(workspaceMemberUsableWhere(m)!),
        ),
      ),
  );
  return rows.map((row) => row.fingerprint);
}

export function* certificateRunnerRevokedSteps(q: Q, fingerprint: string): Steps<boolean> {
  const { runnerCertificate: c, runner: r } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ one: sql`1` })
      .from(c)
      .innerJoin(r, eq(r.id, c.runnerId))
      .where(
        and(eq(c.fingerprint, fingerprint), or(isNotNull(r.revokedAt), eq(r.status, "revoked"))),
      ),
  );
  return row !== undefined;
}
