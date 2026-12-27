import {
  and,
  asc,
  count,
  notInArray,
  eq,
  gt,
  isNull,
  lt,
  lte,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import {
  lockLinearOrganizationSteps,
  linearTrackerWorkspaceSteps,
  workspaceForOrganizationSteps,
} from "./workspace";
import { TERMINAL_WORK_ITEM_STATES, ulid } from "../core";
import { jsonField } from "./json-text";
import { ISSUE_SOURCE_TARGET } from "./issue-source-updates";
import type { Q, Steps } from "./db";
import type { issueSourceInstall } from "./schema-pg";

export type IssueSourceInstallState = "disconnected" | "connecting" | "connected";

export type IssueSourceInstallRecord = {
  id: string;
  workspaceId: string;
  source: string;
  instance: string;
  state: IssueSourceInstallState;
  config: unknown;
  account: { id: string; name: string | null } | null;
  connectedBy: string | null;
  connectedAt: number | null;
  revokedAt: number | null;
};

export type IssueSourceStateArea = "cursor" | "value" | "secret";

export type LinkedIdentityOrigin = "email" | "connect" | "plugin";

function installOf(row: typeof issueSourceInstall.$inferSelect): IssueSourceInstallRecord {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    source: row.source,
    instance: row.instance,
    state: row.state as IssueSourceInstallState,
    config: row.config ?? null,
    account: row.accountId === null ? null : { id: row.accountId, name: row.accountName },
    connectedBy: row.connectedBy,
    connectedAt: row.connectedAt,
    revokedAt: row.revokedAt,
  };
}

export function* issueSourceInstallSteps(
  q: Q,
  workspaceId: string,
  source: string,
  lock = false,
): Steps<IssueSourceInstallRecord | null> {
  const table = q.t.issueSourceInstall;
  const read = q.orm
    .select()
    .from(table)
    .where(and(eq(table.workspaceId, workspaceId), eq(table.source, source)));
  const row = yield* q.one(lock ? read.for("update") : read);
  return row ? installOf(row) : null;
}

export function* issueSourceInstallsSteps(
  q: Q,
  workspaceId: string | null,
  source?: string,
): Steps<IssueSourceInstallRecord[]> {
  const table = q.t.issueSourceInstall;
  const rows = yield* q.all(
    q.orm
      .select()
      .from(table)
      .where(
        and(
          workspaceId === null ? eq(table.state, "connected") : eq(table.workspaceId, workspaceId),
          source === undefined ? undefined : eq(table.source, source),
        ),
      )
      .orderBy(asc(table.source), asc(table.id)),
  );
  return rows.map(installOf);
}

/* Why: The workspace's install of a source, created disconnected when it has none. The first workspace to install a source gets the plugin's name as its instance; a later workspace gets the name with a suffix, because the instance names the webhook address and must be unique. */
export function* ensureIssueSourceInstallSteps(
  q: Q,
  input: { workspaceId: string; source: string; now: number },
): Steps<IssueSourceInstallRecord> {
  const table = q.t.issueSourceInstall;
  const existing = yield* issueSourceInstallSteps(q, input.workspaceId, input.source, true);
  if (existing !== null) return existing;
  const id = ulid(input.now);
  const taken = yield* q.one(
    // Security: Once a site moves, its original webhook address must never pass to a new workspace.
    q.orm.select({ id: table.id }).from(table).where(eq(table.source, input.source)).limit(1),
  );
  const instance =
    taken === undefined ? input.source : `${input.source}-${id.slice(-8).toLowerCase()}`;
  yield* q.exec(
    q.orm
      .insert(table)
      .values({
        id,
        workspaceId: input.workspaceId,
        source: input.source,
        instance,
        state: "disconnected",
        createdAt: input.now,
        updatedAt: input.now,
      })
      .onConflictDoNothing(),
  );
  const created = yield* issueSourceInstallSteps(q, input.workspaceId, input.source);
  if (created === null) throw new Error(`Could not create the ${input.source} install.`);
  return created;
}

