import { z } from "zod";
import { RunnerResultSchema } from "./results";

export const RUN_BUNDLE_CHUNK_BYTES = 524_288;
export const RUN_BUNDLE_MAX_BYTES = 1_073_741_824;
const KINDS = ["candidate", "checkpoint"] as const;
export type RunBundleKind = (typeof KINDS)[number];

const generation = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const sequence = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const commit = z.string().regex(/^[a-f0-9]{40}$/);

const address = { generation, kind: z.enum(KINDS), sequence };

const RunBundleOutcomeSchema = RunnerResultSchema.omit({
  ...{ candidateSha: true, reviewText: true, pushFailure: true, missingObjects: true },
});

export const RunBundleChunkSchema = z.strictObject({
  ...address,
  offset: z.number().int().nonnegative().max(RUN_BUNDLE_MAX_BYTES),
  sha256,
  data: z.string().max(Math.ceil(RUN_BUNDLE_CHUNK_BYTES / 3) * 4),
});

export const RunBundleFinishSchema = z
  .strictObject({
    ...address,
    sizeBytes: z.number().int().positive().max(RUN_BUNDLE_MAX_BYTES),
    sha256,
    baseSha: commit,
    candidateSha: commit,
    expectedHead: commit.nullable(),
    outcome: RunBundleOutcomeSchema.nullable(),
  })
  .refine((finish) => finish.kind === "checkpoint" || finish.outcome !== null);
export type RunBundleChunk = z.infer<typeof RunBundleChunkSchema>;
export type RunBundleFinish = z.infer<typeof RunBundleFinishSchema>;
export type RunBundleOutcome = z.infer<typeof RunBundleOutcomeSchema>;

export const RunBundleChunkReceiptSchema = z.strictObject({
  offset: z.number().int().positive().max(RUN_BUNDLE_MAX_BYTES),
  duplicate: z.boolean(),
});

export const RunBundleReceiptSchema = z.object({
  id: z.string().min(1).max(128),
  ...address,
  sizeBytes: z.number().int().positive().max(RUN_BUNDLE_MAX_BYTES),
  sha256,
  baseSha: commit,
  candidateSha: commit,
  expectedHead: commit.nullable(),
  readyAt: z.number().int().nonnegative(),
});
