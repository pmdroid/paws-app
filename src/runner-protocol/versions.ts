/**
 * The oldest runner release Paws places work on. Raise it to a released version when Paws starts
 * relying on a runner feature; the runner release workflow fails when a tag is below it
 * (`scripts/check-runner-versions.ts`).
 */
export type RunnerVersion = readonly [major: number, minor: number, patch: number];

export const MINIMUM_RUNNER_VERSION: RunnerVersion = [0, 1, 140];

/** The first runner release that polls and injects follow-ups for task commands. */
export const TASK_FOLLOW_UPS_RUNNER_VERSION: RunnerVersion = [0, 1, 141];
