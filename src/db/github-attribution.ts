import {
  auditWorkspaceAccessSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  workspaceMemberUsableWhere,
} from "./workspace";
import { and, eq, gt, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { type Q, type Db } from "./db";
import { dashboardPath } from "../dashboard-links";

export type VerifiedGitHubAttribution = { id: number; login: string; name: string; email: string };
export type AttributionBinding = { workspaceId: string; userId: string; sessionHash: string };

/** Where a GitHub credit link returns when nothing else is stored. */
export const ATTRIBUTION_SETTINGS_PATH = dashboardPath("/settings/account");
const ONBOARDING_RETURN = /^\/onboard\/[A-Za-z0-9]{26}$/;

/**
 * The page a GitHub credit callback may return to: Settings → Account or one onboarding page.
 * Anything else, including a forged or damaged stored value, becomes Settings → Account.
 */
export function attributionReturnPath(value: string | null | undefined): string {
  return typeof value === "string" && ONBOARDING_RETURN.test(value)
    ? value
    : ATTRIBUTION_SETTINGS_PATH;
}

export function* requireAttributionSessionSteps(q: Q, binding: AttributionBinding, now: number) {
  const { workspaceSession } = q.t;
  const session = yield* q.one(
    q.orm
      .select({
        authenticated_at: workspaceSession.authenticatedAt,
        expires_at: workspaceSession.expiresAt,
      })
      .from(workspaceSession)
      .where(
        and(
          eq(workspaceSession.tokenHash, binding.sessionHash),
          eq(workspaceSession.workspaceId, binding.workspaceId),
          eq(workspaceSession.userId, binding.userId),
        ),
      ),
  );
  const member = yield* workspaceMemberSteps(q, binding.workspaceId, binding.userId);
  if (
    !session ||
    !workspaceMemberUsable(member) ||
    now < session.authenticated_at ||
    now >= session.expires_at
  )
    throw new Error("A current sign-in and permitted workspace membership are required.");
}

export async function requireAttributionSession(
  store: Db,
  binding: AttributionBinding,
  now: number,
) {
  return store.run((q) => requireAttributionSessionSteps(q, binding, now));
}

type BeginInput = {
  stateHash: string;
  browserHash: string;
  now: number;
  /** Set by the server from the route that started the link, never from the URL. */
  returnPath?: string;
};

export function* beginGitHubAttributionSteps(q: Q, binding: AttributionBinding, input: BeginInput) {
  const returnPath = input.returnPath ?? ATTRIBUTION_SETTINGS_PATH;
  if (attributionReturnPath(returnPath) !== returnPath)
    throw new Error("GitHub credit can only return to Settings or an onboarding page.");
  const { verifiedGithubAttribution: v, githubAttributionRequest: r } = q.t;
  yield* requireAttributionSessionSteps(q, binding, input.now);
  const [verified] = yield* q.all(
    q.orm
      .insert(v)
      .values({ workspaceId: binding.workspaceId, userId: binding.userId, revision: 1 })
      .onConflictDoUpdate({
        target: [v.workspaceId, v.userId],
        set: { revision: sql`${v.revision}+1` },
      })
      .returning({ revision: v.revision }),
  );
  yield* q.exec(
    q.orm
      .delete(r)
      .where(
        or(
          lte(r.expiresAt, input.now),
          and(eq(r.workspaceId, binding.workspaceId), eq(r.userId, binding.userId)),
        ),
      ),
  );
  yield* q.exec(
    q.orm.insert(r).values({
      stateHash: input.stateHash,
      browserHash: input.browserHash,
      sessionHash: binding.sessionHash,
      workspaceId: binding.workspaceId,
      userId: binding.userId,
      revision: verified!.revision,
      expiresAt: input.now + 600_000,
      returnPath: returnPath === ATTRIBUTION_SETTINGS_PATH ? null : returnPath,
    }),
  );
}

export async function beginGitHubAttribution(
  store: Db,
  binding: AttributionBinding,
  input: BeginInput,
) {
  return store.transaction((q) => beginGitHubAttributionSteps(q, binding, input));
}

type ConsumeInput = { stateHash: string; browserHash: string; now: number };

export function* consumeGitHubAttributionRequestSteps(
  q: Q,
  binding: AttributionBinding,
  input: ConsumeInput,
) {
  const { githubAttributionRequest: r } = q.t;
  yield* requireAttributionSessionSteps(q, binding, input.now);
  const pending = yield* q.one(
    q.orm
      .delete(r)
      .where(
        and(
          eq(r.stateHash, input.stateHash),
          eq(r.browserHash, input.browserHash),
          eq(r.sessionHash, binding.sessionHash),
          eq(r.workspaceId, binding.workspaceId),
          eq(r.userId, binding.userId),
          gt(r.expiresAt, input.now),
        ),
      )
      .returning({ revision: r.revision, returnPath: r.returnPath }),
  );
  if (!pending) throw new Error("GitHub identity request is invalid or expired.");
  return { revision: pending.revision, returnPath: attributionReturnPath(pending.returnPath) };
}

/** Uses up one pending link and says where its callback returns. */
export async function consumeGitHubAttributionRequest(
  store: Db,
  binding: AttributionBinding,
  input: ConsumeInput,
): Promise<{ revision: number; returnPath: string }> {
  return store.transaction((q) => consumeGitHubAttributionRequestSteps(q, binding, input));
}

export function* saveGitHubAttributionSteps(
  q: Q,
  binding: AttributionBinding,
  identity: VerifiedGitHubAttribution,
  revision: number,
  now: number,
) {
  const { verifiedGithubAttribution: v } = q.t;
  yield* requireAttributionSessionSteps(q, binding, now);
  const updated = yield* q.all(
    q.orm
      .update(v)
      .set({
        githubId: identity.id,
        login: identity.login,
        name: identity.name,
        consentedAt: now,
        revokedAt: null,
        revision: sql`${v.revision}+1`,
      })
      .where(
        and(
          eq(v.workspaceId, binding.workspaceId),
          eq(v.userId, binding.userId),
          eq(v.revision, revision),
        ),
      )
      .returning({ revision: v.revision }),
  );
  if (updated.length !== 1) throw new Error("Attribution consent changed. Start again.");
  yield* auditWorkspaceAccessSteps(q, {
    ...binding,
    action: "github.attribution.consented",
    subject: String(identity.id),
    now,
  });
}

export async function saveGitHubAttribution(
  store: Db,
  binding: AttributionBinding,
  identity: VerifiedGitHubAttribution,
  revision: number,
  now: number,
) {
  return store.transaction((q) => saveGitHubAttributionSteps(q, binding, identity, revision, now));
}

export function* revokeGitHubAttributionSteps(q: Q, binding: AttributionBinding, now: number) {
  const { verifiedGithubAttribution: v, githubAttributionRequest: r } = q.t;
  yield* requireAttributionSessionSteps(q, binding, now);
  yield* q.exec(
    q.orm
      .insert(v)
      .values({
        workspaceId: binding.workspaceId,
        userId: binding.userId,
        revision: 1,
        revokedAt: now,
      })
      .onConflictDoUpdate({
        target: [v.workspaceId, v.userId],
        set: {
          revision: sql`${v.revision}+1`,
          revokedAt: sql`excluded.revoked_at`,
          consentedAt: null,
        },
      }),
  );
  yield* q.exec(
    q.orm
      .delete(r)
      .where(and(eq(r.workspaceId, binding.workspaceId), eq(r.userId, binding.userId))),
  );
  yield* auditWorkspaceAccessSteps(q, {
    ...binding,
    action: "github.attribution.revoked",
    subject: binding.userId,
    now,
  });
}

export async function revokeGitHubAttribution(store: Db, binding: AttributionBinding, now: number) {
  return store.transaction((q) => revokeGitHubAttributionSteps(q, binding, now));
}

export function* githubAttributionSteps(q: Q, workspaceId: string, userId: string) {
  const member = yield* workspaceMemberSteps(q, workspaceId, userId);
  if (!workspaceMemberUsable(member)) return null;
  const { verifiedGithubAttribution: v } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ id: v.githubId, login: v.login, name: v.name })
      .from(v)
      .where(
        and(
          eq(v.workspaceId, workspaceId),
          eq(v.userId, userId),
          isNotNull(v.consentedAt),
          isNull(v.revokedAt),
        ),
      ),
  );
  if (!row) return null;
  const found = row as Omit<VerifiedGitHubAttribution, "email">;
  return { ...found, email: `${found.id}+${found.login}@users.noreply.github.com` };
}

