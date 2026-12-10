/** `GET /api/settings/merging`. The config module keeps the same shape. */
import type { EnvironmentSource } from "./agent-settings";
export type MergeOrder = "queue" | "ci-green" | "github-queue";
export type MainMoved = "overlap" | "green" | "ci" | "closeout";
export type MergeChoice = { order: MergeOrder; mainMoved: MainMoved };
export type MergeLaneSplit = "project" | "person";
export type MergeNoProject = "own" | "lane";
export type MergeSettings = {
  sessionDone?: "pull_request" | "ci_green" | "settled";
  sessionQuietMinutes?: number;
  autoApproveHighRisk?: boolean;
  overlapHold?: boolean;
  conflictProneAfter?: number;
  conflictProneDays?: number;
  default: MergeChoice;
  projects?: Record<string, { lane?: "project" | "repository" }>;
  lanes?: MergeLaneSplit[];
  noProject?: MergeNoProject;
  parallel?: number;
  /**
   * How long Paws collects pull request comments and changes-requested reviews before it hands
   * them to the agent together. Missing from an engine without the setting; the page then leaves
   * it alone.
   */
  commentWait?: CommentWait;
};
export type CommentWait = { quietSeconds: number; maxWaitSeconds: number };

/**
 * A file that sent work back for a merge-queue conflict often enough in the configured window. While a running or
 * merge-queue item changes it, a queued item that changes it too waits for that one to merge.
 */
export type HotFile = {
  repository: string;
  path: string;
  conflicts: number;
  /** Linear identifiers of the items the conflicts sent back. */
  items: string[];
  /** Current overlap holds on the file: `held` waits for `holder` to merge. */
  holds?: { held: string; holder: string }[];
  /** False when the file is in the repository's `parallel_files`. */
  held?: boolean;
};
/**
 * The page's read. Repository merge settings live in each repository's `.agents/paws.yaml`; until
 * the server stops sending `repositories`, `highRiskPaths`, `highRiskRepositories`,
 * `ignoredComments` and `parallelFiles`, the page ignores them and never sends them back.
 */
export type MergeSettingsView = MergeSettings & {
  ciFixAttempts?: number;
  source?: EnvironmentSource;
  /**
   * Configured repositories whose base branch has a GitHub merge queue. Null when Paws could not
   * check; missing from an engine that does not check.
   */
  githubQueue?: { repositories: string[] } | null;
  githubQueueError?: string;
  upToDateRule?: string[];
  /** Whether a high-risk pull request waits for an approval in Paws; `reason` says why not. */
  riskGate?: { on: boolean; reason?: string };
  /** Read-only. Missing from an engine that does not track them. */
  hotFiles?: HotFile[];
};
export type LaneItem = {
  id: string;
  repository: string | null;
  project: string | null;
  owner: string | null;
};
