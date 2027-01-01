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
/* Why: A step that finished stays finished. Only a new round, or a retry on purpose, may start it again. */
export type CloseoutStepCause = "round" | "retry" | "progress" | "result";
export type CloseoutOutputStream = "stdout" | "stderr";

export type CloseoutProgressIdentity = {
  taskId: string;
  base: string;
  head: string;
  policyDigest: string;
  policyPath: string | null;
  recheckDigest?: string;
};

export type CloseoutProgressStep = {
  id: string;
  cause: CloseoutStepCause;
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
  findingSeverities?: readonly ("P0" | "P1" | "P2" | "P3")[] | null;
  findingLocations?: readonly (string | null)[] | null;
  ordinal: number;
  durationMs?: number | null;
  tokens?: number | null;
  failOn?: "P0" | "P1" | "P2" | "P3" | null;
  issueMatch?: import("../../core").ReviewedMatch;
  preExisting?: readonly number[] | null;
  failedTests?: StoredFailedTests | null;
  testSelection?: StoredTestSelection | null;
};

/* Why: A Closeout that waited for a command starts over from its plan. These are the steps its round has already. */
export type CloseoutRoundStep = Pick<
  CloseoutProgressStep,
  "state" | "attempt" | "startedAt" | "finishedAt" | "evidencePath"
>;

export interface CloseoutProgress {
  round?(identity: CloseoutProgressIdentity): Promise<ReadonlyMap<string, CloseoutRoundStep>>;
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
