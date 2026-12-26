import { z } from "zod";
import { parseJunit, type CiProvenance } from "../closeout-spec";
import { cleanLogLines, JOB_KIND } from "../core";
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
import type { CodeHost, HostCall, HostRun, Known } from "../plugins";
import { redactAgentText } from "../runner-protocol";
import { CI_WORKFLOW, newestRun } from "./candidate-ci";
import { ciBranch, worktreeBranch } from "./sources";

const suite = z.object({
  id: z.number(),
  head_sha: z.string().regex(/^[0-9a-f]{40}$/i),
  head_branch: z.string().nullish(),
  app: z.object({ slug: z.literal("github-actions") }).nullish(),
});
const activeJobReads = new Set<string>();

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

type BranchItem = Parameters<typeof worktreeBranch>[0];

function branchItems<T extends BranchItem>(items: readonly T[], ref: string | null): T[] {
  return items.filter((item) => ref === ciBranch(item) || ref === worktreeBranch(item));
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
  codeHost: (repository: string) => CodeHost | null,
): JobHandler {
  return async (job, context) => {
    const parsed = itemCiSuite.safeParse(job.payload);
    if (!parsed.success) return;
    if (!(await store.run((q) => releaseJobKeySteps(q, job)))) return;
    await recordItemCi(store, parsed.data, codeHost, context.signal);
  };
}

// Why: An answer that can't be read is no result, so the job reads it again.
function known<T>(answer: Known<T>): T {
  if (answer.known) return answer.value;
  throw new Error(answer.reason);
}

const isoTime = (at: number) => new Date(at).toISOString().replace(".000Z", "Z");

export async function recordItemCi(
  store: Db,
  found: ItemCiSuite,
  codeHost: (repository: string) => CodeHost | null,
  abort?: AbortSignal,
) {
  const { repository, head, branch } = found;
  const [owner, repo] = repository.split("/") as [string, string];
  const openItems = await store.run((q) => ciRunItemsSteps(q, owner, repo));
  if (openItems.length === 0 || (branch && branchItems(openItems, branch).length === 0)) return;
  const host = codeHost(repository);
  if (!host?.checkRuns) return;
  const signal = AbortSignal.any([
    AbortSignal.timeout(ITEM_CI_DEADLINE_MS),
    ...(abort ? [abort] : []),
  ]);
  const runs = known(await host.checkRuns.runs(repository, head, { signal })).filter(
    (run) => run.workflow.split("@")[0] === CI_WORKFLOW && (!branch || run.branch === branch),
  );
  for (const event of ["push", "change"] as const) {
    const run = newestRun(runs.filter((one) => one.event === event && recorded(one, openItems)));
    if (run) await recordRun(store, host, repository, run, openItems, { signal });
  }
}

type OpenItem = BranchItem & { id: string };

function recorded(run: HostRun, items: readonly OpenItem[]): boolean {
  if (run.event === "push") return run.branch?.startsWith("paws-ci/") === true;
  return (
    run.branch?.startsWith("paws/") === true ||
    items.some((item) => item.linkedPull?.headBranch === run.branch)
  );
}

