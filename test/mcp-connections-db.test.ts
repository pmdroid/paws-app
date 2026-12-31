import { afterEach, expect, test } from "bun:test";
import {
  consumeMcpAuthCodeSteps,
  createMcpAuthCodeSteps,
  createMcpGrantSteps,
  insertMcpTokenSteps,
  listMcpGrantsSteps,
  mcpClientSteps,
  mcpGrantSteps,
  mcpTokenSteps,
  revokeMcpGrantSteps,
  revokeMcpTokenSteps,
  revokeMemberMcpGrantsSteps,
  rotateMcpRefreshSteps,
  touchMcpGrantSteps,
  upsertMcpClientSteps,
  type Db,
} from "../src/db";
import { pruneLoopQueues } from "../src/runner-work";
import { describePglite, type PgliteTestDb } from "./pglite-fixtures";
import { MCP_ADDRESS } from "./signed-in-plugins";

const opened: PgliteTestDb[] = [];
afterEach(async () => {
  for (const handle of opened.splice(0)) await handle.close();
});

const W = "W1";
const CLIENT = "https://client.example/metadata.json";
const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_000_000_000_000;

async function connect(open: () => Promise<PgliteTestDb>): Promise<Db> {
  const handle = await open();
  opened.push(handle);
  const db = handle.db;
  await db.run(function* (q) {
    yield* q.exec(
      q.orm.insert(q.t.workspace).values({
        id: W,
        linearOrganizationId: "org-W1",
        name: "W1",
        createdAt: 0,
      }),
    );
    yield* q.exec(
      q.orm.insert(q.t.workspaceUser).values([
        { id: "U1", linearUserId: "linear-U1", name: "One", email: "one@example.test" },
        { id: "U2", linearUserId: "linear-U2", name: "Two", email: "two@example.test" },
      ]),
    );
    yield* upsertMcpClientSteps(q, {
      workspaceId: W,
      clientId: CLIENT,
      kind: "cimd",
      name: "Example client",
      redirectUris: ["https://client.example/callback"],
      createdAt: 0,
      metadataFetchedAt: 0,
    });
  });
  return db;
}

function grant(db: Db, id: string, userId = "U1", now = NOW, expiresAt = NOW + 90 * DAY) {
  return db.run((q) =>
    createMcpGrantSteps(q, {
      address: MCP_ADDRESS,
      id,
      workspaceId: W,
      userId,
      clientId: CLIENT,
      label: `Connection ${id}`,
      scopes: ["paws:read"],
      repositories: id === "G1" ? null : ["acme/app"],
      expiresAt,
      now,
    }),
  );
}

function token(db: Db, tokenHash: string, grantId: string, kind: "access" | "refresh") {
  return db.run((q) =>
    insertMcpTokenSteps(q, {
      tokenHash,
      grantId,
      kind,
      expiresAt: NOW + (kind === "access" ? 3_600_000 : 30 * DAY),
      now: NOW,
    }),
  );
}

