export const WORKFLOW_RUN_STATES = ["running", "waiting", "stopped", "done", "replaced"] as const;
export type WorkflowRunState = (typeof WORKFLOW_RUN_STATES)[number];

export const WORKFLOW_STEP_STATES = [
  "open" /* Invariant: waits for steps before it */,
  "ready",
  "running" /* Invariant: its execution isn't over: it waits, works or is on a virtual machine */,
  "asking" /* Invariant: waits for a person: a decision, or a virtual machine that somebody has to start */,
  "done",
  "skipped",
  "failed",
  "unclear" /* Invariant: it may have changed something outside, and nobody knows */,
] as const;
export type WorkflowStepState = (typeof WORKFLOW_STEP_STATES)[number];

export const WORKFLOW_MACHINES = ["off", "ask", "automatic"] as const;
export type WorkflowMachines = (typeof WORKFLOW_MACHINES)[number];

/* Invariant: What a page shows for a run, in the order of its filter. `waiting` has a question for a person. `stuck` has a failure that a person has to look at, and is never stored. */
export const WORKFLOW_RUN_SHOWN_STATES = [
  "waiting",
  "stuck",
  "running",
  "done",
  "stopped",
  "replaced",
] as const satisfies readonly (WorkflowRunState | "stuck")[];
export type WorkflowRunShownState = (typeof WORKFLOW_RUN_SHOWN_STATES)[number];

/* Invariant: What a step's words mean. `result` counts once the step is done, and `problem` only when it ended. */
export const STEP_MEANINGS = ["working", "waiting", "result", "person", "problem"] as const;
export type StepMeaning = (typeof STEP_MEANINGS)[number];

export const STEP_ACTORS = ["starter", "team", "admin", "outside"] as const;
export type StepActor = (typeof STEP_ACTORS)[number];

/* Invariant: Each one names a button that Paws has. */
export const STEP_ACTS = ["plugin-settings", "connections", "open-run"] as const;
export type StepAct = (typeof STEP_ACTS)[number];
