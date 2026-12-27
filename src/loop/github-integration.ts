
import { type Q, type Steps, type WorkItemRecord } from "../db";

export const TASK_ACCESS_TTL_MS = 5 * 60_000;

export type GitHubInstallationPhase = "initial" | "publication";

export type GitHubDenial = { denied: true; reason: string };

export type GitHubIntegration = {
  check(item: WorkItemRecord, signal: AbortSignal): Promise<boolean>;
  authorize?(
    item: WorkItemRecord,
    signal: AbortSignal,
    options: { fresh: boolean },
  ): Promise<boolean | GitHubDenial>;
  administrators(q: Q, item: WorkItemRecord): Steps<readonly string[]>;
  recoveryUrl: string;
  identity(q: Q, item: WorkItemRecord): Steps<string>;
  current?(q: Q, item: WorkItemRecord): Steps<boolean | GitHubDenial>;
  unavailableRetryMs?: readonly number[];
};
