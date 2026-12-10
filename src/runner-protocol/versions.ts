/**
 * The oldest runner release Paws places work on. Raise it to a released version when Paws starts
 * relying on a runner feature; the runner release workflow fails when a tag is below it
 * (`scripts/check-runner-versions.ts`).
 */
export type RunnerVersion = readonly [major: number, minor: number, patch: number];

export const MINIMUM_RUNNER_VERSION: RunnerVersion = [0, 1, 133];

export const GOOGLE_AI_PLAN_RUNNER_VERSION: RunnerVersion = [0, 1, 134];
