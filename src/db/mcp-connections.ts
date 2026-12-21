import { and, desc, eq, gt, inArray, isNotNull, isNull, lt, or } from "drizzle-orm";
import type { Q, Steps } from "./db";
import { closeGrantStartRequestsSteps } from "./mcp-start-requests";

export type McpClientRow = {
  workspaceId: string;
  clientId: string;
  kind: "cimd" | "registered";
  name: string;
  redirectUris: string[];
  createdAt: number;
  metadataFetchedAt: number | null;
};

export type McpGrantRow = {
  id: string;
  workspaceId: string;
  userId: string;
  clientId: string;
  clientName: string | null;
  label: string;
  scopes: string[];
  repositories: string[] | null;
  /** Repositories where the member approved this client's starts in advance; empty for none. */
  startRepositories: string[];
  createdAt: number;
  expiresAt: number;
  revokedAt: number | null;
  revokedReason: string | null;
  lastUsedAt: number | null;
};

export type McpTokenRow = {
  tokenHash: string;
  grantId: string;
  kind: "access" | "refresh";
  expiresAt: number;
  revokedAt: number | null;
  rotatedAt: number | null;
};

const DAY_MS = 24 * 60 * 60 * 1000;
/** Revoked and expired connections stay in the member's list this long. */
const RECENT_MS = 30 * DAY_MS;
/** last_used_at is rewritten at most once a minute per grant. */
const TOUCH_MS = 60 * 1000;

export function* upsertMcpClientSteps(q: Q, row: McpClientRow): Steps<void> {
  const c = q.t.mcpClient;
  yield* q.exec(
    q.orm
      .insert(c)
      .values({
        workspaceId: row.workspaceId,
        clientId: row.clientId,
        kind: row.kind,
        name: row.name,
        redirectUris: row.redirectUris,
        createdAt: row.createdAt,
        metadataFetchedAt: row.metadataFetchedAt,
      })
      .onConflictDoUpdate({
        target: [c.workspaceId, c.clientId],
        set: {
          name: row.name,
          redirectUris: row.redirectUris,
          metadataFetchedAt: row.metadataFetchedAt,
        },
      }),
  );
}

export function* mcpClientSteps(
  q: Q,
  workspaceId: string,
  clientId: string,
): Steps<McpClientRow | null> {
  const c = q.t.mcpClient;
  const row = yield* q.one(
    q.orm
      .select()
      .from(c)
      .where(and(eq(c.workspaceId, workspaceId), eq(c.clientId, clientId))),
  );
  if (row === undefined) return null;
  return {
    workspaceId: row.workspaceId,
    clientId: row.clientId,
    kind: row.kind as McpClientRow["kind"],
    name: row.name,
    redirectUris: row.redirectUris as string[],
    createdAt: row.createdAt,
    metadataFetchedAt: row.metadataFetchedAt,
  };
}

function grantSelect(q: Q) {
  const g = q.t.mcpGrant;
  const c = q.t.mcpClient;
  return q.orm
    .select({
      id: g.id,
      workspaceId: g.workspaceId,
      userId: g.userId,
      clientId: g.clientId,
      clientName: c.name,
      label: g.label,
      scopes: g.scopes,
      repositories: g.repositories,
      startRepositories: g.startRepositories,
      createdAt: g.createdAt,
      expiresAt: g.expiresAt,
      revokedAt: g.revokedAt,
      revokedReason: g.revokedReason,
      lastUsedAt: g.lastUsedAt,
    })
    .from(g)
    .leftJoin(c, and(eq(c.workspaceId, g.workspaceId), eq(c.clientId, g.clientId)));
}

type SelectedGrant = Omit<McpGrantRow, "scopes" | "repositories" | "startRepositories"> & {
  scopes: unknown;
  repositories: unknown;
  startRepositories: unknown;
};

function grantRow(row: SelectedGrant): McpGrantRow {
  return {
    ...row,
    scopes: row.scopes as string[],
    repositories: (row.repositories ?? null) as string[] | null,
    startRepositories: (row.startRepositories ?? []) as string[],
  };
}

