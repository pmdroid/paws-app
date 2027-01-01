import type { PluginField, PluginWork } from "./plugin-pages";
import type { WorkStatus, WorkStatusParts } from "./work-status";

export const WORKFLOWS_API_PATH = "/api/workflows";

export const WORKFLOW_RUN_STATES = [
  "waiting",
  "stuck",
  "running",
  "done",
  "stopped",
  "replaced",
] as const;
/* Invariant: `waiting` has a question for a person. `stuck` has a failure that a person has to look at. */
export type WorkflowRunNow = (typeof WORKFLOW_RUN_STATES)[number];
export const WORKFLOW_STEP_STATES = [
  "open",
  "ready",
  "running",
  "asking",
  "done",
  "skipped",
  "failed",
  "unclear",
] as const;
export type WorkflowStepNow = (typeof WORKFLOW_STEP_STATES)[number];

export type WorkflowRunLine = {
  id: string;
  /* Invariant: Null for a run that belongs to an issue and not to a team. */
  team: string | null;
  workflow: string;
  workflowTitle: string;
  title: string;
  state: WorkflowRunNow;
  since: number;
  waitsForMe: boolean;
};
export type WorkflowRunsResponse = { runs: WorkflowRunLine[]; next: string | null };
export type WorkflowsWaitingResponse = { count: number };

export type WorkflowThing = {
  /* Invariant: Names this line of this run, for the choice of what the work belongs to. */
  id: string;
  title: string;
  /* Security: Only an address that Paws lets people open. */
  link: string | null;
  work: PluginWork | null;
  group: string | null;
  count: number | null;
};
/* Invariant: What a step gave, in a form that a person can read. The page knows no contract. */
export type WorkflowShown = {
  title: string | null;
  link: string | null;
  parts: { label: string; text: string | null; at: number | null }[];
  things: WorkflowThing[];
  /* Security: How many lines name work that this person may not see. */
  hidden: number;
};
export type WorkflowForm = { fields: PluginField[]; value: Record<string, unknown> };

export type WorkflowRunStep = {
  name: string;
  title: string;
  after: string[];
  state: WorkflowStepNow;
  optional: boolean;
  tries: number;
  /* Invariant: What the step says about itself now, or about its result. Its state comes from Paws and not from here. */
  says: { line: string; detail: string | null } | null;
  result: WorkflowShown | null;
  /* Invariant: What a coding agent on a virtual machine ran, and at which commit. */
  looked: { commands: string[]; commit: string | null } | null;
  choice: string | null;
  reason: string | null;
  hint: string | null;
  by: string | null;
  mayRetry: boolean;
  /* Invariant: The form for a text that a person writes instead of the helper. Null when nobody may now. */
  write: WorkflowForm | null;
  /* Invariant: What a person fills in to say that a step with an unclear end worked. Often it has no field. */
  worked: WorkflowForm | null;
};
export type WorkflowAsk = {
  step: string;
  title: string;
  show: WorkflowShown;
  /* Invariant: The fields that a person may change before the press. Null when the text is only for reading. */
  form: WorkflowForm | null;
  notes: WorkflowShown[];
  missing: string[];
  buttons: { choice: string; label: string }[];
  mayAskAgain: boolean;
};
export type WorkflowMachineAsk = {
  step: string;
  title: string;
  repository: string | null;
  minutes: number;
};
export type WorkflowRunPage = WorkflowRunLine & {
  generatedAt: string;
  status: WorkStatus & WorkStatusParts;
  revision: number;
  open: boolean;
  file: { path: string; commit: string | null; link: string | null } | null;
  replacedBy: string | null;
  why: string | null;
  trigger: { title: string; shown: WorkflowShown };
  steps: WorkflowRunStep[];
  asks: WorkflowAsk[];
  machines: WorkflowMachineAsk[];
  work: PluginWork | null;
  /* Invariant: Why this person can't press anything here. Null when they can. */
  blocked: string | null;
};

export type WorkflowPress = { seen: number } & (
  | {
      do: "press";
      step: string;
      choice: string;
      value?: Record<string, unknown> | undefined;
      belongsTo?: string | undefined;
    }
  | { do: "again"; step: string; hint?: string | undefined }
  | { do: "write" | "it-worked"; step: string; value: Record<string, unknown> }
  | { do: "machine"; step: string; go: boolean }
  | { do: "retry"; step: string }
  | { do: "stop" }
);
/* Invariant: `changed` means that nothing was saved, and `page` is what the run looks like now. */
export type WorkflowPressResponse =
  | { kind: "saved" | "changed"; page: WorkflowRunPage }
  | { kind: "refused"; reason: string };

export type WorkflowFile = {
  id: string;
  team: string | null;
  path: string;
  link: string | null;
  title: string | null;
  triggers: { title: string; settings: { name: string; value: string }[] }[];
  /* Invariant: What is wrong with the newest version or its team. */
  problem: string | null;
  /* Invariant: False when nothing can start it now. A wrong file can still run in its last right version. */
  runs: boolean;
};
export type WorkflowsResponse = {
  source: {
    repository: string;
    commit: string | null;
    link: string | null;
    readAt: number | null;
    problem: string | null;
  } | null;
  files: WorkflowFile[];
  /* Security: The teams whose runs this person may see. */
  teams: string[];
};

export const WORKFLOW_MACHINES = ["off", "ask", "automatic"] as const;
export type WorkflowMachines = (typeof WORKFLOW_MACHINES)[number];
export type WorkflowTeamRequest = {
  people: string[];
  repositories: string[];
  machines: WorkflowMachines;
};
export type WorkflowTeam = WorkflowTeamRequest & { name: string; machinesBy: string | null };
export type WorkflowSettingsResponse = {
  repository: string | null;
  repositories: string[];
  people: { id: string; name: string }[];
  teams: WorkflowTeam[];
};
