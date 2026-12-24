import type { ZodError } from "zod";
import { RunnerCommandRejectedError, RunnerUnavailableError, UserFacingError } from "../core";

export const HELPER_LANE_BUSY =
  "Queued: the runner's helper lane is busy. Paws retries when it frees.";

export function noRunnerError(agent: string, details: readonly string[]): UserFacingError {
  const named = details.length ? `: ${details.join("; ")}.` : ".";
  const message = `No paired runner can run ${agent} for this issue right now${named} Check runner availability and usage limits, then retry.`;
  return new UserFacingError(message, { cause: new RunnerUnavailableError(message) });
}

export function commandRejected(kind: string, error: ZodError): RunnerCommandRejectedError {
  const issues = error.issues
    .map((issue) => `${issue.path.join(".") || "command"}: ${issue.message}`)
    .join("; ");
  return new RunnerCommandRejectedError(
    `Paws built a ${kind} command the runner protocol refuses: ${issues}`,
    { cause: error },
  );
}
