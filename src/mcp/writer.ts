import { auditWorkspaceAccessSteps, type Db } from "../db";
import { setWorkDependenciesSteps, type SetWorkDependenciesResult } from "../intake";
import type { RuntimeReadScope } from "./contract";

export interface WorkWriter {
  setDependencies(
    scope: RuntimeReadScope,
    input: { key: string; dependsOn: readonly string[] },
  ): Promise<SetWorkDependenciesResult>;
  refuse(scope: RuntimeReadScope, tool: string, reason: string): Promise<void>;
}

export function createLiveWorkWriter(options: { store: Db; now?: () => number }): WorkWriter {
  const { store } = options;
  const now = options.now ?? Date.now;
  const audit = (scope: RuntimeReadScope, tool: string, outcome: string) => ({
    workspaceId: scope.workspaceId,
    userId: scope.userId,
    action: `mcp.${tool}.${outcome}`,
    subject: scope.grantId,
    now: now(),
  });
  return {
    setDependencies: (scope, input) =>
      store.transaction(function* (q) {
        const result = yield* setWorkDependenciesSteps(q, {
          workspaceId: scope.workspaceId,
          userId: scope.userId,
          repositories: scope.repositories,
          key: input.key,
          dependsOn: input.dependsOn,
        });
        yield* auditWorkspaceAccessSteps(
          q,
          audit(scope, "set_dependencies", result.ok ? "accepted" : result.reason),
        );
        return result;
      }),
    refuse: (scope, tool, reason) =>
      store.run((q) => auditWorkspaceAccessSteps(q, audit(scope, tool, reason))),
  };
}
