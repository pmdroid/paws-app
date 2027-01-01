import { z } from "zod";
import {
  activeLocalRepositorySteps,
  getJobSteps,
  getWorkItemSteps,
  listPullRequestItemsSteps,
  lockWorkspacePluginSwitchesSteps,
  memberRepositoriesSteps,
  outsideOriginSteps,
  personMergeRequiredSteps,
  pluginScopedValuesSteps,
  readSettingSteps,
  savePluginScopedValueSteps,
  visibleSourceIdsSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  workspacePluginOffSteps,
  workspaceSessionIdsSteps,
  workStartsForKeyPrefixSteps,
  type Q,
  type Steps,
} from "../db";
import { isLocalRepository, type RepositoryBinding } from "../core";
import { readPluginSettingsSteps } from "../plugin-settings";
import type { AgentToolPlugin, ReviewExamples } from "../plugins";
import { isWorkspaceAdmin } from "../workspace";
import { collection, type StartSchema, type Collection } from "./http-contracts";

export const PROBE_COLLECT_JOB = "probes.collect";
export type Start = z.infer<typeof StartSchema>;
type Scope = Pick<Start, "workspaceId" | "repository">;
type State = {
  collection?: Collection;
  itemIds?: string[];
  jobId?: number;
  queued?: string;
  error?: string;
  examples?: ReviewExamples;
};
type Snapshot = { revision: number; state: State };
const pluginId = "agent-tool:rule-suggestions";
const storageKey = (input: Scope) => ({
  workspaceId: input.workspaceId,
  pluginId: pluginId + "/collections/v1",
  scope: "repository" as const,
  id: input.repository.toLowerCase(),
});
const legacy = z.object({ jobId: z.int().positive(), collection: collection.optional() });
const importProblem =
  "Could not import saved suggestions. The original remains available for recovery.";

export function* probeCollectionAllowedSteps(q: Q, input: Start): Steps<boolean> {
  const member = yield* workspaceMemberSteps(q, input.workspaceId, input.userId);
  if (!workspaceMemberUsable(member) || !isWorkspaceAdmin(member.role)) return false;
  if (isLocalRepository(input.repository))
    return !!(yield* activeLocalRepositorySteps(q, input.workspaceId, input.repository));
  const repositories = yield* memberRepositoriesSteps(q, input.workspaceId, input.userId);
  return repositories.some((name) => name.toLowerCase() === input.repository.toLowerCase());
}
export function* configuredSteps(q: Q, workspaceId: string, plugin: AgentToolPlugin | null) {
  if (
    !plugin?.ruleSuggestions ||
    plugin.definition.name !== "rule-suggestions" ||
    (yield* workspacePluginOffSteps(q, workspaceId, pluginId))
  )
    return null;
  const saved = yield* readPluginSettingsSteps(q, { workspaceId, definition: plugin.definition });
  return saved.revision && saved.values.enabled === true ? plugin.ruleSuggestions : null;
}

export function* visibleSteps(q: Q, actor: Start, clientId: string, ids: readonly string[]) {
  if (!ids.length) return new Set<string>();
  const keys = yield* workspaceSessionIdsSteps(q, actor.workspaceId, actor.userId, clientId);
  return yield* visibleSourceIdsSteps(q, ids, keys);
}

/* Security: The work items behind these pull requests whose merge needs a person. Rule work built from what people wrote there keeps that. */
export function* outsidePullItemsSteps(
  q: Q,
  repository: RepositoryBinding,
  pullNumbers: readonly number[],
): Steps<Map<number, string[]>> {
  const outside = new Map<number, string[]>();
  const opened = yield* listPullRequestItemsSteps(q, repository, pullNumbers);
  for (const { itemId, pullNumber } of opened) {
    const item = yield* getWorkItemSteps(q, itemId);
    if (
      item &&
      (yield* outsideOriginSteps(q, itemId)) === null &&
      !(yield* personMergeRequiredSteps(q, item))
    )
      continue;
    outside.set(pullNumber, [...(outside.get(pullNumber) ?? []), itemId]);
  }
  return outside;
}

export function* saveSteps(q: Q, scope: Scope, row: Snapshot) {
  const revision = yield* savePluginScopedValueSteps(q, {
    ...storageKey(scope),
    expectedRevision: row.revision,
    values: row.state,
  });
  if (!revision) throw new Error("Saved suggestions changed. Reload to try again.");
  row.revision = revision;
}

function* migrationSteps(q: Q, scope: Scope, raw: string): Steps<State> {
  const failed = { error: importProblem };
  if (Buffer.byteLength(raw) > 1024 * 1024)
    return { error: "Saved collection is too large to import. Original retained." };
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return failed;
  }
  const parsed = legacy.safeParse(value);
  if (!parsed.success) return failed;
  const { collection: old, jobId } = parsed.data;
  const job = yield* getJobSteps(q, jobId);
  const error =
    job?.status === "pending" || job?.status === "running"
      ? "An earlier collection was interrupted. Collect again."
      : undefined;
  if (!old) return { error };
  if (
    !/^[\w-]{1,100}$/.test(old.id) ||
    !old.main ||
    new Set(old.candidates.map((c) => c.id)).size !== old.candidates.length
  )
    return failed;
  const prefix = "probes:" + old.id + ":";
  const starts = (yield* workStartsForKeyPrefixSteps(q, scope.workspaceId, prefix))
    .filter(
      (r) =>
        r.idempotencyKey.startsWith(prefix) &&
        r.repository?.toLowerCase() === scope.repository.toLowerCase(),
    )
    .sort((a, b) => b.proposedAt - a.proposedAt);
  const itemIds: string[] = [];
  for (const candidate of old.candidates)
    for (const source of candidate.sources) {
      if (source.kind !== "closeout_finding") continue;
      const task = /^closeout:([^/]+)\//.exec(source.url)?.[1];
      if (!task) return failed;
      itemIds.push(task);
    }
  return {
    collection: {
      ...old,
      revision: 1,
      itemId: starts[0]?.itemId,
      collectedAt: job?.status === "done" ? (job.finishedAt ?? undefined) : undefined,
    },
    itemIds,
    error,
  };
}

// Invariant: Import only on the first authorized visit. The original setting remains a recovery copy.
export function* snapshotSteps(q: Q, scope: Scope): Steps<Snapshot> {
  yield* lockWorkspacePluginSwitchesSteps(q, scope.workspaceId);
  const key = storageKey(scope);
  const [row] = yield* pluginScopedValuesSteps(q, key, [key.id]);
  if (row) return { revision: row.revision, state: row.values as State };
  const raw = yield* readSettingSteps(
    q,
    JSON.stringify([PROBE_COLLECT_JOB, key.workspaceId, key.id]),
  );
  if (raw === null) return { revision: 0, state: {} };
  const result = { revision: 0, state: yield* migrationSteps(q, scope, raw) };
  yield* saveSteps(q, scope, result);
  return result;
}
