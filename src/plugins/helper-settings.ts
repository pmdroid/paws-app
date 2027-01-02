/* Invariant: In a workflow file, Paws itself reads these next to the settings of a step that asks the helper. */
export const HELPER_SETTINGS = ["provider", "model", "effort"] as const;