export async function githubAttribution(
  store: Db,
  workspaceId: string,
  userId: string,
): Promise<VerifiedGitHubAttribution | null> {
  return store.run((q) => githubAttributionSteps(q, workspaceId, userId));
}

const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;

/**
 * The GitHub account a person signed in to Paws with, from the no-reply address the sign-in
 * stored for them. Null for anyone else: a stored address that is not that account's no-reply
 * address is never used, so a private address never reaches a commit.
 */
function signInAttribution(user: {
  githubId: number | null;
  name: string;
  email: string;
}): VerifiedGitHubAttribution | null {
  if (user.githubId === null || !Number.isSafeInteger(user.githubId) || user.githubId <= 0)
    return null;
  const prefix = `${user.githubId}+`;
  const suffix = "@users.noreply.github.com";
  if (!user.email.startsWith(prefix) || !user.email.endsWith(suffix)) return null;
  const login = user.email.slice(prefix.length, -suffix.length);
  if (!GITHUB_LOGIN.test(login)) return null;
  return {
    id: user.githubId,
    login,
    name: user.name.trim() || login,
    email: `${user.githubId}+${login}@users.noreply.github.com`,
  };
}

/**
 * The credit for work started in Paws, which has no Linear delegator: the person who started
 * it. Their linked GitHub account when they linked one, else the account they signed in with.
 * A revoked link gives no credit, and so does a starter who is no longer a usable member.
 */
