import { and, eq, like } from "drizzle-orm";
import { repositoryIdOf } from "../core";
import type { Q } from "./db";
import { getWorkItemRepositorySteps } from "./repositories";
import { itemOwnerScopeRowSteps } from "./runner-eligibility";

export function* workScopeSteps(q: Q, itemId: string) {
  const workspaceId = (yield* itemOwnerScopeRowSteps(q, itemId))?.workspaceId;
  const binding = yield* getWorkItemRepositorySteps(q, itemId);
  return workspaceId && binding
    ? { workspaceId, repository: repositoryIdOf(binding).toLowerCase() }
    : null;
}

export function* linkCommitSteps(
  q: Q,
  itemId: string,
  sha: string,
  kind: "candidate" | "merged",
  at: number,
) {
  const scope = yield* workScopeSteps(q, itemId);
  if (scope)
    yield* q.exec(
      q.orm
        .insert(q.t.workCommit)
        .values({ ...scope, itemId, sha: sha.toLowerCase(), kind, at })
        .onConflictDoNothing(),
    );
}

export function* workForCommitSteps(
  q: Q,
  { workspaceId, repository, commit }: { workspaceId: string; repository: string; commit: string },
) {
  if (!/^[a-f0-9]{7,64}$/i.test(commit)) return [];
  const t = q.t.workCommit;
  const rows = yield* q.all(
    q.orm
      .selectDistinct({ itemId: t.itemId })
      .from(t)
      .where(
        and(
          eq(t.workspaceId, workspaceId),
          eq(t.repository, repository.toLowerCase()),
          like(t.sha, commit.toLowerCase() + "%"),
        ),
      )
      .orderBy(t.itemId),
  );
  return rows.map((row) => row.itemId);
}
