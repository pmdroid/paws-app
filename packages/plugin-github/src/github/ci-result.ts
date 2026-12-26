import { z } from "zod";
import { acquireOperationToken } from "./auth";
import type { CiRerunInput } from "./ci-rerun";
import { repoApiPath } from "./client";

const SETUP_STEPS = new Set(["Set up job", "Initialize containers", "Complete job"]);

export type CiJobStep = { name: string; conclusion: string | null };
type CiJob = { conclusion?: string | null; steps?: readonly CiJobStep[] | null };

export function classifyCiFailure(jobs: readonly CiJob[] | null): "infrastructure" | "repository" {
  const setupOnly = ({ conclusion, steps }: CiJob) => {
    if (conclusion?.toLowerCase() !== "failure" || !steps) return false;
    if (steps.length === 0) return true;
    const failed = (step: CiJobStep) => step.conclusion?.toLowerCase() === "failure";
    const first = steps.findIndex(failed);
    const ran = steps
      .slice(0, first)
      .filter((step) => step.conclusion !== null && step.conclusion.toLowerCase() !== "skipped");
    return (
      first >= 0 && [...ran, ...steps.filter(failed)].every((step) => SETUP_STEPS.has(step.name))
    );
  };
  return jobs && jobs.length > 0 && jobs.every(setupOnly) ? "infrastructure" : "repository";
}

const runJobsSchema = z.object({
  total_count: z.number(),
  jobs: z.array(
    z.object({
      head_sha: z.string(),
      status: z.string(),
      conclusion: z.string().nullable(),
      steps: z.array(z.object({ name: z.string(), conclusion: z.string().nullable() })).optional(),
    }),
  ),
});

export async function failedRunJobs(
  input: Omit<CiRerunInput, "prNumber" | "alreadyRerun">,
  head: string,
  runIds: readonly number[],
): Promise<CiJob[] | null> {
  const token = await acquireOperationToken(input, "merge");
  const failed: CiJob[] = [];
  for (const run of runIds) {
    const response = await input.client.request({
      method: "GET",
      path: repoApiPath(
        input.owner,
        input.repo,
        `/actions/runs/${run}/jobs?filter=latest&per_page=100`,
      ),
      token,
      signal: input.signal ?? AbortSignal.timeout(30_000),
    });
    const parsed = runJobsSchema.safeParse(response.body);
    if (response.status !== 200 || !parsed.success) return null;
    const { jobs, total_count } = parsed.data;
    if (jobs.length !== total_count) return null;
    if (jobs.some((job) => job.head_sha !== head || job.status !== "completed")) return null;
    failed.push(
      ...jobs
        .filter((job) => !["success", "skipped", "neutral"].includes(job.conclusion ?? ""))
        .map((job) => ({ conclusion: job.conclusion, steps: job.steps ?? null })),
    );
  }
  return failed;
}