export function* startedWorkCreditSteps(q: Q, itemId: string) {
  const { workItem, workStart, workspaceUser: user, verifiedGithubAttribution: v } = q.t;
  const started = yield* q.one(
    q.orm
      .select({ workspaceId: workStart.workspaceId, userId: workItem.ownerUserId })
      .from(workStart)
      .innerJoin(workItem, eq(workItem.id, workStart.itemId))
      .where(
        and(
          eq(workStart.itemId, itemId),
          isNotNull(workStart.startedAt),
          isNull(workItem.sessionKey),
        ),
      ),
  );
  if (!started?.userId) return null;
  const { workspaceId, userId } = started;
  const linked = yield* githubAttributionSteps(q, workspaceId, userId);
  if (linked) return linked;
  const link = yield* q.one(
    q.orm
      .select({ revokedAt: v.revokedAt })
      .from(v)
      .where(and(eq(v.workspaceId, workspaceId), eq(v.userId, userId))),
  );
  if (link?.revokedAt != null) return null;
  const member = yield* workspaceMemberSteps(q, workspaceId, userId);
  if (!workspaceMemberUsable(member)) return null;
  const row = yield* q.one(
    q.orm
      .select({ githubId: user.githubId, name: user.name, email: user.email })
      .from(user)
      .where(eq(user.id, userId)),
  );
  return row ? signInAttribution(row) : null;
}

export async function startedWorkCredit(
  store: Db,
  itemId: string,
): Promise<VerifiedGitHubAttribution | null> {
  return store.run((q) => startedWorkCreditSteps(q, itemId));
}

export function* attributionItemScopeSteps(q: Q, itemId: string) {
  const { workItem, linearSession, workspace } = q.t;
  const row = yield* q.one(
    q.orm
      .select({
        workspaceId: workspace.id,
        organizationId: workspace.linearOrganizationId,
        sessionId: linearSession.sessionId,
        teamId: sql<string>`${linearSession.teamId}`,
      })
      .from(workItem)
      .innerJoin(linearSession, eq(linearSession.sessionId, workItem.sessionKey))
      .innerJoin(workspace, eq(workspace.linearOrganizationId, linearSession.organizationId))
      .where(eq(workItem.id, itemId)),
  );
  // The join matches a Linear organization, so the workspace always has one here.
  if (row === undefined || row.organizationId === null) return null;
  return { ...row, organizationId: row.organizationId };
}

export async function attributionItemScope(
  store: Db,
  itemId: string,
): Promise<{
  workspaceId: string;
  organizationId: string;
  sessionId: string;
  teamId: string;
} | null> {
  return store.run((q) => attributionItemScopeSteps(q, itemId));
}

export function* itemWorkspaceGitHubMembersSteps(q: Q, itemId: string) {
  const scope = yield* attributionItemScopeSteps(q, itemId);
  if (!scope) return [];
  const { verifiedGithubAttribution: v, workspaceMember: m } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ id: v.githubId, login: v.login })
      .from(v)
      .innerJoin(m, and(eq(m.workspaceId, v.workspaceId), eq(m.userId, v.userId)))
      .where(
        and(
          eq(v.workspaceId, scope.workspaceId),
          isNotNull(v.consentedAt),
          isNull(v.revokedAt),
          workspaceMemberUsableWhere(m),
        ),
      ),
  );
  return rows.flatMap(({ id, login }) => (id && login ? [{ id, login }] : []));
}

export async function itemWorkspaceGitHubMembers(
  store: Db,
  itemId: string,
): Promise<{ id: number; login: string }[]> {
  return store.run((q) => itemWorkspaceGitHubMembersSteps(q, itemId));
}
