import { setTimeout as delay } from "node:timers/promises";
import type { RunAgentOptions } from "../acp";
import { usageLimitNotice } from "../core";
import { agentLabel, endUsagePause, startUsagePause, usagePauseSteps, type Db } from "../db";
import type { UsageLimitWait } from "./failover";

export function usageLimitWait(
  options: { store: Db; now: () => number; mono: () => number; interval: number },
  target: () =>
    | { itemId: string; runId: string }
    | null
    | Promise<{ itemId: string; runId: string } | null>,
  input: RunAgentOptions,
): UsageLimitWait {
  const { store, now, mono, interval } = options;
  let shown: string | null = null;
  return {
    now,
    label: (agent) => agentLabel(store, agent),
    async pause(limit, profilesChanged) {
      const run = await target();
      if (!run) throw limit;
      const { itemId, runId } = run;
      const label = await agentLabel(store, limit.agent);
      await startUsagePause(
        store,
        {
          runId,
          itemId,
          agent: limit.agent,
          runnerId: limit.runnerId,
          resetsAt: limit.resetsAt,
          resumeAt: limit.resumeAt,
          pausedAt: now(),
        },
        mono(),
      );
      let changed = false;
      let free = false;
      try {
        for (;;) {
          const pause = await store.run((q) => usagePauseSteps(q, runId));
          const wait = (pause?.resumeAt ?? 0) - now();
          free = !pause || now() >= (pause.resetsAt ?? pause.resumeAt);
          changed = (await profilesChanged?.()) ?? false;
          if (!pause || wait <= 0 || changed) break;
          const notice = usageLimitNotice(label, pause.resetsAt ?? pause.resumeAt);
          if (notice !== shown) {
            shown = notice;
            await input.onEvent?.({ type: "progress", text: notice, visible: true });
          }
          free = Boolean((await limit.readyRunners?.())?.length);
          if (free) break;
          await delay(Math.min(wait, interval * 20), undefined, { signal: input.signal });
        }
      } finally {
        await endUsagePause(store, runId, mono(), now());
      }
      input.signal?.throwIfAborted();
      if (!changed && (shown === null || !free)) return;
      shown = null;
      await input.onEvent?.({
        type: "progress",
        text: changed
          ? "Continuing: Paws is trying the updated agent settings."
          : `Continuing: ${agentName(label)} is available again.`,
        visible: true,
      });
    },
  };
}

export function agentName(agent: string): string {
  return agent.charAt(0).toUpperCase() + agent.slice(1);
}
