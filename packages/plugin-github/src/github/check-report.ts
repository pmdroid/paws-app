import { z } from "zod";
import { GitHubHttpError, GitHubTokenError, type GitHubResponse } from "../host-fault";
import type { CheckReport } from "../../../../src/plugins/api";
import { host } from "../runtime";
import { repoApiPath } from "./client";
import type { GitHubClient } from "./types";

const ROW_NAME = "Paws";
const MAX_SUMMARY_LENGTH = 65_535;
const PAGE_SIZE = 100;
const MAX_PAGES = 10;
const CONCLUSIONS = { passed: "success", failed: "failure", not_needed: "skipped" } as const;

const runSchema = z.object({
  id: z.number(),
  status: z.string(),
  external_id: z.string().nullish(),
  html_url: z.string().nullish(),
});
const runsSchema = z.object({ total_count: z.number(), check_runs: z.array(runSchema) });
type Run = z.infer<typeof runSchema>;

type Target = {
  client: GitHubClient;
  owner: string;
  repo: string;
  token: string;
  appId: string;
  signal?: AbortSignal;
};

export function checkReportProblem({ text }: Pick<CheckReport, "text">): string | null {
  return text.length > MAX_SUMMARY_LENGTH
    ? `The report has ${text.length} characters, and GitHub takes at most ${MAX_SUMMARY_LENGTH}.`
    : null;
}

const missingPermission = (owner: string, repo: string) =>
  `The GitHub App may not write checks on ${owner}/${repo}. Give it the Checks permission with Read and write access and accept the App's new permissions on the installation.`;

/* Why: GitHub refuses the whole token when the installation never granted one of its permissions. */
export function checkReportSignInProblem(
  error: unknown,
  { owner, repo }: Pick<Target, "owner" | "repo">,
): string | null {
  if (!(error instanceof GitHubTokenError) || error.code !== "refused") return null;
  return /permissions requested are not granted|^checks permission/i.test(
    error.body?.message ?? error.message,
  )
    ? missingPermission(owner, repo)
    : null;
}

export function writeCheckReport(
  { owner, repo }: Pick<Target, "owner" | "repo">,
  report: CheckReport,
  signal: AbortSignal | undefined,
  signIn: (signal: AbortSignal) => Promise<Pick<Target, "client" | "token" | "appId">>,
): Promise<{ url: string | null }> {
  const row = JSON.stringify([owner.toLowerCase(), repo.toLowerCase(), report.commit, report.key]);
  // Invariant: Two reports for one row never look for it at the same time, or both would create it.
  return host().inTurn(`check-report:${row}`, signal, async (turn) => {
    const { client, token, appId } = await signIn(turn.signal);
    const target = { client, token, appId, owner, repo, signal: turn.signal };
    const last = await newestRun(target, report);
    // Why: GitHub shows the newest run of a name, and a finished one isn't opened again.
    const reopened = report.state === "running" && last?.status === "completed";
    const written = await turn.change(() =>
      answeredBy(
        last && !reopened
          ? send(target, "PATCH", `/check-runs/${last.id}`, body(target, report))
          : send(target, "POST", "/check-runs", {
              name: ROW_NAME,
              head_sha: report.commit,
              external_id: report.key,
              ...body(target, report),
            }),
      ),
    );
    if (written instanceof GitHubHttpError) throw written;
    if (written.status !== 200 && written.status !== 201) throw refusal(target, report, written);
    return { url: read(written, runSchema).html_url ?? null };
  });
}

/* Why: With a status below 500 GitHub did nothing, such as for too many requests.
 * After any other error the row may still change.
 */
async function answeredBy(request: Promise<GitHubResponse>) {
  try {
    return await request;
  } catch (error) {
    if (error instanceof GitHubHttpError && error.status < 500) return error;
    throw error;
  }
}

function body({ owner, repo }: Pick<Target, "owner" | "repo">, report: CheckReport) {
  const { title, text, url, startedAt } = report;
  return {
    ...(report.state === "running"
      ? { status: "in_progress" }
      : {
          status: "completed",
          conclusion: CONCLUSIONS[report.state],
          completed_at: new Date(report.completedAt).toISOString(),
        }),
    started_at: new Date(startedAt).toISOString(),
    output: { title, summary: text },
    // Why: GitHub keeps the old link when an update names none, so a row without an address gets its commit's checks.
    details_url: url?.startsWith("https://")
      ? url
      : `https://github.com/${owner}/${repo}/commit/${report.commit}/checks`,
  };
}

async function newestRun(target: Target, report: CheckReport): Promise<Run | null> {
  const query = new URLSearchParams({
    check_name: ROW_NAME,
    app_id: target.appId,
    filter: "all",
    per_page: String(PAGE_SIZE),
  });
  let newest: Run | null = null;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const suffix = `/commits/${encodeURIComponent(report.commit)}/check-runs?${query}&page=${page}`;
    const response = await send(target, "GET", suffix);
    if (response.status === 404) throw await notFound(target, report, response);
    if (response.status !== 200) throw refusal(target, report, response);
    const { total_count: total, check_runs: runs } = read(response, runsSchema);
    for (const run of runs)
      if (run.external_id === report.key && run.id > (newest?.id ?? 0)) newest = run;
    if (runs.length < PAGE_SIZE || page * PAGE_SIZE >= total) return newest;
  }
  throw new Error(`GitHub has more check runs of ${report.commit} than Paws reads.`);
}

/* Why: GitHub answers 404 for a commit that it doesn't know and for a repository that the app can't see. */
async function notFound(
  target: Target,
  { commit }: CheckReport,
  response: GitHubResponse,
): Promise<GitHubHttpError> {
  const name = `${target.owner}/${target.repo}`;
  const repository = await send(target, "GET", "");
  if (repository.status === 200)
    return new GitHubHttpError(response, `${name} has no commit ${commit}.`);
  return repository.status === 404
    ? new GitHubHttpError(response, `The GitHub App can't see ${name}. Install it there.`)
    : new GitHubHttpError(repository);
}

function send(
  { client, owner, repo, token, signal }: Target,
  method: "GET" | "POST" | "PATCH",
  suffix: string,
  content?: unknown,
): Promise<GitHubResponse> {
  return client.request({
    method,
    path: repoApiPath(owner, repo, suffix),
    token,
    ...(content === undefined ? {} : { body: content }),
    ...(signal ? { signal } : {}),
  });
}

function read<T>(response: GitHubResponse, schema: z.ZodType<T>): T {
  const answer = schema.safeParse(response.body);
  if (!answer.success) throw new Error("GitHub's answer for the check report can't be read.");
  return answer.data;
}

function refusal(
  { owner, repo }: Target,
  { commit }: CheckReport,
  response: GitHubResponse,
): GitHubHttpError {
  const error = new GitHubHttpError(response);
  if (error.code !== "refused") return error;
  if (error.status === 403) return new GitHubHttpError(response, missingPermission(owner, repo));
  if (error.status === 422 && /no commit found/i.test(error.message))
    return new GitHubHttpError(response, `${owner}/${repo} has no commit ${commit}.`);
  return error;
}
