import { inflateRawSync } from "node:zlib";
import { z } from "zod";
import { isTransient } from "../core";
import { journalCaught } from "../journal";
import { acquireOperationToken } from "./auth";
import type { CiRerunInput } from "./ci-rerun";
import { repoApiPath } from "./client";
import { GitHubHttpError } from "./types";

export const CI_TEST_SHARDS: readonly string[] = [
  ...Array.from({ length: 6 }, (_, i) => `test (${i + 1}/6)`),
  ...Array.from({ length: 6 }, (_, i) => `test (postgres ${i + 1}/6)`),
];

export type CandidateCiResult =
  | { state: "pending" }
  | { state: "passed"; run: number }
  | { state: "failed"; run: number; attempt: number; jobs: string[] }
  | { state: "interrupted"; run: number; attempt: number; reason: string }
  | { state: "unusable"; reason: string };

export type CandidateCiInput = Omit<CiRerunInput, "prNumber" | "alreadyRerun"> & {
  sha: string;
  after?: { run: number; attempt: number };
};

const FAILED = new Set(["failure", "timed_out", "startup_failure", "action_required"]);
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
  input: Omit<CandidateCiInput, "sha" | "after">,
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

const nullable = z.string().nullable();
const runSchema = z.object({ id: z.number(), run_attempt: z.number(), head_sha: z.string() });
const runsSchema = z.object({
  workflow_runs: z.array(
    runSchema.extend({ head_branch: nullable, status: nullable, conclusion: nullable }),
  ),
});

const artifactsSchema = z.object({
  artifacts: z.array(z.object({ id: z.number(), name: z.string() })),
});

const jobResultSchema = z.object({ name: z.string(), conclusion: nullable });
const jobsSchema = z.object({
  total_count: z.number(),
  jobs: z.array(
    jobResultSchema.extend({
      run_id: z.number(),
      run_attempt: z.number().optional(),
      head_sha: z.string(),
      status: z.string(),
    }),
  ),
});

const receiptSchema = z.object({
  sha: z.string(),
  run_id: z.number(),
  run_attempt: z.number(),
  jobs: z.array(jobResultSchema),
});

function passedTestJobs(body: unknown, run: z.infer<typeof runSchema>): boolean {
  const parsed = jobsSchema.safeParse(body);
  if (!parsed.success || parsed.data.jobs.length !== parsed.data.total_count) return false;
  const { jobs } = parsed.data;
  return CI_TEST_SHARDS.every((name) => {
    const [job, duplicate] = jobs.filter((each) => each.name === name);
    return (
      job !== undefined &&
      duplicate === undefined &&
      job.run_id === run.id &&
      job.run_attempt === run.run_attempt &&
      job.head_sha === run.head_sha &&
      job.status === "completed" &&
      job.conclusion === "success"
    );
  });
}

export async function candidateCiResult(input: CandidateCiInput): Promise<CandidateCiResult> {
  const token = await acquireOperationToken(input, "merge");
  const get = async (path: string, accept?: "zip") => {
    const response = await input.client.request({
      method: "GET",
      path: repoApiPath(input.owner, input.repo, path),
      token,
      signal: input.signal ?? AbortSignal.timeout(30_000),
      ...(accept ? { accept } : {}),
    });
    const error = new GitHubHttpError(response);
    if (response.status !== 200 && isTransient(error)) throw error;
    return response;
  };
  const unusable = (reason: string): CandidateCiResult => ({ state: "unusable", reason });
  const listed = await get(
    `/actions/workflows/ci.yml/runs?head_sha=${input.sha}&event=push&per_page=100`,
  );
  const runs = runsSchema.safeParse(listed.body);
  if (listed.status !== 200 || !runs.success) return unusable("GitHub did not list workflow runs");
  const run = runs.data.workflow_runs
    .filter((each) => each.head_sha === input.sha && each.head_branch?.startsWith("paws-ci/"))
    .sort((a, b) => b.id - a.id)[0];
  if (!run || (input.after?.run === run.id && run.run_attempt <= input.after.attempt))
    return { state: "pending" };
  const interruption = run.conclusion === "cancelled" || run.conclusion === "timed_out";
  if (run.status === "completed" && interruption)
    return {
      state: "interrupted",
      run: run.id,
      attempt: run.run_attempt,
      reason: `CI run ${run.id} was ${run.conclusion === "cancelled" ? "cancelled" : "timed out"}`,
    };
  if (run.status === "queued") return { state: "pending" };
  const jobs = await get(`/actions/runs/${run.id}/jobs?filter=latest&per_page=100`);
  if (jobs.status === 200 && passedTestJobs(jobs.body, run))
    return { state: "passed", run: run.id };
  if (run.status !== "completed") return { state: "pending" };
  const found = await get(`/actions/runs/${run.id}/artifacts?name=ci-result`);
  const artifacts = artifactsSchema.safeParse(found.body);
  if (found.status !== 200 || !artifacts.success) return unusable("GitHub did not list artifacts");
  const artifact = artifacts.data.artifacts.find((each) => each.name === "ci-result");
  if (!artifact) return unusable(`CI run ${run.id} has no ci-result artifact`);
  const archive = await get(`/actions/artifacts/${artifact.id}/zip`, "zip");
  const receipt = receiptSchema.safeParse(
    archive.status === 200 ? zipJson(archive.body, "ci-result.json") : null,
  );
  if (!receipt.success) return unusable(`the ci-result artifact of CI run ${run.id} is unreadable`);
  const result = receipt.data;
  if (result.sha !== input.sha) return unusable(`the ci-result artifact tested ${result.sha}`);
  if (result.run_id !== run.id || result.run_attempt !== run.run_attempt)
    return unusable(`the ci-result artifact belongs to another attempt of CI run ${run.id}`);
  if (result.jobs.length === 0)
    return unusable(`the ci-result artifact of CI run ${run.id} lists no jobs`);
  const shards = CI_TEST_SHARDS.map((name) => result.jobs.filter((job) => job.name === name));
  const failed = shards.flat().filter((job) => FAILED.has(job.conclusion ?? ""));
  if (failed.length > 0)
    return {
      state: "failed",
      run: run.id,
      attempt: run.run_attempt,
      jobs: failed.map((job) => job.name),
    };
  const missing = CI_TEST_SHARDS.filter(
    (_, i) => shards[i]!.length !== 1 || shards[i]![0]!.conclusion !== "success",
  );
  if (missing.length > 0) return unusable(`CI did not pass ${missing.join(", ")}`);
  return { state: "passed", run: run.id };
}

function zipJson(body: unknown, name: string): unknown {
  if (!(body instanceof Uint8Array)) return null;
  try {
    const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
    let end = body.length - 22;
    while (view.getUint32(end, true) !== 0x06054b50) end--;
    let at = view.getUint32(end + 16, true);
    for (let i = 0; i < view.getUint16(end + 10, true); i++) {
      const length = view.getUint16(at + 28, true);
      if (new TextDecoder().decode(body.subarray(at + 46, at + 46 + length)) === name) {
        const local = view.getUint32(at + 42, true);
        const start =
          local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
        const data = body.subarray(start, start + view.getUint32(at + 20, true));
        const stored = view.getUint16(at + 10, true) === 0;
        return JSON.parse(new TextDecoder().decode(stored ? data : inflateRawSync(data)));
      }
      at += 46 + length + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
    }
  } catch (error) {
    journalCaught(error, "ci-result.zipJson", null);
  }
  return null;
}
