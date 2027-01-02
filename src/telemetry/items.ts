import type { CommittedTransition } from "../db";
import { isAt, OVER, saidOf, type Where, type Work } from "../core";
import type { MonitoringSettings } from "../plugins";
import type { Telemetry } from "./telemetry";

const SCOPES: Record<MonitoringSettings["items"]["scope"], readonly Where[] | null> = {
  all: null,
  final: [...OVER, "retry"],
  failures_and_questions: ["retry", "answer"],
};

/* Invariant: The life of the work, why it waits or how it ended, and its step. */
export function placeOf(name: string, work: Work): Record<string, string> {
  const { state, reason, step } = saidOf(work);
  return {
    [name]: state,
    ...(reason && { [`${name}.reason`]: reason }),
    ...(step && { [`${name}.step`]: step }),
  };
}

export function itemTransitionLogs(telemetry: Telemetry) {
  return (transition: CommittedTransition): void => {
    const settings = telemetry.settings();
    if (!settings.enabled || !settings.items.enabled) return;
    const states = SCOPES[settings.items.scope];
    if (states !== null && !isAt(transition.to, ...states)) return;
    const where = settings.items.includeRepositoryAndRunner;
    telemetry.sendLogs([
      {
        body: "paws.item.transition",
        attributes: {
          "event.name": "paws.item.transition",
          "paws.issue": transition.issue,
          "paws.item_id": transition.itemId,
          ...placeOf("paws.from", transition.from),
          "paws.event": transition.event,
          ...placeOf("paws.to", transition.to),
          "paws.version": transition.version,
          ...(where && transition.repository !== null
            ? { "paws.repository": transition.repository }
            : {}),
          ...(where && transition.runnerId !== null
            ? { "paws.runner_id": transition.runnerId }
            : {}),
        },
      },
    ]);
  };
}
