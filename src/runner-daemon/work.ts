import { z } from "zod";
import {
  RUNNER_OFFLINE_BUDGET_MS,
  RunnerTerminationSchema,
  RunnerAgentTargetsSchema,
  RunnerEventSchema,
  RunnerRepositoryBranchSchema,
  RunnerRepositoryNameSchema,
  RunnerResultSchema,
  RunnerPackageRequestsSchema,
  RunnerSkillManifestSchema,
  RunnerTokenSchema,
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
  /** Concurrency chosen in Paws, sent only to runners that report a ceiling. */
  concurrency: z.number().int().min(1).max(16).optional(),
  /** Registered skills, sent only to runners that report the skills they have installed. */
  skills: RunnerSkillManifestSchema.optional(),
  /** Agent versions Paws asks for, sent only to runners that report their coding agents. */
  agents: RunnerAgentTargetsSchema.optional(),
  packages: RunnerPackageRequestsSchema.optional(),
  /** Set together. While heartbeats fail, the runner passes them to `creditedLeaseUntil`. */
  offlineBudgetMs: z.number().int().positive().max(RUNNER_OFFLINE_BUDGET_MS).optional(),
  aliveAt: timestamp.optional(),
  /** The control plane's level. */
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
export const RunnerRepositoryAccessSchema = z.strictObject({
  generation,
  access: z.enum(["read", "write"]),
  repository: RunnerRepositoryNameSchema.optional(),
});
export const RunnerRepositoryCredentialSchema = z.strictObject({
  token: RunnerTokenSchema,
  expiresAt: timestamp,
  remoteUrl: z.string().max(512),
  branch: z
    .string()
    .regex(/^paws\/[A-Za-z0-9][A-Za-z0-9._-]{0,191}$/)
    .refine((value) => !value.includes("..") && !value.endsWith(".") && !value.endsWith(".lock"))
    .nullable(),
});
export const RunnerGitHubReadCredentialSchema = RunnerRepositoryCredentialSchema.pick({
  token: true,
  expiresAt: true,
});
export const RunnerRepositoryCommandCredentialSchema = RunnerRepositoryCredentialSchema.extend({
  branch: RunnerRepositoryBranchSchema,
});

export type RunnerHeartbeat = z.infer<typeof RunnerHeartbeatSchema>;
export type RunnerGrantRequest = z.infer<typeof RunnerGrantRequestSchema>;
export type RunnerGrant = z.infer<typeof RunnerGrantSchema>;
export type RunnerEventDelivery = z.infer<typeof RunnerEventDeliverySchema>;
export type RunnerEventReceipt = z.infer<typeof RunnerEventReceiptSchema>;
export type RunnerRepositoryCredential = z.infer<typeof RunnerRepositoryCredentialSchema>;
export type RunnerAnswers = z.infer<typeof RunnerAnswersSchema>;
