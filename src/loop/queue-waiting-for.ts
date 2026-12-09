import {
  noRunnerOffersLine,
  quotaCooldownLine,
  usageLimitLine,
  type ItemRunnerVerdicts,
  type QueueWaitingFor,
} from "../db";

export function queueWaitingFor(
  verdicts: ItemRunnerVerdicts | null,
  open: boolean,
  slots: string,
): QueueWaitingFor {
  if (open) return { kind: "slots", text: slots };
  if (!verdicts) return { kind: "runner", text: "Waiting for placement scope to become available" };
  if (verdicts.waitingForMoreMemory) return { kind: "runner", text: verdicts.waitingForMoreMemory };
  if (verdicts.runnerHold) return { kind: "runner", text: verdicts.runnerHold.text };
  const subject = verdicts.repository ?? "this item";
  if (!verdicts.runners.length)
    return {
      kind: "runner",
      text: `No runner can take ${subject}: no paired runners available to its owner`,
    };
  if (
    verdicts.runners.some(
      (runner) => runner.rejection === null || runner.code === "no_free_capacity",
    )
  )
    return { kind: "slots", text: slots };
  if (quotaCooldownLine(verdicts)) {
    const until = verdicts.runners
      .flatMap((runner) => (runner.cooldown?.until != null ? [runner.cooldown.until] : []))
      .sort((a, b) => a - b)[0];
    return {
      kind: "quota",
      agent: verdicts.agent,
      text: usageLimitLine(verdicts.agent, null),
      ...(until === undefined ? {} : { until }),
    };
  }
  const unoffered = noRunnerOffersLine(verdicts);
  if (unoffered) return { kind: "runner", text: unoffered };
  return {
    kind: "runner",
    text: `No runner can take ${subject}: ${verdicts.runners
      .map((runner) => `${runner.name}: ${runner.rejection}`)
      .join("; ")}`,
  };
}
