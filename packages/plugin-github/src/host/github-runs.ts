import { GitHubHttpError } from "../../../../src/plugins/bundled-host";
import { z } from "zod";
import { repoApiPath, rerunFailedCi, splitRepository } from "../github";
import type {
  CheckRun,
  CodeHost,
  HostCall,
  HostCheckRuns,
  HostJob,
  HostRun,
} from "../../../../src/plugins/api";
import { answered, knownOr, parsed, Refusal, type GitHubAccount } from "./github-api";
import { checkState, time } from "./github-state";

const nullable = z.string().nullish();
const runSchema = z.object({
  id: z.number(),
  run_attempt: z.number(),
  path: z.string(),
  event: z.string(),
  head_branch: nullable,
  head_sha: z.string(),
  status: nullable,
  conclusion: nullable,
  run_started_at: nullable,
  updated_at: nullable,
  html_url: z.string(),
  head_repository: z.object({ full_name: z.string() }).nullish(),
});
const stepSchema = z.object({ name: z.string(), status: nullable, conclusion: nullable });
const jobSchema = stepSchema.extend({
  id: z.number(),
  run_attempt: z.number(),
  steps: z.array(stepSchema).nullish(),
});
const EVENTS: ReadonlyMap<string, HostRun["event"]> = new Map([
  ["push", "push"],
  ["pull_request", "change"],
  ["pull_request_target", "change"],
]);
const PAGE_SIZE = 100;
const MAX_PAGES = 10;

const state = ({ status, conclusion }: { status?: string | null; conclusion?: string | null }) =>
  checkState(conclusion?.toUpperCase() ?? null, status?.toUpperCase() ?? null);
const live = (run: HostRun) => run.state === "queued" || run.state === "running";

export function gitHubRuns(
  account: GitHubAccount,
  now: () => number,
): { checkLogs: NonNullable<CodeHost["checkLogs"]>; checkRuns: HostCheckRuns } {
  /* Why: GitHub Actions needs its own token, because the usual one may not read or change a run. */
  const actions = async (repository: string, purpose: "ci_read" | "ci_rerun", call?: HostCall) => {
    call?.signal?.throwIfAborted();
    const { owner, repo } = splitRepository(repository);
    const { client } = await account.app();
    const tokenProvider = await account.provider({ owner, repo });
    const token = await tokenProvider.tokenFor(purpose);
    const send = (method: "GET" | "POST", suffix: string, accept?: "text") =>
      client.request({
        method,
        path: repoApiPath(owner, repo, `/actions${suffix}`),
        token,
        ...(accept ? { accept } : {}),
        ...call,
      });
    return { client, owner, repo, tokenProvider, send };
  };
  /* Invariant: GitHub says how many there are, so a missing one is an error and not a short list. */
  const list = async <K extends "workflow_runs" | "jobs", T>(
    { send }: Awaited<ReturnType<typeof actions>>,
    suffix: string,
    key: K,
    schema: z.ZodType<T>,
  ): Promise<T[]> => {
    const all: T[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const path = `${suffix}${suffix.includes("?") ? "&" : "?"}per_page=${PAGE_SIZE}&page=${page}`;
      const body = parsed(
        await send("GET", path),
        z.object({ total_count: z.number() }).loose(),
        path,
      );
      const entries = z.array(schema).safeParse(body[key]);
      if (!entries.success) throw new Error(`GitHub's answer for ${path} can't be read.`);
      all.push(...entries.data);
      if (all.length === body.total_count) return all;
      if (entries.data.length < PAGE_SIZE) break;
    }
    throw new Error(`GitHub didn't show all entries of ${suffix}.`);
  };
  const runsOf = async (repository: string, commit: string, call?: HostCall) => {
    const github = await actions(repository, "ci_read", call);
    const path = `/runs?head_sha=${encodeURIComponent(commit)}`;
    const runs = await list(github, path, "workflow_runs", runSchema);
    if (runs.some(({ head_sha }) => head_sha !== commit))
      throw new Error("GitHub showed a run of another commit.");
    const ownRun = ({ head_repository }: z.infer<typeof runSchema>) =>
      head_repository?.full_name.toLowerCase() === repository.toLowerCase();
    const shown = runs.map((run): HostRun => ({
      run: { runId: String(run.id) },
      attempt: run.run_attempt,
      workflow: run.path,
      event: EVENTS.get(run.event) ?? "other",
      // Why: A fork can use any branch name, so its branch would pass for one of this repository.
      branch: ownRun(run) ? (run.head_branch ?? null) : null,
      commit: run.head_sha,
      state: state(run),
      startedAt: time(run.run_started_at ?? null),
      completedAt: run.status === "completed" ? time(run.updated_at ?? null) : null,
      url: `${run.html_url}/attempts/${run.run_attempt}`,
    }));
    return { github, runs: shown };
  };

  return {
    checkLogs: (repository, run, call) =>
      answered(now, call, async () => {
        if (!run.jobId)
          throw new Refusal("GitHub keeps one log for each job, and this names none.");
        const { send } = await actions(repository, "ci_read", call);
        const log = await send("GET", `/jobs/${encodeURIComponent(run.jobId)}/logs`, "text");
        if (log.status !== 200) throw new GitHubHttpError(log);
        if (typeof log.body !== "string") throw new Error("GitHub's log can't be read.");
        return log.body;
      }),
    checkRuns: {
      runs: (repository, commit, call) =>
        knownOr(now, call, "the runs", async () => (await runsOf(repository, commit, call)).runs),
      jobs: (repository, { runId }, attempt, call) =>
        knownOr(now, call, "the jobs", async () => {
          const github = await actions(repository, "ci_read", call);
          const path = `/runs/${encodeURIComponent(runId)}/attempts/${attempt}/jobs`;
          const jobs = await list(github, path, "jobs", jobSchema);
          return jobs.map((job): HostJob => ({
            id: String(job.id),
            name: job.name,
            state: state(job),
            steps: job.steps?.map((step) => ({ name: step.name, state: state(step) })) ?? null,
          }));
        }),
      rerunFailed: (repository, commit, call) =>
        answered(now, call, async () => {
          const { github, runs } = await runsOf(repository, commit, call);
          // Why: An older run of the same workflow doesn't count any more, whatever came of it.
          const latest = new Map<string, HostRun>();
          for (const run of runs) {
            const key = `${run.workflow}\n${run.event}`;
            const other = latest.get(key);
            if (!other || Number(run.run.runId) > Number(other.run.runId)) latest.set(key, run);
          }
          const counted = [...latest.values()];
          if (counted.some(live))
            throw new Refusal("Some checks of this commit are still running.");
          const failed = counted.filter((run) => run.state === "failed");
          if (!failed.length) return [];
          const { answer, rerun } = await rerunFailedCi({
            ...github,
            ...call,
            candidate: { head: commit, runs: failed.map(({ run }) => Number(run.runId)) },
            alreadyRerun: async () => false,
          });
          if (!rerun) throw new Refusal(answer);
          return rerun.runIds.map((id): CheckRun => ({ runId: String(id) }));
        }),
      cancel: (repository, runs, call) =>
        answered(now, call, async () => {
          const { send } = await actions(repository, "ci_rerun", call);
          const refused: GitHubHttpError[] = [];
          for (const { runId } of runs) {
            const response = await send("POST", `/runs/${encodeURIComponent(runId)}/cancel`);
            // Why: 409 means that the run is already over.
            if (response.status !== 202 && response.status !== 409)
              refused.push(new GitHubHttpError(response));
          }
          if (refused[0]) throw refused[0];
          return null;
        }),
    },
  };
}
