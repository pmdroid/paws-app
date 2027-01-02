import type { IssueVmState } from "../core";
import {
  itemIssueVmAttemptRowsSteps,
  type IssueVmProvider,
  type IssueVmProviderProgress,
  type Q,
  type Steps,
} from "../db";
import { redactAgentText } from "../runner-protocol";
import { issueVmName } from "./driver";
import { providerProgressFailure } from "./provider-progress";

const FAILURE_SHOWN = 300;

export type IssueVmAttempt = {
  attempt: number;
  provider: IssueVmProvider;
  /* Why: The repository's file chose the provider, not the workspace's order. */
  listed?: true;
  state: IssueVmState;
  runner: string | null;
  host: string | null;
  name: string | null;
  requestedAt: number;
  createdAt: number | null;
  packagesAt: number | null;
  runnerInstallAt: number | null;
  runnerOnlineAt: number | null;
  endedAt: number | null;
  failure: string | null;
  // Invariant: The failure in the provider's words, or in the core's. Only when the provider or the time limit named it.
  line?: string;
  timedOut?: true;
};

export function* itemIssueVmAttemptsSteps(q: Q, itemId: string): Steps<IssueVmAttempt[]> {
  const rows = yield* itemIssueVmAttemptRowsSteps(q, itemId);
  return rows.map((row) => ({
    attempt: row.attempt,
    provider: row.provider,
    ...(row.spec?.providers ? { listed: true } : {}),
    state: row.state,
    runner: row.runnerName,
    host: row.hostName,
    name:
      row.provider === "host" || row.providerVmAt === null
        ? null
        : issueVmName(row.id, row.provider, q.vmProviders),
    requestedAt: row.createdAt,
    createdAt: row.providerVmAt,
    packagesAt: row.packagesAt,
    runnerInstallAt: row.tokenMintedAt,
    runnerOnlineAt: row.runnerEnrolledAt,
    endedAt:
      row.state === "failed"
        ? row.stateAt
        : row.state === "deleted"
          ? (row.deletedAt ?? row.stateAt)
          : null,
    failure: row.state === "failed" ? issueVmFailureLine(row.failure) : null,
    ...(row.state === "failed" ? coded(row.providerProgress) : {}),
  }));
}

function coded(
  progress: IssueVmProviderProgress | null,
): Pick<IssueVmAttempt, "line" | "timedOut"> {
  const failure = providerProgressFailure(progress);
  return failure
    ? { line: failure.line, ...(progress!.code === "timed_out" ? { timedOut: true } : {}) }
    : {};
}

/* Invariant: The failure's first non-empty line with secrets redacted, at most `FAILURE_SHOWN` long. */
function issueVmFailureLine(failure: string | null): string | null {
  if (!failure) return null;
  const line = redactAgentText(failure)
    .split(/\r?\n/)
    .map((part) => part.trim())
    .find(Boolean);
  if (!line) return null;
  return line.length > FAILURE_SHOWN ? `${line.slice(0, FAILURE_SHOWN - 1)}…` : line;
}
