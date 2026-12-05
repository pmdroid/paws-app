import { usesPullRequestDraft, type TurnPass } from "../closeout-spec";
import type { AgentCloseoutEvent } from "../db";

export function turnPasses(
  events: readonly AgentCloseoutEvent[],
  draftSavedAt: number | null = null,
  includeRejected = false,
): TurnPass[] {
  const startedAt = new Map<string, number>();
  const last = new Map<string, AgentCloseoutEvent & { startedAt: number }>();
  for (const event of events) {
    if (event.progress.type === "started") startedAt.set(event.progress.id, event.at);
    if (event.progress.type === "finished")
      last.set(event.progress.id, {
        ...event,
        startedAt: startedAt.get(event.progress.id) ?? event.at - event.progress.durationMs,
      });
  }
  const passes: TurnPass[] = [];
  for (const { at, startedAt: began, progress } of last.values()) {
    if (
      progress.type !== "finished" ||
      progress.state !== "passed" ||
      progress.exitCode !== 0 ||
      progress.timedOut
    )
      continue;
    const rejected =
      progress.clean !== true
        ? "dirty"
        : !progress.base ||
            !progress.policyDigest ||
            !progress.head ||
            (draftSavedAt !== null &&
              began <= draftSavedAt &&
              (progress.id.startsWith("probe:") || usesPullRequestDraft([progress.command])))
          ? "other"
          : undefined;
    if (rejected && !includeRejected) continue;
    passes.push({
      ...(rejected ? { rejected } : {}),
      id: progress.id,
      command: progress.command,
      head: progress.head,
      base: progress.base ?? "",
      policyDigest: progress.policyDigest ?? "",
      at,
      durationMs: progress.durationMs,
      stdout: progress.stdout,
      stderr: progress.stderr,
      truncated: progress.truncated,
    });
  }
  return passes;
}