describePglite((open) => {
  test("clients are upserted and read back", async () => {
    const db = await connect(open);
    await db.run((q) =>
      upsertMcpClientSteps(q, {
        workspaceId: W,
        clientId: CLIENT,
        kind: "cimd",
        name: "Renamed",
        redirectUris: ["https://client.example/a", "https://client.example/b"],
        createdAt: 99,
        metadataFetchedAt: 50,
      }),
    );
    expect(await db.run((q) => mcpClientSteps(q, W, CLIENT))).toEqual({
      workspaceId: W,
      clientId: CLIENT,
      kind: "cimd",
      name: "Renamed",
      redirectUris: ["https://client.example/a", "https://client.example/b"],
      createdAt: 0,
      metadataFetchedAt: 50,
    });
    expect(await db.run((q) => mcpClientSteps(q, W, "missing"))).toBeNull();
  });

  test("grants are created, read, listed and revoked only by their owner", async () => {
    const db = await connect(open);
    const created = await grant(db, "G1");
    expect(created).toEqual({
      id: "G1",
      workspaceId: W,
      userId: "U1",
      clientId: CLIENT,
      clientName: "Example client",
      label: "Connection G1",
      address: MCP_ADDRESS,
      scopes: ["paws:read"],
      repositories: null,
      startRepositories: [],
      createdAt: NOW,
      expiresAt: NOW + 90 * DAY,
      revokedAt: null,
      revokedReason: null,
      lastUsedAt: null,
    });
    await grant(db, "G2", "U1", NOW + 1);
    await grant(db, "G3", "U2");
    expect((await db.run((q) => mcpGrantSteps(q, "G2")))?.repositories).toEqual(["acme/app"]);
    expect(await db.run((q) => mcpGrantSteps(q, "missing"))).toBeNull();

    const listed = await db.run((q) => listMcpGrantsSteps(q, W, "U1", NOW + 2));
    expect(listed.map((row) => row.id)).toEqual(["G2", "G1"]);

    await token(db, "A1", "G1", "access");
    await token(db, "R1", "G1", "refresh");
    const revoke = (userId: string, grantId: string, now: number) =>
      db.run((q) =>
        revokeMcpGrantSteps(q, { workspaceId: W, userId, grantId, now, reason: "member" }),
      );
    expect(await revoke("U2", "G1", NOW + 3)).toBe(false);
    expect((await db.run((q) => mcpTokenSteps(q, "A1")))?.revokedAt).toBeNull();
    expect(await revoke("U1", "G1", NOW + 3)).toBe(true);
    expect(await revoke("U1", "G1", NOW + 4)).toBe(false);
    expect(await revoke("U1", "missing", NOW + 4)).toBe(false);

    const revoked = await db.run((q) => mcpGrantSteps(q, "G1"));
    expect(revoked?.revokedAt).toBe(NOW + 3);
    expect(revoked?.revokedReason).toBe("member");
    expect((await db.run((q) => mcpTokenSteps(q, "A1")))?.revokedAt).toBe(NOW + 3);
    expect((await db.run((q) => mcpTokenSteps(q, "R1")))?.revokedAt).toBe(NOW + 3);

    expect((await db.run((q) => listMcpGrantsSteps(q, W, "U1", NOW + 29 * DAY))).length).toBe(2);
    const later = await db.run((q) => listMcpGrantsSteps(q, W, "U1", NOW + 31 * DAY));
    expect(later.map((row) => row.id)).toEqual(["G2"]);
    const muchLater = await db.run((q) => listMcpGrantsSteps(q, W, "U1", NOW + 121 * DAY));
    expect(muchLater).toEqual([]);
  });

  test("an authorization code is used once and its replay revokes the grant", async () => {
    const db = await connect(open);
    await grant(db, "G1");
    await token(db, "A1", "G1", "access");
    await db.run((q) =>
      createMcpAuthCodeSteps(q, {
        codeHash: "C1",
        grantId: "G1",
        redirectUri: "https://client.example/callback",
        codeChallenge: "challenge",
        resource: "https://paws.example/mcp",
        expiresAt: NOW + 60_000,
      }),
    );
    expect(await db.run((q) => consumeMcpAuthCodeSteps(q, "C1", NOW + 1))).toEqual({
      kind: "ok",
      grantId: "G1",
      redirectUri: "https://client.example/callback",
      codeChallenge: "challenge",
      resource: "https://paws.example/mcp",
    });
    expect(await db.run((q) => consumeMcpAuthCodeSteps(q, "C1", NOW + 2))).toEqual({
      kind: "reused",
      grantId: "G1",
    });
    const revoked = await db.run((q) => mcpGrantSteps(q, "G1"));
    expect(revoked?.revokedReason).toBe("code_reused");
    expect((await db.run((q) => mcpTokenSteps(q, "A1")))?.revokedAt).toBe(NOW + 2);
    expect(await db.run((q) => consumeMcpAuthCodeSteps(q, "unknown", NOW))).toEqual({
      kind: "invalid",
    });
  });

  test("an expired code is invalid and leaves the grant alone", async () => {
    const db = await connect(open);
    await grant(db, "G1");
    await db.run((q) =>
      createMcpAuthCodeSteps(q, {
        codeHash: "C1",
        grantId: "G1",
        redirectUri: "https://client.example/callback",
        codeChallenge: "challenge",
        resource: "https://paws.example/mcp",
        expiresAt: NOW,
      }),
    );
    expect(await db.run((q) => consumeMcpAuthCodeSteps(q, "C1", NOW))).toEqual({
      kind: "invalid",
    });
    expect((await db.run((q) => mcpGrantSteps(q, "G1")))?.revokedAt).toBeNull();
  });

  test("a code for a revoked grant is invalid", async () => {
    const db = await connect(open);
    await grant(db, "G1");
    await db.run((q) =>
      createMcpAuthCodeSteps(q, {
        codeHash: "C1",
        grantId: "G1",
        redirectUri: "https://client.example/callback",
        codeChallenge: "challenge",
        resource: "https://paws.example/mcp",
        expiresAt: NOW + 60_000,
      }),
    );
    await db.run((q) =>
      revokeMcpGrantSteps(q, {
        workspaceId: W,
        userId: "U1",
        grantId: "G1",
        now: NOW,
        reason: "x",
      }),
    );
    expect(await db.run((q) => consumeMcpAuthCodeSteps(q, "C1", NOW + 1))).toEqual({
      kind: "invalid",
    });
  });

  test("refresh tokens rotate once and a replay revokes the grant", async () => {
    const db = await connect(open);
    await grant(db, "G1");
    await token(db, "A1", "G1", "access");
    await token(db, "R1", "G1", "refresh");
    const rotate = (refreshHash: string, next: string, now: number) =>
      db.run((q) =>
        rotateMcpRefreshSteps(q, {
          refreshHash,
          newRefreshHash: `R-${next}`,
          newAccessHash: `A-${next}`,
          accessExpiresAt: now + 3_600_000,
          refreshExpiresAt: now + 365 * DAY,
          now,
        }),
      );
    expect(await rotate("R1", "2", NOW + 1)).toEqual({ kind: "ok", grantId: "G1" });
    expect(await db.run((q) => mcpTokenSteps(q, "R1"))).toMatchObject({ rotatedAt: NOW + 1 });
    expect(await db.run((q) => mcpTokenSteps(q, "A-2"))).toEqual({
      tokenHash: "A-2",
      grantId: "G1",
      kind: "access",
      expiresAt: NOW + 1 + 3_600_000,
      revokedAt: null,
      rotatedAt: null,
    });
    // Invariant: New refresh tokens never outlive the grant.
    expect((await db.run((q) => mcpTokenSteps(q, "R-2")))?.expiresAt).toBe(NOW + 90 * DAY);
    expect(await rotate("A-2", "x", NOW + 2)).toEqual({ kind: "invalid" });
    expect(await rotate("unknown", "y", NOW + 2)).toEqual({ kind: "invalid" });
    expect((await db.run((q) => mcpGrantSteps(q, "G1")))?.revokedAt).toBeNull();

    expect(await rotate("R1", "3", NOW + 3)).toEqual({ kind: "reused", grantId: "G1" });
    expect(await db.run((q) => mcpTokenSteps(q, "R-3"))).toBeNull();
    expect((await db.run((q) => mcpGrantSteps(q, "G1")))?.revokedReason).toBe("refresh_reused");
    for (const hash of ["A1", "A-2", "R-2"]) {
      expect((await db.run((q) => mcpTokenSteps(q, hash)))?.revokedAt).toBe(NOW + 3);
    }
    expect(await rotate("R-2", "4", NOW + 4)).toEqual({ kind: "invalid" });
  });

  test("an expired refresh token is invalid", async () => {
    const db = await connect(open);
    await grant(db, "G1");
    await token(db, "R1", "G1", "refresh");
    const result = await db.run((q) =>
      rotateMcpRefreshSteps(q, {
        refreshHash: "R1",
        newRefreshHash: "R2",
        newAccessHash: "A2",
        accessExpiresAt: NOW + 31 * DAY,
        refreshExpiresAt: NOW + 60 * DAY,
        now: NOW + 30 * DAY,
      }),
    );
    expect(result).toEqual({ kind: "invalid" });
  });

  test("revoking a token, and a refresh token's access tokens", async () => {
    const db = await connect(open);
    await grant(db, "G1");
    await token(db, "A1", "G1", "access");
    await token(db, "A2", "G1", "access");
    await token(db, "R1", "G1", "refresh");
    await db.run((q) => revokeMcpTokenSteps(q, "A1", NOW + 1));
    expect((await db.run((q) => mcpTokenSteps(q, "A1")))?.revokedAt).toBe(NOW + 1);
    expect((await db.run((q) => mcpTokenSteps(q, "A2")))?.revokedAt).toBeNull();
    await db.run((q) => revokeMcpTokenSteps(q, "R1", NOW + 2));
    expect((await db.run((q) => mcpTokenSteps(q, "R1")))?.revokedAt).toBe(NOW + 2);
    expect((await db.run((q) => mcpTokenSteps(q, "A2")))?.revokedAt).toBe(NOW + 2);
    expect((await db.run((q) => mcpTokenSteps(q, "A1")))?.revokedAt).toBe(NOW + 1);
    await db.run((q) => revokeMcpTokenSteps(q, "unknown", NOW + 3));
  });

  test("last use is written at most once a minute", async () => {
    const db = await connect(open);
    await grant(db, "G1");
    const lastUsed = async () => (await db.run((q) => mcpGrantSteps(q, "G1")))?.lastUsedAt;
    await db.run((q) => touchMcpGrantSteps(q, "G1", NOW));
    expect(await lastUsed()).toBe(NOW);
    await db.run((q) => touchMcpGrantSteps(q, "G1", NOW + 59_999));
    expect(await lastUsed()).toBe(NOW);
    await db.run((q) => touchMcpGrantSteps(q, "G1", NOW + 60_001));
    expect(await lastUsed()).toBe(NOW + 60_001);
  });

  test("a removed member's grants are all revoked", async () => {
    const db = await connect(open);
    await grant(db, "G1");
    await grant(db, "G2");
    await grant(db, "G3", "U2");
    await token(db, "A1", "G1", "access");
    await token(db, "A3", "G3", "access");
    await db.run((q) =>
      revokeMcpGrantSteps(q, {
        workspaceId: W,
        userId: "U1",
        grantId: "G2",
        now: NOW,
        reason: "x",
      }),
    );
    const count = await db.run((q) =>
      revokeMemberMcpGrantsSteps(q, {
        workspaceId: W,
        userId: "U1",
        now: NOW + 1,
        reason: "member_removed",
      }),
    );
    expect(count).toBe(1);
    expect((await db.run((q) => mcpGrantSteps(q, "G1")))?.revokedReason).toBe("member_removed");
    expect((await db.run((q) => mcpGrantSteps(q, "G2")))?.revokedReason).toBe("x");
    expect((await db.run((q) => mcpGrantSteps(q, "G3")))?.revokedAt).toBeNull();
    expect((await db.run((q) => mcpTokenSteps(q, "A1")))?.revokedAt).toBe(NOW + 1);
    expect((await db.run((q) => mcpTokenSteps(q, "A3")))?.revokedAt).toBeNull();
  });

  test("the hourly cleanup deletes only codes and tokens that expired more than a day ago", async () => {
    const db = await connect(open);
    await grant(db, "G1");
    const times = [
      ["old", NOW - DAY - 1],
      ["recent", NOW - DAY + 1],
      ["valid", NOW + 1],
    ] as const;
    await db.run(function* (q) {
      for (const [hash, expiresAt] of times) {
        yield* createMcpAuthCodeSteps(q, {
          codeHash: hash,
          grantId: "G1",
          redirectUri: "https://client.example/callback",
          codeChallenge: "challenge",
          resource: "https://paws.example/mcp",
          expiresAt,
        });
        for (const kind of ["access", "refresh"] as const)
          yield* insertMcpTokenSteps(q, {
            tokenHash: `${hash}-${kind}`,
            grantId: "G1",
            kind,
            expiresAt,
            now: 0,
          });
      }
    });
    expect(await pruneLoopQueues({ store: db, now: NOW })).toMatchObject({
      mcp_auth_code: 1,
      mcp_token: 2,
    });
    const { mcpAuthCode, mcpToken } = await db.run(function* (q) {
      const { mcpAuthCode: c, mcpToken: t } = q.t;
      return {
        mcpAuthCode: yield* q.all(q.orm.select({ hash: c.codeHash }).from(c).orderBy(c.codeHash)),
        mcpToken: yield* q.all(q.orm.select({ hash: t.tokenHash }).from(t).orderBy(t.tokenHash)),
      };
    });
    expect(mcpAuthCode.map((row) => row.hash)).toEqual(["recent", "valid"]);
    expect(mcpToken.map((row) => row.hash)).toEqual([
      "recent-access",
      "recent-refresh",
      "valid-access",
      "valid-refresh",
    ]);
    expect((await db.run((q) => mcpGrantSteps(q, "G1")))?.revokedAt).toBeNull();
  });
});
