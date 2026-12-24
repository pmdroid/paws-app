import { itemRunnerWorkReportsSteps, type Q, type Steps } from "../db";
import { RUNNER_LIVE_GRACE_MS } from "../runner-work";

export function* remoteCommandsGoneSteps(q: Q, itemId: string, since: number): Steps<boolean> {
  const rows = yield* itemRunnerWorkReportsSteps(q, itemId);
  return (
    rows.length > 0 &&
    rows.every(
      (row) =>
        row.endedAt !== null &&
        row.reportedAt !== null &&
        row.reportedAt >= since &&
        row.reportedAt >= row.endedAt &&
        (row.confirmedAt === null || row.confirmedAt < row.reportedAt) &&
        // Invariant: A command acknowledged just before the report may not be in it yet.
        (row.acknowledgedAt !== null
          ? row.reportedAt >= row.acknowledgedAt + RUNNER_LIVE_GRACE_MS
          : row.expiresAt !== null && row.reportedAt >= row.expiresAt),
    )
  );
}
