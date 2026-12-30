import type { AgentCloseoutEvent, CloseoutProgressRecord, ItemActivityFacts } from "../db";

export type ChecksActivity = {
  running: boolean;
  since: number;
  busy?: boolean;
  resultAt?: number;
};

export function protectedCloseout(
  facts: ItemActivityFacts,
  checks: ChecksActivity | undefined,
  progress: CloseoutProgressRecord | undefined,
  now: number,
  ciWaitGraceMs: number,
) {
  return (
    facts.usagePause !== null ||
    (facts.ciWaitSince !== null && now - facts.ciWaitSince < ciWaitGraceMs) ||
    !!facts.slotWait?.runners.length ||
    checks?.busy ||
    progress?.steps.some(
      (step) =>
        step.state === "running" &&
        step.timeoutSeconds !== null &&
        now < (step.startedAt ?? progress.startedAt) + step.timeoutSeconds * 1000,
    )
  );
}

export function overdueCloseout(input: {
  now: number;
  minutes?: number;
  changedAt: number;
  head: string;
  progress: CloseoutProgressRecord | undefined;
  agent: AgentCloseoutEvent[];
  facts: ItemActivityFacts;
  checks: ChecksActivity | undefined;
}) {
  const { now, progress, facts, checks } = input;
  const steps = progress?.steps ?? [];
  const since = Math.max(
    input.changedAt,
    checks?.resultAt ?? 0,
    ...steps.map((s) => (s.state === "passed" || s.state === "failed" ? (s.finishedAt ?? 0) : 0)),
    ...input.agent.map(({ at, progress: p }) =>
      p.head === input.head &&
      p.type === "finished" &&
      (p.state === "passed" || p.state === "failed")
        ? at
        : 0,
    ),
  );
  if (now - since < (input.minutes ?? 90) * 60_000) return null;
  const step = steps.find((candidate) => candidate.state === "running");
  const activity = facts.slotWait
    ? facts.slotWait.model
      ? "Waiting for a model"
      : "Waiting for a runner"
    : step
      ? `Closeout ${step.kind} “${step.id}”`
      : "Closeout";
  return { activity, runner: facts.liveRunner ?? facts.pinnedRunner, since };
}
