type EnvironmentSource = { source: "environment"; variable: string };
export type MergeOrder = "queue" | "ci-green";
export type MainMoved = "overlap" | "green" | "ci" | "closeout";
export type MergeChoice = { order: MergeOrder; mainMoved: MainMoved };
export type MergeSettings = {
  sessionDone?: "pull_request" | "ci_green" | "settled";
  sessionQuietMinutes?: number;
  autoApproveHighRisk?: boolean;
  overlapHold?: boolean;
  conflictProneAfter?: number;
  conflictProneDays?: number;
  default: MergeChoice;
  parallel?: number;
};

export type HotFile = {
  repository: string;
  path: string;
  conflicts: number;
  items: string[];
  holds?: { held: string; holder: string }[];
  held?: boolean;
};
export type MergeSettingsView = MergeSettings & {
  ciFixAttempts?: number;
  source?: EnvironmentSource;
  upToDateRule?: string[];
  riskGate?: { on: boolean; reason?: string };
  hotFiles?: HotFile[];
};
export type LaneItem = {
  id: string;
  repository: string | null;
  project: string | null;
  owner: string | null;
};
