import type { GitCommitPolicy } from "./commit-policy";

export const RUN_KINDS = ["plan", "implement", "fix", "rebase", "review", "recheck"] as const;
export type RunKind = (typeof RUN_KINDS)[number];

export const RUN_STATUSES = ["provisioning", "active", "ended", "lost"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

/* Invariant: Saved with a checkpoint, and says at which place the work made it. */
export type CheckpointPhase = "running" | "verifying" | "awaiting_input" | "merge_queue";

export type BypassRequest = { checks: string[]; reason: string };

export type Checkpoint = {
  commitPolicy?: GitCommitPolicy;
  checkout?: { agent: string[]; checks: string[] };
  resultBody?: string;
  phase: CheckpointPhase;
  wipCommit?: string;
  turn?: number;
  baseSha?: string;
  lostCommits?: string;
  checkpointMain?: { sha: string; main: string };
  restartFrom?: { tip: string } | "main";
  hangs?: { runnerId: string; at: number }[];
  adoptedPatchIds?: string[];
  localTestHead?: string;
  closeoutResultAt?: number;
  closeoutWaitMs?: number;
  bypassRequest?: BypassRequest;
};
