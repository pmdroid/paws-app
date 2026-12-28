import { z } from "zod";

/* Security: The runner's one secret, in every request to Paws. Never log it or answer with it, except to the join request that creates it. */
export const RUNNER_TOKEN_HEADER = "x-paws-runner-token";

/* Why: Paws sets this on every answer to a runner. A proxy in front of it answers 403 or 404 itself while Paws restarts, and those answers lack it. */
export const RUNNER_ANSWER_HEADER = "x-paws-runner-answer";

export const RunnerAccessTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export const RUNNER_IDENTITY_REJECTED = "Runner identity is revoked or expired.";
export const RUNNER_REVOKED_FENCED = "Runner is revoked; its work is fenced.";
