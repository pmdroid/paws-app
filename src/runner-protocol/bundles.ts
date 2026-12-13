import { z } from "zod";
import { RunnerResultSchema } from "./results";

export const RUN_BUNDLE_CHUNK_BYTES = 524_288;
export const RUN_BUNDLE_MAX_BYTES = 1_073_741_824;
/** Most bundles one run may hold that are not discarded, ready or still uploading. */
export const RUN_BUNDLE_RUN_MAX_BUNDLES = 8;
/** Most bytes one run's bundles that are not discarded may reserve together. */
export const RUN_BUNDLE_RUN_MAX_BYTES = 4 * RUN_BUNDLE_MAX_BYTES;
export const RUN_BUNDLE_KINDS = ["candidate", "checkpoint"] as const;
export type RunBundleKind = (typeof RUN_BUNDLE_KINDS)[number];

const generation = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const sequence = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const commit = z.string().regex(/^[a-f0-9]{40}$/);

const address = { generation, kind: z.enum(RUN_BUNDLE_KINDS), sequence };

export const RunBundleOutcomeSchema = RunnerResultSchema.omit({
  candidateSha: true,
  reviewText: true,
  pushFailure: true,
  missingObjects: true,
});
export type RunBundleOutcome = z.infer<typeof RunBundleOutcomeSchema>;

export const RunBundleChunkSchema = z.strictObject({
  ...address,
  offset: z.number().int().nonnegative().max(RUN_BUNDLE_MAX_BYTES),
  sha256,
  data: z.string().max(Math.ceil(RUN_BUNDLE_CHUNK_BYTES / 3) * 4),
});
export type RunBundleChunk = z.infer<typeof RunBundleChunkSchema>;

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
  .refine((finish) => finish.kind === "checkpoint" || finish.outcome !== null, {
    message: "A candidate bundle needs the turn outcome",
  });
export type RunBundleFinish = z.infer<typeof RunBundleFinishSchema>;
