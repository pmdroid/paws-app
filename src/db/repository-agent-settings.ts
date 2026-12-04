import { and, eq, isNotNull } from "drizzle-orm";
import type { Q, Steps } from "./db";
import type { repositoryAgentSetting } from "./schema-pg/github";

export type RepositoryAgentSettings = Omit<
  typeof repositoryAgentSetting.$inferSelect,
  "workspaceId" | "repository"
>;

export function* repositoryReviewerProfilesSteps(q: Q, workspaceId: string) {
  const t = q.t.repositoryAgentSetting;
  return yield* q.all(
    q.orm
      .selectDistinct({ reviewer: t.reviewer })
      .from(t)
      .where(and(eq(t.workspaceId, workspaceId), isNotNull(t.reviewer))),
  );
}

export function* repositoryAgentSettingsSteps(
  q: Q,
  workspaceId: string,
  repository: string,
): Steps<RepositoryAgentSettings | null> {
  const t = q.t.repositoryAgentSetting;
  return (
    (yield* q.one(
      q.orm
        .select({
          allowedAgents: t.allowedAgents,
          allowedModels: t.allowedModels,
          maxEffort: t.maxEffort,
          reviewer: t.reviewer,
        })
        .from(t)
        .where(and(eq(t.workspaceId, workspaceId), eq(t.repository, repository.toLowerCase()))),
    )) ?? null
  );
}

export function* saveRepositoryAgentSettingsSteps(
  q: Q,
  workspaceId: string,
  repository: string,
  settings: Partial<RepositoryAgentSettings>,
): Steps<void> {
  const t = q.t.repositoryAgentSetting;
  yield* q.exec(
    q.orm
      .insert(t)
      .values({ workspaceId, repository: repository.toLowerCase(), ...settings })
      .onConflictDoUpdate({ target: [t.workspaceId, t.repository], set: settings }),
  );
}
