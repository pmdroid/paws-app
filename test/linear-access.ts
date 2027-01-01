import type { Db } from "../src/db";
import { seed } from "./pglite-fixtures";

type LinearApp = { organizationId: string; oauthClientId: string };

export const revokeLinearApp = (db: Db, app: LinearApp) =>
  seed(db, (q) =>
    q.orm
      .insert(q.t.linearAppRevocation)
      .values({ ...app, revokedAt: 1 })
      .onConflictDoNothing(),
  );

export const setLinearTeamAccess = (
  db: Db,
  team: LinearApp & { appUserId: string; teamId: string },
  allowed: 0 | 1,
) =>
  seed(db, (q) => {
    const { linearTeamAccess: t } = q.t;
    return q.orm
      .insert(t)
      .values({ ...team, allowed, observedAt: 1 })
      .onConflictDoUpdate({
        target: [t.organizationId, t.oauthClientId, t.appUserId, t.teamId],
        set: { allowed },
      });
  });