export function* sourceSiteUsageSteps(q: Q, instance: string) {
  const { workItem, outbox } = q.t;
  const work = yield* q.one(
    q.orm
      .select({ n: count() })
      .from(workItem)
      .where(
        and(
          eq(workItem.issueInstance, instance),
          notInArray(workItem.state, [...TERMINAL_WORK_ITEM_STATES]),
        ),
      ),
  );
  const updates = yield* q.one(
    q.orm
      .select({ n: count() })
      .from(outbox)
      .where(
        and(
          eq(outbox.target, ISSUE_SOURCE_TARGET),
          eq(outbox.status, "pending"),
          eq(jsonField(outbox.payload, "instance"), instance),
        ),
      ),
  );
  return { work: work?.n ?? 0, updates: updates?.n ?? 0 };
}

export function* setIssueSourceConfigSteps(
  q: Q,
  installId: string,
  config: unknown,
  now: number,
  rotateSource?: string,
): Steps<void> {
  const table = q.t.issueSourceInstall;
  // Security: Retire both the webhook address and the plugin storage key. Cached contexts keep the old ID.
  const id = ulid(now);
  const replacement = rotateSource
    ? { id, instance: `${rotateSource}-${id.slice(-12).toLowerCase()}` }
    : {};
  if (rotateSource) yield* disconnectIssueSourceSteps(q, installId, now);
  yield* q.exec(
    q.orm
      .update(table)
      .set({ config, updatedAt: now, ...replacement })
      .where(eq(table.id, installId)),
  );
}

export function* beginIssueSourceConnectSteps(
  q: Q,
  installId: string,
  input: { stateHash: string; expiresAt: number; userId: string | null; now: number },
): Steps<boolean> {
  const table = q.t.issueSourceInstall;
  const rows = yield* q.all(
    q.orm
      .update(table)
      .set({
        state: "connecting",
        connectStateHash: input.stateHash,
        connectExpiresAt: input.expiresAt,
        connectedBy: input.userId,
        updatedAt: input.now,
      })
      .where(and(eq(table.id, installId), sql`${table.state} <> 'connected'`))
      .returning({ id: table.id }),
  );
  return rows.length > 0;
}

export function* issueSourceInstallByConnectStateSteps(
  q: Q,
  stateHash: string,
  now: number,
): Steps<IssueSourceInstallRecord | null> {
  const table = q.t.issueSourceInstall;
  const row = yield* q.one(
    q.orm
      .select()
      .from(table)
      .where(
        and(
          eq(table.connectStateHash, stateHash),
          eq(table.state, "connecting"),
          gt(table.connectExpiresAt, now),
        ),
      ),
  );
  return row ? installOf(row) : null;
}

export function* completeIssueSourceConnectSteps(
  q: Q,
  installId: string,
  input: { stateHash: string; account: { id: string; name: string | null }; now: number },
): Steps<boolean> {
  const table = q.t.issueSourceInstall;
  const install = yield* q.one(
    q.orm
      .select({ source: table.source, workspaceId: table.workspaceId })
      .from(table)
      .where(eq(table.id, installId)),
  );
  if (install?.source === "linear") {
    yield* lockLinearOrganizationSteps(q, input.account.id);
    const owner =
      (yield* workspaceForOrganizationSteps(q, input.account.id)) ??
      (yield* linearTrackerWorkspaceSteps(q, input.account.id));
    if (owner && owner.id !== install.workspaceId)
      throw new Error("This Linear organization is already connected to another workspace.");
  }
  const rows = yield* q.all(
    q.orm
      .update(table)
      .set({
        state: "connected",
        accountId: input.account.id,
        accountName: input.account.name,
        connectStateHash: null,
        connectExpiresAt: null,
        connectedAt: input.now,
        revokedAt: null,
        updatedAt: input.now,
      })
      .where(
        and(
          eq(table.id, installId),
          eq(table.state, "connecting"),
          eq(table.connectStateHash, input.stateHash),
        ),
      )
      .returning({ id: table.id }),
  );
  return rows.length > 0;
}

