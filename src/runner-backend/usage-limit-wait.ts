import type { RunAgentOptions } from "../acp";
import { TurnAway, usageLimitNotice, type PausedTurn } from "../core";
import { agentLabel, endUsagePause, startUsagePause, usagePauseSteps, type Db } from "../db";
import { UsageLimitPause } from "../executions";
import { profileKey, type FailoverState, type UsageLimitWait } from "./failover";

/* Invariant: What the job keeps while the next turn waits. `resumeAt` is null when it waits for a runner, not a limit. */
export type WorkPause<Placement> = {
  call: string;
  agent: string;
  resumeAt: number | null;
  placement: Placement;
  failover: FailoverState;
  kept: Record<string, unknown>;
};

export function usageLimitWait<Placement>(
  options: { store: Db; now: () => number; mono: () => number; lookMs: number },
  work: {
    itemId: string;
    runId: string | undefined;
    call: string;
    /* Invariant: What the last try asked for. */
    asked(): Placement;
    ready(placement: Placement): Promise<boolean>;
    kept(): Record<string, unknown>;
  },
  input: RunAgentOptions,
): UsageLimitWait & { look(paused: PausedTurn): Promise<void> } {
  const { store, now, mono, lookMs } = options;
  const { itemId, runId } = work;
  const say = (text: string) => input.onEvent?.({ type: "progress", text, visible: true });
  /* Invariant: Returns once the work can go on. Nobody waits here, so until then the job looks again later. */
  async function wait(
    turn: PausedTurn,
    told: boolean,
    profileChanged: () => Promise<boolean>,
  ): Promise<void> {
    const { agent, resumeAt, placement } = turn.kept as WorkPause<Placement>;
    const pause = resumeAt === null ? null : await store.run((q) => usagePauseSteps(q, turn.run));
    const over = resumeAt !== null && (!pause || now() >= pause.resumeAt);
    const changed = await profileChanged();
    if (pause && !over && !changed && !told)
      await say(usageLimitNotice(agentLabel(store, agent), pause.resetsAt ?? pause.resumeAt));
    const ready = !over && !changed && (told || pause !== null) && (await work.ready(placement));
    if (!over && !changed && !ready)
      throw new TurnAway(turn, Math.min(now() + lookMs, pause?.resumeAt ?? Infinity));
    if (!pause) return;
    await endUsagePause(store, turn.run, mono(), now());
    input.signal?.throwIfAborted();
    if (changed) await say("Continuing: Paws is trying the updated agent settings.");
    else if (ready || (told && now() >= (pause.resetsAt ?? pause.resumeAt)))
      await say(`Continuing: ${agentName(agentLabel(store, agent))} is available again.`);
  }
  return {
    now,
    async pause(limit, profileChanged, failover) {
      if (!runId) throw limit;
      const usage = limit instanceof UsageLimitPause ? limit : null;
      if (usage)
        await startUsagePause(
          store,
          {
            ...{ runId, itemId, agent: usage.agent, runnerId: usage.runnerId },
            ...{ resetsAt: usage.resetsAt, resumeAt: usage.resumeAt, pausedAt: now() },
          },
          mono(),
        );
      const kept: WorkPause<Placement> = {
        ...{ call: work.call, placement: work.asked(), failover: failover!, kept: work.kept() },
        ...{ agent: usage?.agent ?? "", resumeAt: usage?.resumeAt ?? null },
      };
      await wait({ run: runId, kept }, false, profileChanged ?? (async () => false));
    },
    look: (paused) =>
      wait(paused, true, async () => {
        const { failover } = paused.kept as WorkPause<Placement>;
        return (
          input.resolveProfile !== undefined &&
          profileKey(await input.resolveProfile()) !== failover.policyKey
        );
      }),
  };
}

export function agentName(agent: string): string {
  return agent.charAt(0).toUpperCase() + agent.slice(1);
}
