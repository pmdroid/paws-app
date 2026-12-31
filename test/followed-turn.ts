import { setTimeout as delay } from "node:timers/promises";
import type { RunAgentOptions, RunAgentResult } from "../src/acp";
import { TurnAway } from "../src/core";

type Agents = {
  forItem(
    ...args: Parameters<
      ReturnType<typeof import("../src/runner-backend").createRemoteAgentRunner>["forItem"]
    >
  ): (input: RunAgentOptions) => Promise<RunAgentResult>;
  cancelItem(itemId: string): Promise<void>;
};

/* Why: The job of the item looks at the turn of its agent again and again. Here the calls stand for that job. */
export function followTurn(agents: Agents, ...[itemId, onDispatch]: Parameters<Agents["forItem"]>) {
  const look = agents.forItem(itemId, onDispatch);
  return async (input: RunAgentOptions): Promise<RunAgentResult> => {
    let follows = input.follows;
    for (;;) {
      try {
        return await look({ ...input, ...(follows ? { follows } : {}) });
      } catch (error) {
        if (!(error instanceof TurnAway)) throw error;
        follows = JSON.parse(JSON.stringify(error.turn)) as typeof error.turn;
      }
      await delay(5);
      if (!input.signal?.aborted) continue;
      if ((input.signal.reason as Error | undefined)?.name !== "PawsShutdown")
        await agents.cancelItem(itemId);
      input.signal.throwIfAborted();
    }
  };
}