/* Invariant: Note that the source removed Paws. A removal from before the current connect is a late or repeated delivery and changes nothing. */
export function* revokeIssueSourceInstallSteps(
  q: Q,
  installId: string,
  input: { revokedAt: number; now: number },
): Steps<void> {
  const table = q.t.issueSourceInstall;
  yield* q.exec(
    q.orm
      .update(table)
      .set({ revokedAt: input.revokedAt, updatedAt: input.now })
      .where(
        and(
          eq(table.id, installId),
          eq(table.state, "connected"),
          isNull(table.revokedAt),
          lte(table.connectedAt, input.revokedAt),
        ),
      ),
  );
}

/* Invariant: A new grant ends an earlier removal. A removal after the grant started stays, and false tells the caller. */
export function* restoreIssueSourceInstallSteps(
  q: Q,
  installId: string,
  input: { grantStartedAt: number; now: number },
): Steps<boolean> {
  const table = q.t.issueSourceInstall;
  const rows = yield* q.all(
    q.orm
      .update(table)
      .set({ revokedAt: null, connectedAt: input.grantStartedAt, updatedAt: input.now })
      .where(
        and(
          eq(table.id, installId),
          eq(table.state, "connected"),
          or(isNull(table.revokedAt), lt(table.revokedAt, input.grantStartedAt)),
        ),
      )
      .returning({ id: table.id }),
  );
  return rows.length > 0;
}

export function* disconnectIssueSourceSteps(
  q: Q,
  installId: string,
  now: number,
  originalSite: string | null = null,
): Steps<void> {
  const t = q.t;
  const install = yield* q.one(
    q.orm
      .update(t.issueSourceInstall)
      .set({
        state: "disconnected",
        accountId: originalSite,
        accountName: null,
        connectStateHash: null,
        connectExpiresAt: null,
        connectedBy: null,
        connectedAt: null,
        revokedAt: null,
        updatedAt: now,
      })
      .where(eq(t.issueSourceInstall.id, installId))
      .returning({ instance: t.issueSourceInstall.instance }),
  );
  if (install === undefined) return;
  yield* q.exec(
    q.orm.delete(t.issueSourceState).where(eq(t.issueSourceState.installId, installId)),
  );
  yield* q.exec(q.orm.delete(t.issueSourceId).where(eq(t.issueSourceId.installId, installId)));
  yield* q.exec(
    q.orm.delete(t.issueSourceBudget).where(eq(t.issueSourceBudget.installId, installId)),
  );
  yield* q.exec(q.orm.delete(t.linkedIdentity).where(eq(t.linkedIdentity.installId, installId)));
  yield* q.exec(
    q.orm.delete(t.issueProviderEvent).where(eq(t.issueProviderEvent.instance, install.instance)),
  );
  yield* q.exec(
    q.orm.delete(t.issueProviderCursor).where(eq(t.issueProviderCursor.instance, install.instance)),
  );
}

export function* issueSourceValueSteps(
  q: Q,
  installId: string,
  area: IssueSourceStateArea,
  key: string,
): Steps<{ value: unknown; updatedAt: number } | undefined> {
  const table = q.t.issueSourceState;
  const row = yield* q.one(
    q.orm
      .select({ value: table.value, updatedAt: table.updatedAt })
      .from(table)
      .where(and(eq(table.installId, installId), eq(table.area, area), eq(table.key, key))),
  );
  if (row === undefined) return undefined;
  const boxed = row.value as { v?: unknown } | null;
  return { value: boxed?.v ?? null, updatedAt: row.updatedAt };
}

/* Why: Store a value. A disconnected install stores nothing, so a late write can't outlive it. */
export function* setIssueSourceValueSteps(
  q: Q,
  installId: string,
  area: IssueSourceStateArea,
  key: string,
  value: unknown,
  now: number,
): Steps<void> {
  const table = q.t.issueSourceState;
  const install = q.t.issueSourceInstall;
  const live = yield* q.one(
    q.orm
      .select({ id: install.id })
      .from(install)
      .where(and(eq(install.id, installId), sql`${install.state} <> 'disconnected'`))
      .for("update"),
  );
  if (live === undefined) return;
  // Why: Boxed, because a bare JSON string that reads as a number or a word comes back as that.
  const boxed = { v: value ?? null };
  yield* q.exec(
    q.orm
      .insert(table)
      .values({ installId, area, key, value: boxed, updatedAt: now })
      .onConflictDoUpdate({
        target: [table.installId, table.area, table.key],
        set: { value: boxed, updatedAt: now },
      }),
  );
}

