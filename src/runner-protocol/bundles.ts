import { z } from "zod";
import { RunnerResultSchema } from "./results";

export const RUN_BUNDLE_CHUNK_BYTES = 524_288;
export const RUN_BUNDLE_MAX_BYTES = 1_073_741_824;
export type RunBundleKind = "candidate" | "checkpoint" | "failed_run" | "rebase";

const generation = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const sequence = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const commit = z.string().regex(/^[a-f0-9]{40}$/);

const runAddress = { generation, sequence };
const runKind = z.enum(["candidate", "checkpoint", "failed_run"]);
const rebaseKind = z.literal("rebase");

const RunBundleOutcomeSchema = RunnerResultSchema.omit({
  ...{ candidateSha: true, reviewText: true, pushFailure: true, missingObjects: true },
});

const chunk = {
  offset: z.number().int().nonnegative().max(RUN_BUNDLE_MAX_BYTES),
  sha256,
  data: z.string().max(Math.ceil(RUN_BUNDLE_CHUNK_BYTES / 3) * 4),
};
export const RunBundleChunkSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: runKind, ...runAddress, ...chunk }),
  z.strictObject({ kind: rebaseKind, sequence, ...chunk }),
]);

const finished = {
  sizeBytes: z.number().int().positive().max(RUN_BUNDLE_MAX_BYTES),
  sha256,
  baseSha: commit,
  candidateSha: commit,
};
// Why: Today's runners still send it. Paws ignores it.
const ignored = { expectedHead: commit.nullable().optional() };
export const RunBundleFinishSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("candidate"),
    ...{ ...runAddress, ...finished, ...ignored },
    outcome: RunBundleOutcomeSchema,
  }),
  z.strictObject({
    kind: runKind.exclude(["candidate"]),
    ...{ ...runAddress, ...finished, ...ignored },
    outcome: RunBundleOutcomeSchema.nullable(),
  }),
  z.strictObject({ kind: rebaseKind, sequence, ...finished }),
]);
export type RunBundleChunk = z.infer<typeof RunBundleChunkSchema>;
export type RunBundleFinish = z.infer<typeof RunBundleFinishSchema>;
export type RunBundleRunFinish = Exclude<RunBundleFinish, { kind: "rebase" }>;

const receipt = {
  id: z.string().min(1).max(128),
  sizeBytes: z.number().int().positive(),
  sha256,
  candidateSha: commit,
};
export const RunBundleReceiptSchema = z.discriminatedUnion("kind", [
  z.object({ kind: runKind, ...runAddress, ...receipt }),
  z.object({ kind: rebaseKind, sequence, ...receipt }),
]);

const PUBLICATION_REFUSALS = [
  "damaged_bundle",
  "unrelated_history",
  "wrong_author",
  "private_files",
  "host_refused",
  "no_longer_current",
] as const;
export type PublicationRefusalReason = (typeof PUBLICATION_REFUSALS)[number];

// Invariant: Only `published` means that the commits are on the host.
export const RunPublicationSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("waiting") }),
  z.strictObject({ state: z.literal("published"), head: commit }),
  // Why: Someone else pushed. A null head means that the branch is gone.
  z.strictObject({ state: z.literal("moved"), head: commit.nullable() }),
  z.strictObject({
    state: z.literal("refused"),
    reason: z.enum(PUBLICATION_REFUSALS),
    message: z.string().min(1).max(4096),
  }),
]);
export type RunPublication = z.infer<typeof RunPublicationSchema>;
