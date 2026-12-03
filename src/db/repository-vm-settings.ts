import { and, eq, inArray } from "drizzle-orm";
import type { Q, Steps } from "./db";

export type RepositoryVmSettingFields = {
  maxCpus: number | null;
  maxMemoryGb: number | null;
  pinnedCpus: number | null;
  pinnedMemoryGb: number | null;
};

export type RepositoryVmSetting = RepositoryVmSettingFields & {
  repository: string;
  updatedAt: number;
  updatedBy: string | null;
};

export function* repositoryVmSettingsSteps(
  q: Q,
  workspaceId: string,
  repositories: readonly string[],
): Steps<RepositoryVmSetting[]> {
  if (repositories.length === 0) return [];
  const t = q.t.repositoryVmSetting;
  return yield* q.all(
    q.orm
      .select({
        repository: t.repository,
        maxCpus: t.maxCpus,
        maxMemoryGb: t.maxMemoryGb,
        pinnedCpus: t.pinnedCpus,
        pinnedMemoryGb: t.pinnedMemoryGb,
        updatedAt: t.updatedAt,
        updatedBy: t.updatedBy,
      })
      .from(t)
      .where(
        and(
          eq(t.workspaceId, workspaceId),
          inArray(
            t.repository,
            repositories.map((repository) => repository.toLowerCase()),
          ),
        ),
      )
      .orderBy(t.repository),
  );
}

export function* changeRepositoryVmSettingSteps(
  q: Q,
  input: {
    workspaceId: string;
    repository: string;
    now: number;
    updatedBy: string | null;
    change: (saved: RepositoryVmSettingFields) => RepositoryVmSettingFields | string;
  },
): Steps<RepositoryVmSettingFields> {
  const t = q.t.repositoryVmSetting;
  const key = { workspaceId: input.workspaceId, repository: input.repository.toLowerCase() };
  const where = and(eq(t.workspaceId, key.workspaceId), eq(t.repository, key.repository));
  const stamp = { updatedAt: input.now, updatedBy: input.updatedBy };
  yield* q.exec(
    q.orm
      .insert(t)
      .values({ ...key, ...stamp })
      .onConflictDoNothing(),
  );
  const saved = yield* q.one(
    q.orm
      .select({
        maxCpus: t.maxCpus,
        maxMemoryGb: t.maxMemoryGb,
        pinnedCpus: t.pinnedCpus,
        pinnedMemoryGb: t.pinnedMemoryGb,
      })
      .from(t)
      .where(where)
      .for("update"),
  );
  const next = input.change(saved!);
  if (typeof next === "string") throw new RangeError(next);
  yield* q.exec(
    q.orm
      .update(t)
      .set({ ...next, ...stamp })
      .where(where),
  );
  return next;
}

export function* clearRepositoryVmSettingSteps(
  q: Q,
  workspaceId: string,
  repository: string,
): Steps<void> {
  const t = q.t.repositoryVmSetting;
  yield* q.exec(
    q.orm
      .delete(t)
      .where(and(eq(t.workspaceId, workspaceId), eq(t.repository, repository.toLowerCase()))),
  );
}

export type RepositoryRuleMode = "shadow" | "enforce";

export function* repositoryRuleModesSteps(
  q: Q,
  workspaceId: string,
): Steps<Map<string, RepositoryRuleMode>> {
  const t = q.t.repositoryRuleSetting;
  const rows = yield* q.all(
    q.orm
      .select({ repository: t.repository, mode: t.mode })
      .from(t)
      .where(eq(t.workspaceId, workspaceId)),
  );
  return new Map(rows.map((row) => [row.repository, row.mode as RepositoryRuleMode]));
}

export function* setRepositoryRuleModeSteps(
  q: Q,
  input: {
    workspaceId: string;
    repository: string;
    mode: RepositoryRuleMode;
    now: number;
    updatedBy: string | null;
  },
): Steps<void> {
  const t = q.t.repositoryRuleSetting;
  const fields = { mode: input.mode, updatedAt: input.now, updatedBy: input.updatedBy };
  yield* q.exec(
    q.orm
      .insert(t)
      .values({
        workspaceId: input.workspaceId,
        repository: input.repository.toLowerCase(),
        ...fields,
      })
      .onConflictDoUpdate({ target: [t.workspaceId, t.repository], set: fields }),
  );
}
