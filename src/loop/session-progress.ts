import type { SessionPlanStep } from "../core";
import {
  saveSessionProgressSteps,
  sessionFenceGenerationSteps,
  sessionProgressRowSteps,
  type Db,
  type Q,
  type Steps,
} from "../db";

export type LinearSessionProgress = Awaited<ReturnType<typeof createLinearSessionProgress>>;

/* Invariant: The list that the agent made for itself. A place outside shows it beside the steps of its status. */
export async function createLinearSessionProgress(
  store: Db,
  sessionId: string,
  identifier: string,
) {
  const generation = await store.run((q) => sessionFenceGenerationSteps(q, sessionId));
  const owner = { sessionId, generation, identifier };
  const plan = function* (q: Q, agentSteps: readonly SessionPlanStep[]): Steps<void> {
    yield* saveSessionProgressSteps(q, owner, { agentSteps });
  };
  return {
    steps: { plan },
    plan: (agentSteps: readonly SessionPlanStep[]) => store.transaction((q) => plan(q, agentSteps)),
    complete: () =>
      store.transaction(function* (q) {
        const saved = yield* sessionProgressRowSteps(q, owner);
        if (!saved?.agentSteps?.length) return;
        yield* plan(
          q,
          saved.agentSteps.map((step) =>
            step.status === "canceled" ? step : { ...step, status: "completed" },
          ),
        );
      }),
  };
}
