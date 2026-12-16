import type { StoredFailedTests, StoredTestSelection } from "../tests";

export const CLOSEOUT_STEP_STATES = [
  "pending",
  "running",
  "passed",
  "failed",
  "blocked",
  "skipped",
  "exhausted",
] as const;

export const CLOSEOUT_STEP_KINDS = ["setup", "command", "review"] as const;

export type CloseoutStepState = (typeof CLOSEOUT_STEP_STATES)[number];
export type CloseoutStepKind = (typeof CLOSEOUT_STEP_KINDS)[number];
export type CloseoutOutputStream = "stdout" | "stderr";

export type CloseoutProgressIdentity = {
  taskId: string;
  base: string;
  head: string;
  policyDigest: string;
  policyPath: string | null;
  /** The digest of the policy's checks marked `recheck: true`, `""` when none is. */
  recheckDigest?: string;
};

export type CloseoutProgressStep = {
  id: string;
  kind: CloseoutStepKind;
  state: CloseoutStepState;
  command: string;
  detail: string | null;
  attempt: number;
  timeoutSeconds: number | null;
  startedAt: number | null;
  finishedAt: number | null;
  exitCode: number | null;
  timedOut: boolean;
  timeoutReason: string | null;
  truncated: boolean;
  logPath: string | null;
  evidencePath: string | null;
  findings: string | null;
  /** Structured severities of this exact review attempt; absent on legacy results. */
  findingSeverities?: readonly ("P0" | "P1" | "P2" | "P3")[] | null;
  findingLocations?: readonly (string | null)[] | null;
  evaluatedAt?: number | null;
  ordinal: number;
  durationMs?: number | null;
  tokens?: number | null;
  /** A review's `failOn`. */
  failOn?: "P0" | "P1" | "P2" | "P3" | null;
  /** Indexes of the review record's findings that are in pre-existing code. */
  preExisting?: readonly number[] | null;
  failedTests?: StoredFailedTests | null;
  testSelection?: StoredTestSelection | null;
};

export interface CloseoutProgress {
  previousFailedTests?(
    identity: CloseoutProgressIdentity,
  ): Promise<ReadonlyMap<string, { attempt: number; failures: StoredFailedTests }>>;
  begin(identity: CloseoutProgressIdentity): Promise<void>;
  step(identity: CloseoutProgressIdentity, step: CloseoutProgressStep): Promise<void>;
  output(
    identity: CloseoutProgressIdentity,
    stepId: string,
    stream: CloseoutOutputStream,
    text: string,
    truncated: boolean,
  ): Promise<void>;
  finish(identity: CloseoutProgressIdentity, decision: string): Promise<void>;
}