export function* deleteIssueSourceValueSteps(
  q: Q,
  installId: string,
  area: IssueSourceStateArea,
  key: string,
): Steps<void> {
  const table = q.t.issueSourceState;
  yield* q.exec(
    q.orm
      .delete(table)
      .where(and(eq(table.installId, installId), eq(table.area, area), eq(table.key, key))),
  );
}

export function* mapIssueSourceIdSteps(
  q: Q,
  installId: string,
  input: { kind: string; externalId: string; localId: string; now: number },
): Steps<void> {
  const table = q.t.issueSourceId;
  yield* q.exec(
    q.orm
      .insert(table)
      .values({
        installId,
        kind: input.kind,
        externalId: input.externalId,
        localId: input.localId,
        createdAt: input.now,
      })
      .onConflictDoUpdate({
        target: [table.installId, table.kind, table.externalId],
        set: { localId: input.localId },
      }),
  );
}

export function* issueSourceLocalIdSteps(
  q: Q,
  installId: string,
  kind: string,
  externalId: string,
): Steps<string | null> {
  const table = q.t.issueSourceId;
  const row = yield* q.one(
    q.orm
      .select({ localId: table.localId })
      .from(table)
      .where(
        and(eq(table.installId, installId), eq(table.kind, kind), eq(table.externalId, externalId)),
      ),
  );
  return row?.localId ?? null;
}

export function* issueSourceExternalIdSteps(
  q: Q,
  installId: string,
  kind: string,
  localId: string,
): Steps<string | null> {
  const table = q.t.issueSourceId;
  const row = yield* q.one(
    q.orm
      .select({ externalId: table.externalId })
      .from(table)
      .where(and(eq(table.installId, installId), eq(table.kind, kind), eq(table.localId, localId)))
      .orderBy(asc(table.createdAt), asc(table.externalId))
      .limit(1),
  );
  return row?.externalId ?? null;
}

export function* spendIssueSourceBudgetSteps(
  q: Q,
  installId: string,
  input: { name: string; limit: number; windowMs: number; cost: number; now: number },
): Steps<{ ok: true; remaining: number } | { ok: false; retryAtMs: number }> {
  const table = q.t.issueSourceBudget;
  const key = and(eq(table.installId, installId), eq(table.name, input.name));
  yield* q.exec(
    q.orm
      .insert(table)
      .values({ installId, name: input.name, windowStart: input.now, spent: 0 })
      .onConflictDoNothing(),
  );
  const row = yield* q.one(q.orm.select().from(table).where(key).for("update"));
  const ended = row === undefined || row.windowStart + input.windowMs <= input.now;
  const windowStart = ended ? input.now : row.windowStart;
  const spent = ended ? 0 : row.spent;
  if (spent + input.cost > input.limit)
    return { ok: false, retryAtMs: windowStart + input.windowMs };
  yield* q.exec(
    q.orm
      .update(table)
      .set({ windowStart, spent: spent + input.cost })
      .where(key),
  );
  return { ok: true, remaining: input.limit - spent - input.cost };
}

export function* linkedIdentityMemberSteps(
  q: Q,
  installId: string,
  externalId: string,
): Steps<{ workspaceId: string; userId: string } | null> {
  const { linkedIdentity, workspaceMember } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ workspaceId: linkedIdentity.workspaceId, userId: linkedIdentity.userId })
      .from(linkedIdentity)
      .innerJoin(
        workspaceMember,
        and(
          eq(workspaceMember.workspaceId, linkedIdentity.workspaceId),
          eq(workspaceMember.userId, linkedIdentity.userId),
        ),
      )
      .where(
        and(
          eq(linkedIdentity.installId, installId),
          eq(linkedIdentity.externalId, externalId),
          eq(workspaceMember.active, 1),
          isNull(workspaceMember.revokedAt),
        ),
      ),
  );
  return row ?? null;
}

