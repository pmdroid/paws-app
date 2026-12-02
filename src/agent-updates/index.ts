import { agentCatalogPackagesSteps, type AgentCatalog } from "../agent-catalog";
import { ulid } from "../core";
import {
  AUTO_AGENT_UPDATE_ACTOR,
  advanceSettingSteps,
  listRunnersSteps,
  listWorkspaceIdsSteps,
  requestAllRunnerAgentUpdatesSteps,
  type Db,
} from "../db";
import { readAgentUpdateSettings } from "../settings";

export const AGENT_UPDATES_JOB = "agent.updates.tick";
export const AGENT_UPDATES_TICK_MS = 15 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const LAST_DAILY = "agent-updates.last-daily";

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
      const dailyDue = settings.daily && date.getUTCHours() === settings.hourUtc;
      const agents = Object.keys(settings.agents).filter((agent) => settings.agents[agent]);
      if ((!settings.newRunners && !dailyDue) || agents.length === 0) return;

      await catalog.refreshIfDue(signal);
      signal?.throwIfAborted();
      const result = await store.transaction(function* (q) {
        const daily =
          dailyDue &&
          (yield* advanceSettingSteps(q, LAST_DAILY, date.toISOString().slice(0, 10), at));
        let count = 0;
        if (daily || settings.newRunners) {
          for (const workspaceId of yield* listWorkspaceIdsSteps(q)) {
            const runnerIds = daily
              ? undefined
              : (yield* listRunnersSteps(q, workspaceId, at - DAY_MS)).map((runner) => runner.id);
            count += yield* requestAllRunnerAgentUpdatesSteps(q, {
              workspaceId,
              runnerIds,
              agents,
              userId: AUTO_AGENT_UPDATE_ACTOR,
              now: at,
              id: () => ulid(at),
              catalogPackages: agentCatalogPackagesSteps,
            });
          }
        }
        return { count, daily };
      });

      if (result.count)
        journal(
          `agent updates: requested ${result.count} coding agent update${result.count === 1 ? "" : "s"} (${result.daily ? "daily" : "new runners"})`,
        );
    },
  };
}
