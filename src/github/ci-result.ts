import { z } from "zod";

const artifact = z.object({
  sha: z.string(),
  run_id: z.number().int().positive(),
  run_attempt: z.number().int().positive(),
  jobs: z.array(z.object({ name: z.string(), conclusion: z.string().nullable() })),
});

export type CandidateTestResult =
  | { state: "unverified" }
  | { state: "passed" }
  | { state: "failed"; jobs: string[] }
  | { state: "cancelled" };

export function candidateTestResult(
  body: unknown,
  expected: { sha: string; runId: number; attempt: number; conclusion: string },
): CandidateTestResult {
  const parsed = artifact.safeParse(body);
  if (!parsed.success) return { state: "unverified" };
  const result = parsed.data;
  if (
    result.sha !== expected.sha ||
    result.run_id !== expected.runId ||
    result.run_attempt !== expected.attempt
  )
    return { state: "unverified" };
  if (expected.conclusion === "cancelled") return { state: "cancelled" };
  const failed = result.jobs.filter((job) =>
    ["failure", "timed_out", "startup_failure", "action_required"].includes(job.conclusion ?? ""),
  );
  if (expected.conclusion === "failure" && failed.length > 0)
    return { state: "failed", jobs: failed.map((job) => job.name) };
  const shards = [
    ...Array.from({ length: 6 }, (_, i) => `test (${i + 1}/6)`),
    ...Array.from({ length: 3 }, (_, i) => `test (postgres ${i + 1}/3)`),
  ];
  if (
    expected.conclusion !== "success" ||
    !shards.every((name) => {
      const matches = result.jobs.filter((job) => job.name === name);
      return matches.length === 1 && matches[0]?.conclusion === "success";
    }) ||
    result.jobs.some((job) => !["success", "skipped"].includes(job.conclusion ?? ""))
  )
    return { state: "unverified" };
  return { state: "passed" };
}
