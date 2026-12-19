import { and, desc, eq } from "drizzle-orm";
import { type Db, type Q, type Steps } from "./db";
import { readSettingSteps } from "./settings";

type HootReceipt = {
  organizationId: string;
  teamId: string;
  projectId: string;
  ownerId: string;
  payloadDigest: string;
};

const key = (issueId: string) => `hoot.issue:${issueId}`;

/** Keep only the approved sponsor and a digest, not a second copy of the issue. */
export function reserveHootIssue(
  store: Db,
  issueId: string,
  receipt: HootReceipt,
): Promise<boolean> {
  const value = JSON.stringify(receipt);
  return store.transaction(function* (q) {
    const { setting } = q.t;
    yield* q.exec(
      q.orm
        .insert(setting)
        .values({ key: key(issueId), value, updatedAt: Date.now() })
        .onConflictDoNothing(),
    );
    return (yield* readSettingSteps(q, key(issueId))) === value;
  });
}

export function* hootIssueOwnerSteps(
  q: Q,
  scope: Pick<HootReceipt, "organizationId" | "teamId"> & {
    id: string;
    projectId: string | null;
  },
): Steps<string | null> {
  if (!scope.projectId) return null;
  const value = yield* readSettingSteps(q, key(scope.id));
  if (!value) return null;
  const receipt = JSON.parse(value) as HootReceipt;
  return receipt.organizationId === scope.organizationId &&
    receipt.teamId === scope.teamId &&
    receipt.projectId === scope.projectId
    ? receipt.ownerId
    : null;
}

/** Minimal Hoot projection, scoped to the live issue's verified Linear installation. */
export async function hootItemState(
  store: Db,
  scope: { organizationId: string; teamId: string; projectId: string; id: string },
) {
  return store.run(function* (q) {
    const { linearSession, workItem } = q.t;
    const row = yield* q.one(
      q.orm
        .select({ state: workItem.state })
        .from(workItem)
        .innerJoin(linearSession, eq(linearSession.sessionId, workItem.sessionKey))
        .where(
          and(
            eq(workItem.linearIssueId, scope.id),
            eq(workItem.linearProjectId, scope.projectId),
            eq(linearSession.organizationId, scope.organizationId),
            eq(linearSession.teamId, scope.teamId),
          ),
        )
        .orderBy(desc(workItem.createdAt), desc(workItem.id))
        .limit(1),
    );
    return row?.state ?? null;
  });
}
