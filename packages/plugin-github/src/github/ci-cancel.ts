import { GitHubTokenError } from "../host-fault";
import { z } from "zod";
import { acquireOperationToken } from "./auth";
import type { CiRerunInput } from "./ci-rerun";
import { repoApiPath } from "./client";

export type SupersededCiInput = Omit<CiRerunInput, "prNumber" | "alreadyRerun"> & {
  branch: string;
  previous: string | null;
  sha: string;
};

export type SupersededCiResult = { cancelled: number[]; refused?: string };

const LIVE = new Set(["queued", "in_progress", "waiting", "pending", "requested"]);

const runsSchema = z.object({
  workflow_runs: z.array(
    z.object({
      id: z.number(),
      head_sha: z.string(),
      head_branch: z.string().nullable(),
      status: z.string().nullable(),
    }),
  ),
});

export async function cancelSupersededCiRuns(
  input: SupersededCiInput,
): Promise<SupersededCiResult> {
  const request = (method: "GET" | "POST", path: string, token: string) =>
    input.client.request({
      method,
      path: repoApiPath(input.owner, input.repo, path),
      token,
      signal: input.signal ?? AbortSignal.timeout(30_000),
    });
  const branch = encodeURIComponent(input.branch);
  const listed = await request(
    "GET",
    `/actions/workflows/ci.yml/runs?branch=${branch}&event=push&per_page=100`,
    await acquireOperationToken(input, "merge"),
  );
  if (listed.status === 404) return { cancelled: [] };
  const runs = runsSchema.safeParse(listed.body);
  if (listed.status !== 200 || !runs.success)
    throw new Error(`GitHub did not list the runs of ${input.branch}: status ${listed.status}`);
  const live = runs.data.workflow_runs.filter(
    (run) =>
      run.head_branch === input.branch && run.head_sha !== input.sha && LIVE.has(run.status ?? ""),
  );
  if (live.length === 0) return { cancelled: [] };
  const unknown = live.find((run) => run.head_sha !== input.previous);
  if (unknown)
    return {
      cancelled: [],
      refused: `run ${unknown.id} of an older candidate has no matching Paws publication`,
    };
  const refused = `run ${live.map((run) => run.id).join(", ")} of an older candidate is still live and the GitHub App lacks Actions write permission`;
  const token = await acquireOperationToken(input, "ci_rerun").catch((error: unknown) => {
    if (error instanceof GitHubTokenError && (error.status === 403 || error.status === 422))
      return null;
    throw error;
  });
  if (token === null) return { cancelled: [], refused };
  const cancelled: number[] = [];
  for (const run of live) {
    const response = await request("POST", `/actions/runs/${run.id}/cancel`, token);
    if (response.status === 403) return { cancelled, refused };
    if (response.status === 202) cancelled.push(run.id);
    else if (response.status !== 409)
      throw new Error(`GitHub refused to cancel run ${run.id}: status ${response.status}`);
  }
  return { cancelled };
}
