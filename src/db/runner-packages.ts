import { and, asc, eq, gte, isNull } from "drizzle-orm";
import type { Q } from "./db";

export type RunnerPackageReport = {
  name: string;
  state: "installed" | "failed";
  version: string | null;
  error: string | null;
};

export const RUNNER_PACKAGE_REQUEST_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

export function* runnerPackageRequestSteps(q: Q, runnerId: string, at: number) {
  const { runner, runnerPackageList: list, vmHost, issueVm } = q.t;
  const row = yield* q.one(
    q.orm
      .select({ packages: list.packages })
      .from(runner)
      .leftJoin(list, eq(list.runnerId, runner.id))
      .leftJoin(vmHost, eq(vmHost.runnerId, runner.id))
      .where(
        and(
          eq(runner.id, runnerId),
          eq(runner.status, "active"),
          eq(runner.isolation, "none"),
          isNull(vmHost.runnerId),
        ),
      ),
  );
  if (!row) return undefined;
  const vm = yield* q.one(
    q.orm.select({ id: issueVm.id }).from(issueVm).where(eq(issueVm.runnerId, runnerId)).limit(1),
  );
  if (vm) return undefined;
  return {
    packages: row.packages,
    repositories: yield* runnerRecentRepositoriesSteps(
      q,
      runnerId,
      at - RUNNER_PACKAGE_REQUEST_WINDOW_MS,
    ),
  };
}

export function* recordRunnerPackageStatesSteps(
  q: Q,
  runnerId: string,
  reports: readonly RunnerPackageReport[],
  at: number,
) {
  const { runnerPackageState: state } = q.t;
  yield* q.exec(q.orm.delete(state).where(eq(state.runnerId, runnerId)));
  const unique = new Map(reports.map((report) => [report.name, report]));
  if (unique.size === 0) return;
  yield* q.exec(
    q.orm
      .insert(state)
      .values([...unique.values()].map((report) => ({ ...report, runnerId, reportedAt: at }))),
  );
}

export function* runnerPackagesSteps(q: Q, workspaceId: string, runnerId: string) {
  const { runner, runnerPackageList: list, runnerPackageState: state } = q.t;
  const found = yield* q.one(
    q.orm
      .select({
        id: runner.id,
        packages: list.packages,
        updatedBy: list.updatedBy,
        updatedAt: list.updatedAt,
      })
      .from(runner)
      .leftJoin(list, eq(list.runnerId, runner.id))
      .where(and(eq(runner.id, runnerId), eq(runner.workspaceId, workspaceId))),
  );
  if (!found) return null;
  const states = yield* q.all(
    q.orm
      .select({
        name: state.name,
        state: state.state,
        version: state.version,
        error: state.error,
        reportedAt: state.reportedAt,
      })
      .from(state)
      .where(eq(state.runnerId, runnerId))
      .orderBy(asc(state.name)),
  );
  return {
    packages: found.packages ?? [],
    updatedBy: found.updatedBy ?? null,
    updatedAt: found.updatedAt ?? null,
    states,
  };
}

export function* setRunnerPackageListSteps(
  q: Q,
  input: {
    workspaceId: string;
    runnerId: string;
    packages: string[];
    userId: string | null;
    now: number;
  },
) {
  const { runner, runnerPackageList: list } = q.t;
  const found = yield* q.one(
    q.orm
      .select({ id: runner.id })
      .from(runner)
      .where(and(eq(runner.id, input.runnerId), eq(runner.workspaceId, input.workspaceId)))
      .for("update"),
  );
  if (!found) return false;
  const set = { packages: input.packages, updatedBy: input.userId, updatedAt: input.now };
  yield* q.exec(
    q.orm
      .insert(list)
      .values({ runnerId: input.runnerId, ...set })
      .onConflictDoUpdate({ target: list.runnerId, set }),
  );
  return true;
}

export function* runnerRecentRepositoriesSteps(q: Q, runnerId: string, since: number) {
  const { runnerExecutionUsage: usage, workItemRepository: repository } = q.t;
  const rows = yield* q.all(
    q.orm
      .selectDistinct({ owner: repository.owner, repo: repository.repo })
      .from(usage)
      .innerJoin(repository, eq(repository.itemId, usage.itemId))
      .where(and(eq(usage.runnerId, runnerId), gte(usage.startedAt, since)))
      .orderBy(asc(repository.owner), asc(repository.repo)),
  );
  return rows.map((row) => `${row.owner}/${row.repo}`);
}