export function* linkIdentitySteps(
  q: Q,
  input: {
    installId: string;
    workspaceId: string;
    externalId: string;
    userId: string;
    linkedBy: LinkedIdentityOrigin;
    now: number;
  },
): Steps<boolean> {
  const { linkedIdentity, workspaceMember } = q.t;
  const member = yield* q.one(
    q.orm
      .select({ userId: workspaceMember.userId })
      .from(workspaceMember)
      .where(
        and(
          eq(workspaceMember.workspaceId, input.workspaceId),
          eq(workspaceMember.userId, input.userId),
          eq(workspaceMember.active, 1),
          isNull(workspaceMember.revokedAt),
        ),
      ),
  );
  if (member === undefined) return false;
  const linked = yield* q.all(
    q.orm
      .insert(linkedIdentity)
      .values({
        installId: input.installId,
        externalId: input.externalId,
        workspaceId: input.workspaceId,
        userId: input.userId,
        linkedBy: input.linkedBy,
        linkedAt: input.now,
      })
      .onConflictDoUpdate({
        target: [linkedIdentity.installId, linkedIdentity.externalId],
        set: { userId: input.userId, linkedBy: input.linkedBy, linkedAt: input.now },
        setWhere: or(
          eq(linkedIdentity.userId, input.userId),
          notExists(
            q.orm
              .select({ userId: workspaceMember.userId })
              .from(workspaceMember)
              .where(
                and(
                  eq(workspaceMember.workspaceId, linkedIdentity.workspaceId),
                  eq(workspaceMember.userId, linkedIdentity.userId),
                  eq(workspaceMember.active, 1),
                  isNull(workspaceMember.revokedAt),
                ),
              ),
          ),
        ),
      })
      .returning({ userId: linkedIdentity.userId }),
  );
  return linked.length > 0;
}

export function* unlinkIdentitySteps(q: Q, installId: string, externalId: string): Steps<void> {
  const table = q.t.linkedIdentity;
  yield* q.exec(
    q.orm
      .delete(table)
      .where(and(eq(table.installId, installId), eq(table.externalId, externalId))),
  );
}

export function* memberSourceLinksSteps(q: Q, workspaceId: string, userId: string) {
  const t = q.t.linkedIdentity;
  return yield* q.all(
    q.orm
      .select({ installId: t.installId, externalId: t.externalId })
      .from(t)
      .where(and(eq(t.workspaceId, workspaceId), eq(t.userId, userId))),
  );
}

export function* unlinkMemberSourceSteps(q: Q, installId: string, userId: string) {
  const t = q.t.linkedIdentity;
  yield* q.exec(q.orm.delete(t).where(and(eq(t.installId, installId), eq(t.userId, userId))));
}

// Invariant: Claim before exchanging the code. Unlinking or starting again cancels a pending exchange.
export function* takeIdentityStateSteps(
  q: Q,
  installId: string,
  key: string,
  hash: string,
  after: number,
  finish = false,
) {
  const t = q.t.issueSourceState;
  const claimed = { v: "claimed:" + hash };
  const match = and(
    eq(t.installId, installId),
    eq(t.area, "value"),
    eq(t.key, key),
    eq(t.value, finish ? claimed : { v: hash }),
    gt(t.updatedAt, after),
  );
  const change = finish ? q.orm.delete(t) : q.orm.update(t).set({ value: claimed });
  return yield* q.one(change.where(match).returning());
}

/* Invariant: The active member of one workspace with this email address, matched without case. */
export function* activeMemberOfWorkspaceByEmailSteps(
  q: Q,
  workspaceId: string,
  email: string,
): Steps<{ workspaceId: string; userId: string } | null> {
  const { workspaceMember, workspaceUser } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ workspaceId: workspaceMember.workspaceId, userId: workspaceMember.userId })
      .from(workspaceMember)
      .innerJoin(workspaceUser, eq(workspaceUser.id, workspaceMember.userId))
      .where(
        and(
          eq(workspaceMember.workspaceId, workspaceId),
          sql`lower(${workspaceUser.email}) = lower(${email})`,
          eq(workspaceMember.active, 1),
          isNull(workspaceMember.revokedAt),
        ),
      )
      .orderBy(asc(workspaceMember.userId))
      .limit(1),
  );
  return row ?? null;
}
