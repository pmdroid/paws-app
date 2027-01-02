import { TIME_STAGES, type StatusItem, type StatusStageTimes, type TimeStage } from "../contract";

const HOUR = 3_600_000;

const activeLabel = (ms: number) =>
  ms < HOUR ? `${Math.round(ms / 60_000)} min active` : `${(ms / HOUR).toFixed(1)} h active`;

const STAGE_NAMES: Record<TimeStage, string> = {
  implementation: "Implementation",
  fixes: "Fixes",
  closeout: "Closeout",
};

function stageDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 60_000));
  const hours = Math.floor(total / 60);
  const minutes = total % 60;
  if (hours === 0) return `${minutes} m`;
  return minutes === 0 ? `${hours} h` : `${hours} h ${String(minutes).padStart(2, "0")} m`;
}

export function stageTimeLine(times: StatusStageTimes): string {
  return TIME_STAGES.flatMap((stage) => {
    const { ms, limitMs } = times[stage];
    if (limitMs > 0)
      return [`${STAGE_NAMES[stage]} ${stageDuration(ms)} of ${stageDuration(limitMs)}`];
    return ms > 0 ? [`${STAGE_NAMES[stage]} ${stageDuration(ms)} (not counted)`] : [];
  }).join(" · ");
}

/* Invariant: How much time the work used. What it does now is its status. */
export function issueTimeLine({
  activeMs,
  stageTimes,
}: Pick<StatusItem, "activeMs" | "stageTimes">): string | null {
  const stages = stageTimes ? stageTimeLine(stageTimes) : "";
  return stages || (activeMs === undefined ? null : activeLabel(activeMs));
}
