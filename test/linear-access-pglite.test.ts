import { expect, test } from "bun:test";
import {
  getLinearSessionAccessSteps,
  getLinearSessionInstallationSteps,
  isLinearAppRevokedSteps,
  listLinearInstallationRevocationsSteps,
  restoreLinearInstallationSteps,
  type Db,
  type Q,
} from "../src/db";
import { describePglite, jsonValue, seed, type PgliteTestDb } from "./pglite-fixtures";

const scope = { organizationId: "org", oauthClientId: "client", appUserId: "app" };

async function withDb(open: () => Promise<PgliteTestDb>, body: (db: Db) => Promise<void>) {
  const { db, close } = await open();
  try {
    await body(db);
  } finally {
    await close();
  }
}

type SavedSession = {
  organizationId?: string;
  oauthClientId?: string;
  appUserId?: string;
  teamId?: string | null;
  installationObservedAt?: number | null;
};

function session(db: Db, sessionId: string, extra: SavedSession = {}) {
  return seed(db, (q) =>
    q.orm.insert(q.t.linearSession).values({
      ...scope,
      sessionId,
      teamId: "team",
      installationObservedAt: 10,
      createdAt: 0,
      ...extra,
    }),
  );
}

function revoke(db: Db, revokedAt: number, generation = 1, oauthClientId = "client") {
  return seed(db, (q) =>
    q.orm
      .insert(q.t.linearAppRevocation)
      .values({ organizationId: "org", oauthClientId, revokedAt, generation }),
  );
}

function team(db: Db, teamId: string, allowed: 0 | 1) {
  return seed(db, (q) =>
    q.orm.insert(q.t.linearTeamAccess).values({ ...scope, teamId, allowed, observedAt: 10 }),
  );
}

const access = (db: Db, sessionId: string) =>
  db.run((q) => getLinearSessionAccessSteps(q, sessionId));

describePglite((open) => {
  test("a session's installation is read only when it is complete", async () =>
    withDb(open, async (db) => {
      await session(db, "session");
      await session(db, "unobserved", { installationObservedAt: null });
      const installation = (sessionId: string) =>
        db.run((q) => getLinearSessionInstallationSteps(q, sessionId));
      expect(await installation("session")).toEqual({
        ...scope,
        teamId: "team",
        observedAtMs: 10,
      });
      expect(await installation("unobserved")).toBeNull();
      expect(await installation("missing")).toBeNull();
    }));

  test("incomplete installation provenance fails closed", async () =>
    withDb(open, async (db) => {
      await session(db, "unobserved", { installationObservedAt: null });
      await session(db, "no-client", { oauthClientId: "" });
      await session(db, "no-team", { teamId: null });
      for (const id of ["missing", "unobserved", "no-client", "no-team"])
        expect(await access(db, id)).toBe("unknown");
    }));

  test("revocation is installation-wide while team removal has exact app-user and team scope", async () =>
    withDb(open, async (db) => {
      await session(db, "session");
      await session(db, "other-user", { appUserId: "other" });
      await session(db, "other-team", { teamId: "other" });
      await session(db, "other-client", { oauthClientId: "other" });
      await session(db, "other-org", { organizationId: "other" });
      await team(db, "team", 0);
      await team(db, "other", 1);
      expect(await access(db, "session")).toBe("team_removed");
      for (const id of ["other-user", "other-team", "other-client", "other-org"])
        expect(await access(db, id)).toBe("allowed");
      await revoke(db, 30);
      for (const id of ["session", "other-user", "other-team"])
        expect(await access(db, id)).toBe("revoked");
      for (const id of ["other-client", "other-org"]) expect(await access(db, id)).toBe("allowed");
    }));

  test("a revocation is listed with its app users until a newer grant restores it once", async () =>
    withDb(open, async (db) => {
      await session(db, "b");
      await session(db, "a", { appUserId: "other" });
      await revoke(db, 30, 2);
      const revocations = () => db.run((q) => listLinearInstallationRevocationsSteps(q));
      expect(await revocations()).toEqual([
        {
          organizationId: "org",
          oauthClientId: "client",
          generation: 2,
          revokedAtMs: 30,
          appUserIds: ["app", "other"],
        },
      ]);
      const revoked = (oauthClientId: string | null) =>
        db.run((q) => isLinearAppRevokedSteps(q, { oauthClientId, organizationId: "org" }));
      expect(await revoked(null)).toBe(true);
      expect(await revoked("x")).toBe(false);

      const delivery = (q: Q, key: string, extra: object = {}) =>
        q.orm.insert(q.t.outbox).values({
          target: "linear",
          op: "activity",
          orderingKey: "b",
          idempotencyKey: key,
          deliveryKind: "progress",
          payload: jsonValue(q, {}),
          createdAt: 0,
          ...extra,
        });
      await seed(
        db,
        (q) => delivery(q, "pending"),
        (q) => delivery(q, "dead", { status: "dead" }),
        (q) => delivery(q, "sent", { status: "sent" }),
        (q) => delivery(q, "github", { target: "github" }),
        (q) => delivery(q, "elsewhere", { orderingKey: "other-session" }),
      );
      const restore = (generation: number, grantStartedAtMs: number) =>
        db.transaction((q) =>
          restoreLinearInstallationSteps(q, {
            ...scope,
            generation,
            grantStartedAtMs,
            credentialFingerprint: "fp",
          }),
        );
      expect(await restore(1, 40)).toBe(false);
      expect(await restore(2, 30)).toBe(false);
      expect(await restore(2, 40)).toBe(true);
      expect(await restore(2, 50)).toBe(false);
      const { outbox } = await db.run(function* (q) {
        return {
          outbox: yield* q.all(
            q.orm
              .select({
                key: q.t.outbox.idempotencyKey,
                status: q.t.outbox.status,
                error: q.t.outbox.error,
              })
              .from(q.t.outbox)
              .orderBy(q.t.outbox.idempotencyKey),
          ),
        };
      });
      const dropped = { status: "dropped", error: "Linear installation access was revoked." };
      expect(outbox).toEqual([
        { key: "dead", ...dropped },
        { key: "elsewhere", status: "pending", error: null },
        { key: "github", status: "pending", error: null },
        { key: "pending", ...dropped },
        { key: "sent", status: "sent", error: null },
      ]);
      expect(await revocations()).toEqual([]);
      expect(await revoked(null)).toBe(false);
      expect(await access(db, "b")).toBe("allowed");
    }));
});
