import { and, eq, inArray, isNotNull, isNull, notInArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { TERMINAL_WORK_ITEM_STATES } from "../core";
import type { Q, Steps } from "./db";
import { traceWorkSteps } from "./person-merge";
import { claimSettingSteps, readSettingSteps } from "./settings";

export type McpWorkOriginInsert = {
  itemId: string;
  workspaceId: string;
  grantId: string;
  requestDigest: string;
  createdAt: number;
};

/* Security: How a work item came in through MCP: the connection that added it, the client name that connection recorded, and a digest of the first `add_work` request. `clientName` is read through the connection, whose row stays after it is revoked; it is untrusted text. A start the connection asked for is an `mcp_start_request` row, not part of the origin. */
export type McpWorkOrigin = McpWorkOriginInsert & {
  clientId: string | null;
  clientName: string | null;
  userId: string | null;
};

export function* insertMcpWorkOriginSteps(q: Q, input: McpWorkOriginInsert): Steps<void> {
  yield* q.exec(
    q.orm.insert(q.t.workMcpOrigin).values({
      itemId: input.itemId,
      workspaceId: input.workspaceId,
      grantId: input.grantId,
      requestDigest: input.requestDigest,
      createdAt: input.createdAt,
    }),
  );
}

export function* mcpWorkOriginSteps(q: Q, itemId: string): Steps<McpWorkOrigin | null> {
  const o = q.t.workMcpOrigin;
  const g = q.t.mcpGrant;
  const c = q.t.mcpClient;
  const row = yield* q.one(
    q.orm
      .select({
        itemId: o.itemId,
        workspaceId: o.workspaceId,
        grantId: o.grantId,
        clientId: g.clientId,
        clientName: c.name,
        userId: g.userId,
        requestDigest: o.requestDigest,
        createdAt: o.createdAt,
      })
      .from(o)
      .leftJoin(g, eq(g.id, o.grantId))
      .leftJoin(c, and(eq(c.workspaceId, g.workspaceId), eq(c.clientId, g.clientId)))
      .where(eq(o.itemId, itemId)),
  );
  return row ?? null;
}

/* Security: Work that a person started from a plugin's page. Its text can come from people outside. */
export type PluginWorkOrigin = { itemId: string; plugin: string };
const pluginWorkKey = (itemId: string) => `plugin-work:${itemId}`;

export function* markPluginWorkSteps(
  q: Q,
  { itemId, plugin, now }: PluginWorkOrigin & { now: number },
): Steps<void> {
  yield* claimSettingSteps(q, pluginWorkKey(itemId), plugin, now);
}

function* pluginWorkSteps(q: Q, itemId: string): Steps<PluginWorkOrigin | null> {
  const plugin = yield* readSettingSteps(q, pluginWorkKey(itemId));
  return plugin === null ? null : { itemId, plugin };
}

/* Security: The MCP or plugin origin whose approval rule this item keeps: its own, or that of the work Paws made it from. "unknown" means Paws can't tell, and it holds the merge like an origin does. */
export type OutsideOrigin = McpWorkOrigin | PluginWorkOrigin | "unknown";

export function* outsideOriginSteps(q: Q, itemId: string): Steps<OutsideOrigin | null> {
  return yield* traceWorkSteps(q, itemId, {
    *mark(id): Steps<McpWorkOrigin | PluginWorkOrigin | null> {
      return (yield* mcpWorkOriginSteps(q, id)) ?? (yield* pluginWorkSteps(q, id));
    },
  });
}

export type McpWorkOriginView = {
  /* Security: The client's name, or its id when Paws holds no name. Untrusted text. */
  clientName: string;
  proposer: string;
  startRequestedAt: number | null;
  owner: string | null;
  startedAt: number | null;
};

export function* listMcpWorkOriginViewsSteps(
  q: Q,
  itemIds: readonly string[],
): Steps<Map<string, McpWorkOriginView>> {
  const found = new Map<string, McpWorkOriginView>();
  if (itemIds.length === 0) return found;
  const {
    workMcpOrigin: o,
    mcpGrant: g,
    mcpClient: c,
    mcpStartRequest: r,
    workStart: s,
    workspaceUser,
    verifiedGithubAttribution,
  } = q.t;
  const proposer = alias(workspaceUser, "origin_proposer");
  const proposerGitHub = alias(verifiedGithubAttribution, "origin_proposer_github");
  const starter = alias(workspaceUser, "origin_starter");
  const starterGitHub = alias(verifiedGithubAttribution, "origin_starter_github");
  const rows = yield* q.all(
    q.orm
      .select({
        itemId: o.itemId,
        clientId: g.clientId,
        clientName: c.name,
        startRequestedAt: r.requestedAt,
        proposerName: proposer.name,
        proposerLogin: proposerGitHub.login,
        starterName: starter.name,
        starterLogin: starterGitHub.login,
        startedAt: s.startedAt,
      })
      .from(o)
      .innerJoin(g, eq(g.id, o.grantId))
      .innerJoin(proposer, eq(proposer.id, g.userId))
      .leftJoin(c, and(eq(c.workspaceId, g.workspaceId), eq(c.clientId, g.clientId)))
      .leftJoin(r, and(eq(r.itemId, o.itemId), isNull(r.resolution)))
      .leftJoin(
        proposerGitHub,
        and(
          eq(proposerGitHub.workspaceId, o.workspaceId),
          eq(proposerGitHub.userId, g.userId),
          isNotNull(proposerGitHub.consentedAt),
          isNull(proposerGitHub.revokedAt),
        ),
      )
      .leftJoin(s, eq(s.itemId, o.itemId))
      .leftJoin(starter, eq(starter.id, s.startedBy))
      .leftJoin(
        starterGitHub,
        and(
          eq(starterGitHub.workspaceId, o.workspaceId),
          eq(starterGitHub.userId, s.startedBy),
          isNotNull(starterGitHub.consentedAt),
          isNull(starterGitHub.revokedAt),
        ),
      )
      .where(inArray(o.itemId, [...itemIds])),
  );
  for (const row of rows) {
    const started = row.startedAt !== null && row.starterName !== null;
    found.set(row.itemId, {
      clientName: row.clientName ?? row.clientId,
      proposer: row.proposerLogin || row.proposerName,
      startRequestedAt: row.startRequestedAt,
      owner: started ? row.starterLogin || row.starterName : null,
      startedAt: started ? row.startedAt : null,
    });
  }
  return found;
}

/* Invariant: How many unfinished work items a member added through MCP, across all their connections in the workspace. Proposed items count; items in a terminal state do not. Locks the member's row first, so two adds by the same member count one after the other and the cap holds. */
export function* unfinishedMcpWorkCountSteps(
  q: Q,
  workspaceId: string,
  userId: string,
): Steps<number> {
  const o = q.t.workMcpOrigin;
  const g = q.t.mcpGrant;
  const w = q.t.workItem;
  const u = q.t.workspaceUser;
  yield* q.all(q.orm.select({ id: u.id }).from(u).where(eq(u.id, userId)).for("update"));
  const row = yield* q.one(
    q.orm
      .select({ count: sql<number>`count(*)::int` })
      .from(o)
      .innerJoin(g, eq(g.id, o.grantId))
      .innerJoin(w, eq(w.id, o.itemId))
      .where(
        and(
          eq(o.workspaceId, workspaceId),
          eq(g.userId, userId),
          notInArray(w.state, [...TERMINAL_WORK_ITEM_STATES]),
        ),
      ),
  );
  return Number(row?.count ?? 0);
}