export function* createMcpGrantSteps(
  q: Q,
  input: {
    id: string;
    workspaceId: string;
    userId: string;
    clientId: string;
    label: string;
    scopes: readonly string[];
    repositories: readonly string[] | null;
    startRepositories?: readonly string[];
    expiresAt: number;
    now: number;
  },
): Steps<McpGrantRow> {
  yield* q.exec(
    q.orm.insert(q.t.mcpGrant).values({
      id: input.id,
      workspaceId: input.workspaceId,
      userId: input.userId,
      clientId: input.clientId,
      label: input.label,
      scopes: [...input.scopes],
      repositories: input.repositories === null ? null : [...input.repositories],
      ...(input.startRepositories?.length
        ? { startRepositories: [...input.startRepositories] }
        : {}),
      createdAt: input.now,
      expiresAt: input.expiresAt,
    }),
  );
  const row = yield* mcpGrantSteps(q, input.id);
  if (row === null) throw new Error("MCP grant was not stored");
  return row;
}

export function* mcpGrantSteps(q: Q, grantId: string): Steps<McpGrantRow | null> {
  const row = yield* q.one(grantSelect(q).where(eq(q.t.mcpGrant.id, grantId)));
  return row === undefined ? null : grantRow(row);
}

export function* listMcpGrantsSteps(
  q: Q,
  workspaceId: string,
  userId: string,
  now: number,
): Steps<McpGrantRow[]> {
  const g = q.t.mcpGrant;
  const since = now - RECENT_MS;
  const rows = yield* q.all(
    grantSelect(q)
      .where(
        and(
          eq(g.workspaceId, workspaceId),
          eq(g.userId, userId),
          or(and(isNull(g.revokedAt), gt(g.expiresAt, since)), gt(g.revokedAt, since)),
        ),
      )
      .orderBy(desc(g.createdAt), desc(g.id)),
  );
  return rows.map(grantRow);
}

/** Revoke one grant and every token it issued. Returns false when it was already revoked. */
function* revokeGrantByIdSteps(q: Q, grantId: string, now: number, reason: string): Steps<boolean> {
  return yield* q.transaction(function* (tx) {
    const g = tx.t.mcpGrant;
    const revoked = yield* tx.all(
      tx.orm
        .update(g)
        .set({ revokedAt: now, revokedReason: reason })
        .where(and(eq(g.id, grantId), isNull(g.revokedAt)))
        .returning({ id: g.id }),
    );
    yield* revokeGrantTokensSteps(tx, [grantId], now);
    return revoked.length === 1;
  });
}

function* revokeGrantTokensSteps(q: Q, grantIds: readonly string[], now: number): Steps<void> {
  if (grantIds.length === 0) return;
  yield* closeGrantStartRequestsSteps(q, grantIds, now);
  const t = q.t.mcpToken;
  yield* q.exec(
    q.orm
      .update(t)
      .set({ revokedAt: now })
      .where(and(inArray(t.grantId, [...grantIds]), isNull(t.revokedAt))),
  );
}

export function* revokeMcpGrantSteps(
  q: Q,
  input: { workspaceId: string; userId: string; grantId: string; now: number; reason: string },
): Steps<boolean> {
  return yield* q.transaction(function* (tx) {
    const g = tx.t.mcpGrant;
    const revoked = yield* tx.all(
      tx.orm
        .update(g)
        .set({ revokedAt: input.now, revokedReason: input.reason })
        .where(
          and(
            eq(g.id, input.grantId),
            eq(g.workspaceId, input.workspaceId),
            eq(g.userId, input.userId),
            isNull(g.revokedAt),
          ),
        )
        .returning({ id: g.id }),
    );
    if (revoked.length === 0) return false;
    yield* revokeGrantTokensSteps(tx, [input.grantId], input.now);
    return true;
  });
}

/** Revoke every grant the member has not already revoked, expired ones included. */
export function* revokeMemberMcpGrantsSteps(
  q: Q,
  input: { workspaceId: string; userId: string; now: number; reason: string },
): Steps<number> {
  return yield* q.transaction(function* (tx) {
    const g = tx.t.mcpGrant;
    const revoked = yield* tx.all(
      tx.orm
        .update(g)
        .set({ revokedAt: input.now, revokedReason: input.reason })
        .where(
          and(
            eq(g.workspaceId, input.workspaceId),
            eq(g.userId, input.userId),
            isNull(g.revokedAt),
          ),
        )
        .returning({ id: g.id }),
    );
    yield* revokeGrantTokensSteps(
      tx,
      revoked.map((row) => row.id),
      input.now,
    );
    return revoked.length;
  });
}

export function* touchMcpGrantSteps(q: Q, grantId: string, now: number): Steps<void> {
  const g = q.t.mcpGrant;
  yield* q.exec(
    q.orm
      .update(g)
      .set({ lastUsedAt: now })
      .where(and(eq(g.id, grantId), or(isNull(g.lastUsedAt), lt(g.lastUsedAt, now - TOUCH_MS)))),
  );
}

