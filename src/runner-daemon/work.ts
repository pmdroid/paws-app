import { z } from "zod";
import {
  RUNNER_OFFLINE_BUDGET_MS,
  RunnerTerminationSchema,
  AGENT_LIST_LIMIT,
  RunnerEventSchema,
  RunnerResultSchema,
  RunnerPackageRequestsSchema,
  RunnerSkillManifestSchema,
} from "../runner-protocol";
import { identifier } from "./state";

const generation = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const timestamp = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const assignment = z.strictObject({ runId: identifier, generation });

export const RunnerHeartbeatSchema = z.strictObject({
  terminated: z.array(RunnerTerminationSchema).max(64).optional(),
  finishedRuns: z.array(identifier).max(64).optional(),
  observedAt: timestamp.optional(),
  leases: z.array(z.strictObject({ ...assignment.shape, expiresAt: timestamp })),
  fenced: z.array(assignment),
  concurrency: z.number().int().min(1).max(16).optional(),
  skills: RunnerSkillManifestSchema.optional(),
  // Invariant: The exact text that Paws saved for this VM. The runner writes it unchanged.
  // Why: A list that can't be read must not cost the runner its leases.
  agents: z.string().max(AGENT_LIST_LIMIT).optional().catch(undefined),
  packages: RunnerPackageRequestsSchema.optional(),
  offlineBudgetMs: z.number().int().positive().max(RUNNER_OFFLINE_BUDGET_MS).optional(),
  aliveAt: timestamp.optional(),
  protocolLevel: z.string().max(32).optional(),
});
export const RunnerGrantRequestSchema = z.strictObject({ commandId: identifier, generation });
export const RunnerGrantTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const RunnerGrantSchema = z.strictObject({
  token: RunnerGrantTokenSchema,
  expiresAt: timestamp,
});
export const RunnerEventDeliverySchema = z.strictObject({
  ...assignment.shape,
  sequence: generation,
  event: RunnerEventSchema,
});
export const RunnerEventReceiptSchema = z.strictObject({ duplicate: z.boolean() });
export const RunnerResultDeliverySchema = z.strictObject({
  generation,
  result: RunnerResultSchema,
});
export const RunnerAnswersRequestSchema = z.strictObject({ generation, after: timestamp });
export const RunnerAnswersSchema = z.strictObject({
  answers: z
    .array(z.strictObject({ sequence: generation, answer: z.string().min(1).max(65536) }))
    .max(64),
});
export const RunnerFollowUpsSchema = z.strictObject({
  followUps: z
    .array(z.strictObject({ sequence: generation, body: z.string().min(1).max(65536) }))
    .max(64),
});

export type RunnerGrantRequest = z.infer<typeof RunnerGrantRequestSchema>;
export type RunnerGrant = z.infer<typeof RunnerGrantSchema>;
export type RunnerEventDelivery = z.infer<typeof RunnerEventDeliverySchema>;