async function recordRun(
  store: Db,
  host: CodeHost,
  repository: string,
  run: HostRun,
  openItems: readonly OpenItem[],
  call: HostCall,
) {
  const items = branchItems(openItems, run.branch);
  const runId = Number(run.run.runId);
  if (items.length === 0 || !Number.isSafeInteger(runId)) return;
  const failed = run.state === "failed";
  const checks = failed ? known(await host.checks(repository, run.commit, call)) : [];
  const ownFailures = checks.filter(
    (check) => check.state === "failed" && check.run?.runId === run.run.runId,
  );
  const cancelled = new Set(
    ownFailures.flatMap((check) => (check.cancelled ? [check.run?.jobId] : [])),
  );
  const completedAt = run.completedAt === null ? null : isoTime(run.completedAt);
  const row: Omit<CiRun, "itemId"> = {
    head: run.commit,
    kind: run.event === "push" ? "candidate" : "pull_request",
    runId,
    attempt: run.attempt,
    ...runResult(run, cancelled.size > 0 && cancelled.size === ownFailures.length),
    updatedAt: completedAt ?? isoTime(run.startedAt ?? Date.now()),
    completedAt,
    url: run.url,
    failedJobs: null,
  };
  const itemIds = items.map((item) => item.id);
  await store.run((q) => recordCiRunSteps(q, row, itemIds));
  if (!row.completedAt) return;
  const attempt = `${repository.toLowerCase()}:${row.runId}:${row.attempt}`;
  if (activeJobReads.has(attempt)) return;
  activeJobReads.add(attempt);
  let failedJobs: CiFailedJob[] | null | undefined;
  try {
    failedJobs = await store.run((q) => ciRunJobsSteps(q, row, itemIds));
    if (failedJobs === undefined) return;
    if (failedJobs === null) {
      const jobs = known(await host.checkRuns!.jobs(repository, run.run, run.attempt, call));
      failedJobs = jobs
        .filter(({ id, state }) => state === "failed" && !cancelled.has(id))
        .map(({ id, name }) => ({
          id: Number(id),
          name,
          tests: /^test(?:\s|$)/i.test(name) ? null : [],
        }));
    }
    const saved = failedJobs;
    await store.run((q) => saveCiRunJobsSteps(q, row, itemIds, saved));
  } finally {
    activeJobReads.delete(attempt);
  }
  for (const job of failedJobs) {
    if (
      job.tests !== null ||
      !(await store.transaction((q) => updateCiJobLogSteps(q, row, itemIds, job.id, [])))
    )
      continue;
    const tests = await testsFromLog(host, repository, run, String(job.id), call);
    if (tests.length)
      await store.transaction((q) => updateCiJobLogSteps(q, row, itemIds, job.id, tests));
  }
}

const CONCLUSIONS: Partial<Record<HostRun["state"], string>> = {
  passed: "success",
  failed: "failure",
  skipped: "skipped",
};

function runResult(run: HostRun, cancelled: boolean): Pick<CiRun, "status" | "conclusion"> {
  if (run.state === "queued") return { status: "queued", conclusion: null };
  if (run.completedAt === null) return { status: "in_progress", conclusion: null };
  const conclusion = cancelled ? "cancelled" : (CONCLUSIONS[run.state] ?? null);
  return { status: "completed", conclusion };
}

export async function ciFailureDetails(
  host: CodeHost,
  repository: string,
  head: string,
  ci: CiProvenance,
  abort?: AbortSignal,
): Promise<string[]> {
  if (ci.run === null || !host.checkRuns) return [];
  const signal = AbortSignal.any([AbortSignal.timeout(8_000), ...(abort ? [abort] : [])]);
  const runs = await host.checkRuns.runs(repository, head, { signal });
  const run = runs.known && runs.value.find(({ url }) => url === ci.run);
  const jobs = run && (await host.checkRuns.jobs(repository, run.run, run.attempt, { signal }));
  if (!run || !jobs || !jobs.known) return [];
  const failed = new Set(
    ci.checks.filter((check) => check.conclusion !== "success").map((check) => check.name),
  );
  const details = await Promise.all(
    jobs.value
      .filter((job) => failed.has(job.name))
      .map(async (job) => {
        const tests = await testsFromLog(host, repository, run, job.id, { signal });
        return tests.map(
          ({ name, location }) => `- ${job.name}: ${name}${location ? ` (${location})` : ""}`,
        );
      }),
  );
  return details.flat();
}

async function testsFromLog(
  host: CodeHost,
  repository: string,
  { run }: HostRun,
  jobId: string,
  call: HostCall,
) {
  const log = await host.checkLogs?.(repository, { ...run, jobId }, call);
  return log?.state === "ready" ? failingTests(log.value) : [];
}

function failingTests(log: string) {
  const clean = cleanLogLines(redactAgentText(log, [])).join("\n");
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