export function* createMcpAuthCodeSteps(
  q: Q,
  input: {
    codeHash: string;
    grantId: string;
    redirectUri: string;
    codeChallenge: string;
    resource: string;
    expiresAt: number;
  },
): Steps<void> {
  yield* q.exec(q.orm.insert(q.t.mcpAuthCode).values(input));
}

/** The grant can still issue tokens: not revoked and not expired. */
function* liveGrantSteps(q: Q, grantId: string, now: number): Steps<{ expiresAt: number } | null> {
  const g = q.t.mcpGrant;
  const row = yield* q.one(
    q.orm
      .select({ expiresAt: g.expiresAt })
      .from(g)
      .where(and(eq(g.id, grantId), isNull(g.revokedAt), gt(g.expiresAt, now))),
  );
  return row ?? null;
}

export function* consumeMcpAuthCodeSteps(
  q: Q,
  codeHash: string,
  now: number,
): Steps<
  | { kind: "ok"; grantId: string; redirectUri: string; codeChallenge: string; resource: string }
  | { kind: "reused"; grantId: string }
  | { kind: "invalid" }
> {
  return yield* q.transaction(function* (tx) {
    const c = tx.t.mcpAuthCode;
    const used = yield* tx.one(
      tx.orm
        .update(c)
        .set({ usedAt: now })
        .where(and(eq(c.codeHash, codeHash), isNull(c.usedAt), gt(c.expiresAt, now)))
        .returning({
          grantId: c.grantId,
          redirectUri: c.redirectUri,
          codeChallenge: c.codeChallenge,
          resource: c.resource,
        }),
    );
    if (used !== undefined) {
      if ((yield* liveGrantSteps(tx, used.grantId, now)) === null) return { kind: "invalid" };
      return { kind: "ok", ...used };
    }
    const replay = yield* tx.one(
      tx.orm
        .select({ grantId: c.grantId })
        .from(c)
        .where(and(eq(c.codeHash, codeHash), isNotNull(c.usedAt))),
    );
    if (replay === undefined) return { kind: "invalid" };
    yield* revokeGrantByIdSteps(tx, replay.grantId, now, "code_reused");
    return { kind: "reused", grantId: replay.grantId };
  });
}

export function* insertMcpTokenSteps(
  q: Q,
  input: {
    tokenHash: string;
    grantId: string;
    kind: "access" | "refresh";
    expiresAt: number;
    now: number;
  },
): Steps<void> {
  yield* q.exec(
    q.orm.insert(q.t.mcpToken).values({
      tokenHash: input.tokenHash,
      grantId: input.grantId,
      kind: input.kind,
      createdAt: input.now,
      expiresAt: input.expiresAt,
    }),
  );
}

export function* mcpTokenSteps(q: Q, tokenHash: string): Steps<McpTokenRow | null> {
  const t = q.t.mcpToken;
  const row = yield* q.one(
    q.orm
      .select({
        tokenHash: t.tokenHash,
        grantId: t.grantId,
        kind: t.kind,
        expiresAt: t.expiresAt,
        revokedAt: t.revokedAt,
        rotatedAt: t.rotatedAt,
      })
      .from(t)
      .where(eq(t.tokenHash, tokenHash)),
  );
  return row === undefined ? null : { ...row, kind: row.kind as McpTokenRow["kind"] };
}

/**
 * Swap a refresh token for a new refresh and access token. Replaying a refresh token that
 * was already rotated revokes the whole grant. New tokens never outlive the grant.
 */
export function* rotateMcpRefreshSteps(
  q: Q,
  input: {
    refreshHash: string;
    newRefreshHash: string;
    newAccessHash: string;
    accessExpiresAt: number;
    refreshExpiresAt: number;
    now: number;
  },
): Steps<
  { kind: "ok"; grantId: string } | { kind: "reused"; grantId: string } | { kind: "invalid" }
