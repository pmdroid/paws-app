import { z } from "zod";
import { parseJunit } from "../closeout-spec";
import {
  ciRunItemsSteps,
  finishCiRunSteps,
  recordCiRunSteps,
  type CiFailedJob,
  type CiRun,
  type Db,
} from "../db";
import {
  acquireOperationToken,
  ciBranchForIssue,
  cleanLogLines,
  type GitHubBinding,
} from "../github";
import { journalCaught } from "../journal";
import { redactAgentText } from "../runner-protocol";
import { taskBranchKey, worktreeBranch } from "./sources";

const repoName = z
  .string()
  .regex(/^[\w-]+\/[\w.-]+$/)
  .refine((name) => !/\/\.{1,2}$/.test(name));
const suite = z.object({
  id: z.number(),
  head_sha: z.string().regex(/^[0-9a-f]{40}$/i),
  head_branch: z.string().nullish(),
  app: z.object({ slug: z.literal("github-actions") }).nullish(),
});
const workflows = z.object({
  workflow_runs: z.array(
    z.object({
      id: z.number(),
      check_suite_id: z.number(),
      event: z.string(),
      run_attempt: z.number(),
      head_branch: z.string().nullable(),
      head_sha: z.string(),
      status: z.string(),
      conclusion: z.string().nullable(),
      updated_at: z.iso.datetime(),
      head_repository: z.object({ full_name: z.string() }).nullable(),
    }),
  ),
});
const jobs = z.object({
  jobs: z.array(z.object({ id: z.number(), name: z.string(), conclusion: z.string().nullable() })),
});

export async function recordItemCiDelivery(
  store: Db,
  event: string,
  payload: unknown,
  binding: (repository: string) => GitHubBinding | null,
) {
  if (event !== "check_run" && event !== "check_suite") return;
  const body = payload as {
    repository?: { full_name?: string };
    check_suite?: unknown;
    check_run?: { check_suite?: object; head_sha?: string; app?: unknown };
  };
  const repository = repoName.safeParse(body?.repository?.full_name);
  const check = suite.safeParse(
    body?.check_suite ?? {
      ...body?.check_run?.check_suite,
      head_sha: body?.check_run?.head_sha,
      app: body?.check_run?.app,
    },
  );
  if (!repository.success || !check.success) return;
  const { id, head_sha: head, head_branch: branch } = check.data;
  const [owner, repo] = repository.data.split("/") as [string, string];
  const openItems = await store.run((q) => ciRunItemsSteps(q, owner, repo));
  const matches = (ref: string | null) =>
    openItems.filter(
      (item) => ref === ciBranchForIssue(taskBranchKey(item)) || ref === worktreeBranch(item),
    );
  if (openItems.length === 0 || (branch && matches(branch).length === 0)) return;
  const github = binding(repository.data);
  if (!github) return;
  const token = await acquireOperationToken({ ...github, owner, repo }, "merge");
  const signal = AbortSignal.timeout(8_000);
  const get = async (path: string, accept?: "text") => {
    const response = await github.client.request({
      method: "GET",
      path: `/repos/${repository.data}/actions/${path}`,
      token,
      accept,
      signal,
    });
    return response.status === 200 ? response.body : null;
  };
  const runs = workflows.safeParse(
    await get(`workflows/ci.yml/runs?head_sha=${head}&check_suite_id=${id}`),
  );
  if (!runs.success) return;
  const run = runs.data.workflow_runs.find(
    (entry) =>
      entry.check_suite_id === id &&
      entry.head_sha === head &&
      entry.head_repository?.full_name.toLowerCase() === repository.data.toLowerCase(),
  );
  if (!run?.head_branch) return;
  const kind =
    run.event === "push" && run.head_branch.startsWith("paws-ci/")
      ? "candidate"
      : run.event === "pull_request" && run.head_branch.startsWith("paws/")
        ? "pull_request"
        : null;
  const items = matches(run.head_branch);
  if (!kind || items.length === 0) return;
  const row: Omit<CiRun, "itemId"> = {
    head,
    kind,
    runId: run.id,
    attempt: run.run_attempt,
    status: run.status,
    conclusion: run.conclusion,
    updatedAt: run.updated_at,
    completedAt: run.status === "completed" ? run.updated_at : null,
    url: `https://github.com/${repository.data}/actions/runs/${run.id}/attempts/${run.run_attempt}`,
    failedJobs: [],
  };
  const claimed = await store.run((q) =>
    recordCiRunSteps(
      q,
      row,
      items.map((item) => item.id),
    ),
  );
  if (!row.completedAt || claimed.length === 0) return;
  const listed = jobs.safeParse(
    await get(`runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`),
  );
  if (!listed.success) return;
  const failed: CiFailedJob[] = [];
  for (const job of listed.data.jobs) {
    if (
      !["failure", "timed_out", "startup_failure", "action_required"].includes(job.conclusion ?? "")
    )
      continue;
    const log = /^test(?:\s|$)/i.test(job.name)
      ? await get(`jobs/${job.id}/logs`, "text").catch((error: unknown) => {
          journalCaught(error, "itemCi.jobLog", null);
          return null;
        })
      : null;
    failed.push({ name: job.name, tests: typeof log === "string" ? failingTests(log, token) : [] });
  }
  await store.run((q) => finishCiRunSteps(q, row, claimed, failed));
}

function failingTests(log: string, token: string) {
  const clean = cleanLogLines(redactAgentText(log, [token])).join("\n");
  const xml = clean.match(/<(testsuites?)\b[\s\S]*?<\/\1>/)?.[0];
  const junit = xml && parseJunit(xml);
  const location = (text: string) => text.match(/[^\s():]+\.[\w]+:\d+(?=[:\s)]|$)/)?.[0] ?? null;
  if (junit && junit.ok && junit.failures.some((test) => test.name))
    return junit.failures
      .flatMap((test) =>
        test.name
          ? [{ name: test.name, location: location(test.message) ?? test.file ?? null }]
          : [],
      )
      .slice(0, 5);
  const tests = [];
  let at: string | null = null;
  for (const line of clean.split("\n")) {
    if (/\.test\.[\w]+:$/.test(line)) at = null;
    if (line.trimStart().startsWith("at ")) at ??= location(line);
    const failed = line.match(/^\(fail\) (.+?)(?: \[[\d.]+m?s\])?$/);
    if (!failed) continue;
    tests.push({ name: failed[1]!, location: at });
    if (tests.length === 5) break;
    at = null;
  }
  return tests;
}
