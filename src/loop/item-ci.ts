import { z } from "zod";
import { parseJunit, type CiProvenance } from "../closeout-spec";
import { JOB_KIND } from "../core";
import {
  ciRunItemsSteps,
  ciRunJobsSteps,
  enqueueJobOnceSteps,
  releaseJobKeySteps,
  saveCiRunJobsSteps,
  recordCiRunSteps,
  updateCiJobLogSteps,
  type CiFailedJob,
  type CiRun,
  type Db,
  type JobHandler,
  type Q,
  type Steps,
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

const suite = z.object({
  id: z.number(),
  head_sha: z.string().regex(/^[0-9a-f]{40}$/i),
  head_branch: z.string().nullish(),
  app: z.object({ slug: z.literal("github-actions") }).nullish(),
});
const runSchema = z.object({
  id: z.number(),
  check_suite_id: z.number(),
  event: z.string(),
  run_attempt: z.number(),
  head_branch: z.string().nullable(),
  head_sha: z.string(),
  status: z.string(),
  conclusion: z.string().nullable(),
  updated_at: z.iso.datetime(),
  run_started_at: z.iso.datetime().nullish(),
  head_repository: z.object({ full_name: z.string() }).nullable(),
});
const activeJobReads = new Set<string>();
const jobs = z.object({
  jobs: z.array(z.object({ id: z.number(), name: z.string(), conclusion: z.string().nullable() })),
});

const ITEM_CI_DEADLINE_MS = 8_000;
const ITEM_CI_ATTEMPTS = 6;
const repositoryName = z
  .string()
  .regex(/^[\w-]+\/[\w.-]+$/)
  .refine((name) => !/\/\.{1,2}$/.test(name));

export type ItemCiSuite = {
  repository: string;
  suiteId: number;
  head: string;
  branch: string | null;
};

const itemCiSuite = z.object({
  repository: repositoryName,
  suiteId: z.number(),
  head: z.string().regex(/^[0-9a-f]{40}$/i),
  branch: z.string().nullable(),
});

function deliverySuite(event: string, payload: unknown): ItemCiSuite | null {
  const body = payload as {
    repository?: { full_name?: unknown };
    check_suite?: unknown;
    check_run?: { head_sha?: unknown; check_suite?: Record<string, unknown> };
  };
  const source =
    event === "check_suite"
      ? body?.check_suite
      : event === "check_run" && body?.check_run?.check_suite
        ? { head_sha: body.check_run.head_sha, ...body.check_run.check_suite }
        : null;
  if (!source) return null;
  const repository = repositoryName.safeParse(body?.repository?.full_name);
  const check = suite.safeParse(source);
  if (!repository.success || !check.success) return null;
  return {
    repository: repository.data,
    suiteId: check.data.id,
    head: check.data.head_sha,
    branch: check.data.head_branch ?? null,
  };
}

type BranchItem = Parameters<typeof worktreeBranch>[0] & Parameters<typeof taskBranchKey>[0];

function branchItems<T extends BranchItem>(items: readonly T[], ref: string | null): T[] {
  return items.filter(
    (item) => ref === ciBranchForIssue(taskBranchKey(item)) || ref === worktreeBranch(item),
  );
}

export function* enqueueItemCiSteps(
  q: Q,
  event: string,
  body: unknown,
  now: number,
): Steps<boolean> {
  const found = deliverySuite(event, body);
  if (!found) return false;
  const [owner, repo] = found.repository.split("/") as [string, string];
  const items = yield* ciRunItemsSteps(q, owner, repo);
  if (items.length === 0 || (found.branch && branchItems(items, found.branch).length === 0))
    return false;
  const enqueued = yield* enqueueJobOnceSteps(q, {
    queue: JOB_KIND.ciHistory,
    jobKey: `ci-history:${found.repository.toLowerCase()}:${found.suiteId}:${found.head.toLowerCase()}`,
    payload: found,
    maxAttempts: ITEM_CI_ATTEMPTS,
    now,
  });
  return enqueued.inserted;
}

export function itemCiJob(
  store: Db,
  binding: (repository: string) => GitHubBinding | null,
): JobHandler {
  return async (job, context) => {
    const parsed = itemCiSuite.safeParse(job.payload);
    if (!parsed.success) return;
    if (!(await store.run((q) => releaseJobKeySteps(q, job)))) return;
    await recordItemCi(store, parsed.data, binding, context.signal);
  };
}

class ItemCiReadError extends Error {
  constructor(
    path: string,
    readonly status: number,
  ) {
    super(`GitHub Actions read ${path} returned HTTP ${status}`);
  }
}

export async function recordItemCi(
  store: Db,
  found: ItemCiSuite,
  binding: (repository: string) => GitHubBinding | null,
  abort?: AbortSignal,
) {
  const { repository, suiteId: id, head, branch } = found;
  const [owner, repo] = repository.split("/") as [string, string];
  const openItems = await store.run((q) => ciRunItemsSteps(q, owner, repo));
  if (openItems.length === 0 || (branch && branchItems(openItems, branch).length === 0)) return;
  const github = binding(repository);
  if (!github) return;
  const token = await acquireOperationToken({ ...github, owner, repo }, "ci_read");
  const signal = AbortSignal.any([
    AbortSignal.timeout(ITEM_CI_DEADLINE_MS),
    ...(abort ? [abort] : []),
  ]);
  const get = async (path: string, accept?: "text") => {
    const response = await github.client.request({
      method: "GET",
      path: `/repos/${repository}/actions/${path}`,
      token,
      accept,
      signal,
    });
    if (response.status === 404) return null;
    if (response.status !== 200)
      throw new ItemCiReadError(path.replace(/\?.*$/, ""), response.status);
    return response.body;
  };
  const runs = z.object({ workflow_runs: z.array(runSchema) });
  const result = runs.safeParse(
    await get(`workflows/ci.yml/runs?head_sha=${head}&check_suite_id=${id}`),
  );
  if (!result.success) return;
  const run = result.data.workflow_runs.find(
    (entry) =>
      entry.check_suite_id === id &&
      entry.head_sha === head &&
      entry.head_repository?.full_name.toLowerCase() === repository.toLowerCase(),
  );
  if (!run?.head_branch) return;
  const kind =
    run.event === "push" && run.head_branch.startsWith("paws-ci/")
      ? "candidate"
      : run.event === "pull_request" &&
          (run.head_branch.startsWith("paws/") ||
            openItems.some((item) => item.linkedPull?.headBranch === run.head_branch))
        ? "pull_request"
        : null;
  const items = branchItems(openItems, run.head_branch);
  if (!kind || items.length === 0) return;
  const row: Omit<CiRun, "itemId"> = {
    head,
    kind,
    runId: run.id,
    attempt: run.run_attempt,
    status: run.status,
    conclusion: run.conclusion,
    updatedAt:
      run.status === "in_progress" ? (run.run_started_at ?? run.updated_at) : run.updated_at,
    completedAt: run.status === "completed" ? run.updated_at : null,
    url: `https://github.com/${repository}/actions/runs/${run.id}/attempts/${run.run_attempt}`,
    failedJobs: null,
  };
  const itemIds = items.map((item) => item.id);
  await store.run((q) => recordCiRunSteps(q, row, itemIds));
  if (!row.completedAt) return;
  const attempt = `${repository.toLowerCase()}:${row.runId}:${row.attempt}`;
  if (activeJobReads.has(attempt)) return;
  activeJobReads.add(attempt);
  let failed: CiFailedJob[];
  try {
    let failedJobs = await store.run((q) => ciRunJobsSteps(q, row, itemIds));
    if (failedJobs === undefined) return;
    if (failedJobs === null) {
      const listed = jobs.safeParse(
        await get(`runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`),
      );
      if (!listed.success) return;
      failedJobs = listed.data.jobs
        .filter((job) =>
          ["failure", "timed_out", "startup_failure", "action_required"].includes(
            job.conclusion ?? "",
          ),
        )
        .map(({ id: jobId, name }) => ({
          id: jobId,
          name,
          tests: /^test(?:\s|$)/i.test(name) ? null : [],
        }));
    }
    const saved = failedJobs;
    await store.run((q) => saveCiRunJobsSteps(q, row, itemIds, saved));
    failed = saved;
  } finally {
    activeJobReads.delete(attempt);
  }
  for (const job of failed) {
    if (
      job.tests !== null ||
      !(await store.transaction((q) => updateCiJobLogSteps(q, row, itemIds, job.id, [])))
    )
      continue;
    const log = await get(`jobs/${job.id}/logs`, "text").catch((error: unknown) => {
      journalCaught(error, "itemCi.jobLog", null);
      return null;
    });
    const tests = typeof log === "string" ? failingTests(log, token) : [];
    if (tests.length)
      await store.transaction((q) => updateCiJobLogSteps(q, row, itemIds, job.id, tests));
  }
}

export async function ciFailureDetails(
  github: GitHubBinding,
  { owner, repo }: { owner: string; repo: string },
  ci: CiProvenance,
  abort?: AbortSignal,
): Promise<string[]> {
  const run =
    /^https:\/\/github\.com\/([^/]+\/[^/]+)\/actions\/runs\/(\d+(?:\/attempts\/\d+)?)$/.exec(
      ci.run ?? "",
    );
  const repository = `${owner}/${repo}`;
  if (run?.[1]?.toLowerCase() !== repository.toLowerCase()) return [];
  const signal = AbortSignal.any([AbortSignal.timeout(8_000), ...(abort ? [abort] : [])]);
  const token = await acquireOperationToken({ ...github, owner, repo }, "ci_read");
  const get = (path: string, accept?: "text") =>
    github.client.request({
      method: "GET",
      path: `/repos/${repository}/actions/${path}`,
      token,
      accept,
      signal,
    });
  const listed = await get(`runs/${run[2]}/jobs?per_page=100`);
  const parsed = jobs.safeParse(listed.status === 200 ? listed.body : null);
  if (!parsed.success) return [];
  const failed = new Set(
    ci.checks.filter((check) => check.conclusion !== "success").map((check) => check.name),
  );
  const details = await Promise.all(
    parsed.data.jobs
      .filter((job) => failed.has(job.name))
      .map(async (job) => {
        const log = await get(`jobs/${job.id}/logs`, "text").catch((error: unknown) => {
          journalCaught(error, "itemCi.jobLog", null);
          return null;
        });
        const tests =
          log?.status === 200 && typeof log.body === "string" ? failingTests(log.body, token) : [];
        return tests.map(
          ({ name, location }) => `- ${job.name}: ${name}${location ? ` (${location})` : ""}`,
        );
      }),
  );
  return details.flat();
}

function failingTests(log: string, token: string) {
  const clean = cleanLogLines(redactAgentText(log, [token])).join("\n");
  const xml = clean.match(/<(testsuites?)\b[\s\S]*?<\/\1>/)?.[0];
  const junit = xml && parseJunit(xml);
  const frames = (text: string) =>
    [...text.matchAll(/[^\s():]+\.[\w]+:\d+(?=[:\s)]|$)/gm)].map(([frame]) => frame);
  const inFile = (frame: string, file: string | null | undefined) => {
    const path = frame.replace(/:\d+$/, "");
    return !file || path === file || path.endsWith(`/${file}`);
  };
  const owner = (found: string[], file: string | null | undefined) =>
    found.find((frame) => inFile(frame, file)) ?? file ?? found[0] ?? null;
  if (junit && junit.ok && junit.failures.some((test) => test.name))
    return junit.failures
      .flatMap((test) =>
        test.name ? [{ name: test.name, location: owner(frames(test.message), test.file) }] : [],
      )
      .slice(0, 5);
  const tests = [];
  let found: string[] = [];
  let file: string | null = null;
  for (const line of clean.split("\n")) {
    if (/\.test\.[\w]+:$/.test(line)) {
      found = [];
      file = line.trim().slice(0, -1);
    }
    if (line.trimStart().startsWith("at ")) found.push(...frames(line).slice(0, 1));
    const failed = line.match(/^\(fail\) (.+?)(?: \[[\d.]+m?s\])?$/);
    if (!failed) continue;
    tests.push({ name: failed[1]!, location: owner(found, file) });
    found = [];
    if (tests.length === 5) break;
  }
  return tests;
}