> {
  return yield* q.transaction(function* (tx) {
    const t = tx.t.mcpToken;
    const rotated = yield* tx.one(
      tx.orm
        .update(t)
        .set({ rotatedAt: input.now })
        .where(
          and(
            eq(t.tokenHash, input.refreshHash),
            eq(t.kind, "refresh"),
            isNull(t.rotatedAt),
            isNull(t.revokedAt),
            gt(t.expiresAt, input.now),
          ),
        )
        .returning({ grantId: t.grantId }),
    );
    if (rotated === undefined) {
      const replay = yield* tx.one(
        tx.orm
          .select({ grantId: t.grantId })
          .from(t)
          .where(
            and(eq(t.tokenHash, input.refreshHash), eq(t.kind, "refresh"), isNotNull(t.rotatedAt)),
          ),
      );
      if (replay === undefined) return { kind: "invalid" };
      yield* revokeGrantByIdSteps(tx, replay.grantId, input.now, "refresh_reused");
      return { kind: "reused", grantId: replay.grantId };
    }
    const grant = yield* liveGrantSteps(tx, rotated.grantId, input.now);
    if (grant === null) return { kind: "invalid" };
    yield* tx.exec(
      tx.orm.insert(t).values([
        {
          tokenHash: input.newRefreshHash,
          grantId: rotated.grantId,
          kind: "refresh",
          createdAt: input.now,
          expiresAt: Math.min(input.refreshExpiresAt, grant.expiresAt),
        },
        {
          tokenHash: input.newAccessHash,
          grantId: rotated.grantId,
          kind: "access",
          createdAt: input.now,
          expiresAt: Math.min(input.accessExpiresAt, grant.expiresAt),
        },
      ]),
    );
    return { kind: "ok", grantId: rotated.grantId };
  });
}

export const MCP_TOKEN_LOOKUP_LIMIT = 20;

export type McpTokenOwner = { grantId: string; workspaceId: string; userId: string };

export function* liveMcpGrantsForTokensSteps(
  q: Q,
  tokenHashes: readonly string[],
  now: number,
): Steps<McpTokenOwner[]> {
  const hashes = [...new Set(tokenHashes)].slice(0, MCP_TOKEN_LOOKUP_LIMIT);
  if (hashes.length === 0) return [];
  const t = q.t.mcpToken;
  const g = q.t.mcpGrant;
  return yield* q.all(
    q.orm
      .selectDistinct({ grantId: g.id, workspaceId: g.workspaceId, userId: g.userId })
      .from(t)
      .innerJoin(g, eq(g.id, t.grantId))
      .where(and(inArray(t.tokenHash, hashes), isNull(g.revokedAt), gt(g.expiresAt, now)))
      .orderBy(g.id),
  );
}

/** RFC 7009 revocation. Revoking a refresh token also revokes the grant's access tokens. */
export function* revokeMcpTokenSteps(q: Q, tokenHash: string, now: number): Steps<void> {
  yield* q.transaction(function* (tx) {
    const t = tx.t.mcpToken;
    const revoked = yield* tx.one(
      tx.orm
        .update(t)
        .set({ revokedAt: now })
        .where(and(eq(t.tokenHash, tokenHash), isNull(t.revokedAt)))
        .returning({ grantId: t.grantId, kind: t.kind }),
    );
    if (revoked?.kind !== "refresh") return;
    yield* tx.exec(
      tx.orm
        .update(t)
        .set({ revokedAt: now })
        .where(and(eq(t.grantId, revoked.grantId), eq(t.kind, "access"), isNull(t.revokedAt))),
    );
  });
}

/** Delete codes and tokens that expired more than a day ago. */
export function* pruneMcpConnectionsSteps(q: Q, now: number): Steps<void> {
  const before = now - DAY_MS;
  const { mcpAuthCode, mcpToken } = q.t;
  yield* q.exec(q.orm.delete(mcpAuthCode).where(lt(mcpAuthCode.expiresAt, before)));
  yield* q.exec(q.orm.delete(mcpToken).where(lt(mcpToken.expiresAt, before)));
}

/**
 * Set the repositories where the member approves this client's starts in advance. Only the
 * member's own live grant changes; each name is lower case `owner/name`.
 */
export function* setMcpGrantStartRepositoriesSteps(
  q: Q,
  input: { workspaceId: string; userId: string; grantId: string; repositories: readonly string[] },
): Steps<boolean> {
  const g = q.t.mcpGrant;
  const names = [...new Set(input.repositories.map((name) => name.toLowerCase()))].sort();
  const changed = yield* q.all(
    q.orm
      .update(g)
      .set({ startRepositories: names.length === 0 ? null : names })
      .where(
        and(
          eq(g.id, input.grantId),
          eq(g.workspaceId, input.workspaceId),
          eq(g.userId, input.userId),
          isNull(g.revokedAt),
        ),
      )
      .returning({ id: g.id }),
  );
  return changed.length === 1;
}
