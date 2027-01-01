import type { GitCommitPolicy } from "./commit-policy";

export type RunKind = "plan" | "implement" | "fix" | "rebase" | "review" | "recheck";

export type RunStatus = "provisioning" | "active" | "ended" | "lost";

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
