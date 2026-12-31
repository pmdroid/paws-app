import type { ZodError } from "zod";
import { RunnerCommandRejectedError } from "../core";

export const HELPER_LANE_BUSY =
  "Queued: the runner's helper lane is busy. Paws retries when it frees.";

export function commandRejected(kind: string, error: ZodError): RunnerCommandRejectedError {
  const issues = error.issues
    .map((issue) => `${issue.path.join(".") || "command"}: ${issue.message}`)
    .join("; ");
  return new RunnerCommandRejectedError(
    `Paws built a ${kind} command the runner protocol refuses: ${issues}`,
    { cause: error },
  );
}
