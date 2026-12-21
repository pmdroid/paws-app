import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type Q, type Steps } from "./db";

export const WORK_ITEM_ORIGIN_VIAS = ["mcp"] as const;
export type WorkItemOriginVia = (typeof WORK_ITEM_ORIGIN_VIAS)[number];

export type WorkItemOriginInsert = {
  itemId: string;
  workspaceId: string;
  via: WorkItemOriginVia;
  /** The MCP grant the work came through. Never shown; the client name is. */
  grantId: string | null;
  /** The client's name as the connection showed it. Untrusted text. */
  clientName: string;
  proposedBy: string;
  now: number;
};

/**
 * Who added a work item and through which client, with its start state. `proposer` and
 * `owner` are the member's verified GitHub login, or their stored name when they have none.
 */
export type WorkItemOrigin = {
  itemId: string;
  via: WorkItemOriginVia;
  clientName: string;
  proposer: string;
  proposedAt: number;
  startRequestedAt: number | null;
  owner: string | null;
  startedAt: number | null;
};

/** Record how a work item came in. A second call for the same item keeps the first record. */
export function* recordWorkItemOriginSteps(q: Q, input: WorkItemOriginInsert): Steps<boolean> {
  const { workItemOrigin } = q.t;
  const saved = yield* q.all(
    q.orm
      .insert(workItemOrigin)
      .values({
        itemId: input.itemId,
        workspaceId: input.workspaceId,
        via: input.via,
        grantId: input.grantId,
        clientName: input.clientName,
        proposedBy: input.proposedBy,
        createdAt: input.now,
      })
      .onConflictDoNothing({ target: workItemOrigin.itemId })
      .returning({ itemId: workItemOrigin.itemId }),
  );
  return saved.length > 0;
}

/** Note that a start was asked through the item's way in and waits for a person. */
export function* requestWorkItemStartSteps(q: Q, itemId: string, now: number): Steps<boolean> {
  const { workItemOrigin } = q.t;
  const updated = yield* q.all(
    q.orm
      .update(workItemOrigin)
      .set({ startRequestedAt: now })
      .where(and(eq(workItemOrigin.itemId, itemId), isNull(workItemOrigin.startRequestedAt)))
      .returning({ itemId: workItemOrigin.itemId }),
  );
  return updated.length > 0;
}

/** The origins of many items in one query, keyed by item id. Items with none are absent. */
export function* listWorkItemOriginsSteps(
  q: Q,
  itemIds: readonly string[],
): Steps<Map<string, WorkItemOrigin>> {
  const found = new Map<string, WorkItemOrigin>();
  if (itemIds.length === 0) return found;
  const { workItemOrigin: o, workStart: s, workspaceUser, verifiedGithubAttribution } = q.t;
  const proposer = alias(workspaceUser, "origin_proposer");
  const proposerGitHub = alias(verifiedGithubAttribution, "origin_proposer_github");
  const starter = alias(workspaceUser, "origin_starter");
  const starterGitHub = alias(verifiedGithubAttribution, "origin_starter_github");
  const rows = yield* q.all(
    q.orm
      .select({
        itemId: o.itemId,
        via: o.via,
        clientName: o.clientName,
        proposedAt: o.createdAt,
        startRequestedAt: o.startRequestedAt,
        proposerName: proposer.name,
        proposerLogin: proposerGitHub.login,
        starterName: starter.name,
        starterLogin: starterGitHub.login,
        startedAt: s.startedAt,
      })
      .from(o)
      .innerJoin(proposer, eq(proposer.id, o.proposedBy))
      .leftJoin(
        proposerGitHub,
        and(
          eq(proposerGitHub.workspaceId, o.workspaceId),
          eq(proposerGitHub.userId, o.proposedBy),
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
    if (!(WORK_ITEM_ORIGIN_VIAS as readonly string[]).includes(row.via)) continue;
    const started = row.startedAt !== null && row.starterName !== null;
    found.set(row.itemId, {
      itemId: row.itemId,
      via: row.via as WorkItemOriginVia,
      clientName: row.clientName,
      proposer: row.proposerLogin || row.proposerName,
      proposedAt: row.proposedAt,
      startRequestedAt: row.startRequestedAt,
      owner: started ? row.starterLogin || row.starterName : null,
      startedAt: started ? row.startedAt : null,
    });
  }
  return found;
}
