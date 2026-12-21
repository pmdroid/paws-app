import { itemIssueVmAttemptRowsSteps, type IssueVmProvider, type Q, type Steps } from "../db";
import { redactAgentText } from "../runner-protocol";
import { issueVmName } from "./driver";

const FAILURE_SHOWN = 300;

/**
 * One issue VM the item had, as the issue page shows it: the recorded times of each setup
 * step, the runner it enrolled and a redacted, one-line failure. A null time is a step that
 * was not recorded for this VM.
 */
export type IssueVmAttempt = {
  attempt: number;
  provider: IssueVmProvider;
  state: "creating" | "awake" | "asleep" | "unknown" | "deleting" | "deleted" | "failed";
  runner: string | null;
  host: string | null;
  /** The VM's name at its provider, once the provider created it; null on a VM host. */
  name: string | null;
  requestedAt: number;
  createdAt: number | null;
  packagesAt: number | null;
  runnerInstallAt: number | null;
  runnerOnlineAt: number | null;
  reusedAt: number | null;
  endedAt: number | null;
  failure: string | null;
};

/** The item's issue VMs, oldest first, failed ones included. Read-only. */
export function* itemIssueVmAttemptsSteps(q: Q, itemId: string): Steps<IssueVmAttempt[]> {
  const rows = yield* itemIssueVmAttemptRowsSteps(q, itemId);
  return rows.map((row) => ({
    attempt: row.attempt,
    provider: row.provider,
    state: row.state,
    runner: row.runnerName,
    host: row.hostName,
    name:
      row.provider === "host" || row.providerVmAt === null
        ? null
        : issueVmName(row.id, row.provider),
    requestedAt: row.createdAt,
    createdAt: row.providerVmAt,
    packagesAt: row.packagesAt,
    runnerInstallAt: row.tokenMintedAt,
    runnerOnlineAt: row.runnerEnrolledAt,
    reusedAt: row.reusedAt,
    endedAt:
      row.state === "failed"
        ? row.stateAt
        : row.state === "deleted"
          ? (row.deletedAt ?? row.stateAt)
          : null,
    failure: row.state === "failed" ? issueVmFailureLine(row.failure) : null,
  }));
}

/** The failure's first non-empty line with secrets redacted, at most `FAILURE_SHOWN` long. */
function issueVmFailureLine(failure: string | null): string | null {
  if (!failure) return null;
  const line = redactAgentText(failure)
    .split(/\r?\n/)
    .map((part) => part.trim())
    .find(Boolean);
  if (!line) return null;
  return line.length > FAILURE_SHOWN ? `${line.slice(0, FAILURE_SHOWN - 1)}…` : line;
}
