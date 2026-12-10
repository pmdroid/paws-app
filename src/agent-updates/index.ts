import { agentCatalogPackagesSteps, type AgentCatalog } from "../agent-catalog";
import { ulid } from "../core";
import {
  AUTO_AGENT_UPDATE_ACTOR,
  advanceSettingSteps,
  agentCatalogSummarySteps,
  listRunnersSteps,
  listWorkspaceIdsSteps,
  pendingRunnerAgentUpdatesSteps,
  readSettingSteps,
  requestAllRunnerAgentUpdatesSteps,
  updateSettingSteps,
  type Db,
  type Q,
} from "../db";
import { readAgentUpdateSettings } from "../settings";

export const AGENT_UPDATES_JOB = "agent.updates.tick";
export const AGENT_UPDATES_TICK_MS = 15 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const LAST_DAILY = "agent-updates.last-daily";
const OFFERED = "agent-updates.offered";
const STALLED = "agent-updates.stalled";

function* swapSettingSteps<T>(q: Q, key: string, value: T, at: number) {
  const stored = yield* readSettingSteps(q, key);
  const next = JSON.stringify(value);
  if (stored !== next) yield* updateSettingSteps(q, key, () => next, at);
  return stored === null ? null : (JSON.parse(stored) as T);
}

export function createAgentUpdates({
  store,
  catalog,
  journal,
  now = Date.now,
}: {
  store: Db;
  catalog: AgentCatalog;
  journal: (line: string) => void;
  now?: () => number;
}) {
  return {
    async tick(signal?: AbortSignal): Promise<void> {
      const settings = await readAgentUpdateSettings(store);
      const at = now();
      const date = new Date(at);
      const agents = Object.keys(settings.agents).filter((agent) => settings.agents[agent]);
      const enabled = (settings.newRunners || settings.daily) && agents.length > 0;
      const dailyDue = enabled && settings.daily && date.getUTCHours() === settings.hourUtc;

      if (enabled) {
        await catalog.refreshIfDue(signal);
        signal?.throwIfAborted();
      }
      const result = await store.transaction(function* (q) {
        const stalled = (yield* pendingRunnerAgentUpdatesSteps(q, at)).filter(
          (update) => update.stalled,
        );
        const seen = new Set(
          (yield* swapSettingSteps(
            q,
            STALLED,
            stalled.map((update) => update.id),
            at,
          )) ?? [],
        );
        const offered: Record<string, string> = {};
        for (const entry of yield* agentCatalogSummarySteps(q))
          if (entry.offered) offered[entry.agent] = entry.offered;
        const previous = enabled ? ((yield* swapSettingSteps(q, OFFERED, offered, at)) ?? {}) : {};
        const fresh = agents.filter(
          (agent) =>
            previous[agent] &&
            offered[agent] &&
            Bun.semver.order(offered[agent], previous[agent]) > 0,
        );
        const daily =
          dailyDue &&
          (yield* advanceSettingSteps(q, LAST_DAILY, date.toISOString().slice(0, 10), at));
        const counts = { daily: 0, "new version": 0, "new runners": 0 };
        if (enabled)
          for (const workspaceId of yield* listWorkspaceIdsSteps(q)) {
            const request = (runnerIds: string[] | undefined, only: string[]) =>
              requestAllRunnerAgentUpdatesSteps(q, {
                workspaceId,
                runnerIds,
                agents: only,
                userId: AUTO_AGENT_UPDATE_ACTOR,
                now: at,
                id: () => ulid(at),
                catalogPackages: agentCatalogPackagesSteps,
              });
            if (daily) counts.daily += yield* request(undefined, agents);
            if (!daily && fresh.length) counts["new version"] += yield* request(undefined, fresh);
            if (!daily && settings.newRunners)
              counts["new runners"] += yield* request(
                (yield* listRunnersSteps(q, workspaceId, at - DAY_MS)).map((runner) => runner.id),
                agents,
              );
          }
        return { counts, stalled: stalled.filter((update) => !seen.has(update.id)) };
      });

      for (const update of result.stalled)
        journal(
          `agent update stalled runner=${update.runner} agent=${update.agent} version=${update.version}`,
        );
      for (const [reason, count] of Object.entries(result.counts))
        if (count)
          journal(
            `agent updates: requested ${count} coding agent update${count === 1 ? "" : "s"} (${reason})`,
          );
    },
  };
}
