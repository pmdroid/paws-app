import { z } from "zod";
import { parseJunit, type CiProvenance } from "../closeout-spec";
import {
  ciRunItemsSteps,
  ciRunJobsSteps,
  saveCiRunJobsSteps,
  recordCiRunSteps,
  updateCiJobLogSteps,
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
import { journal, journalCaught } from "../journal";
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

export const ITEM_CI_DEADLINE_MS = 8_000;
const MAX_ACTIVE = 4;
const MAX_WAITING = 200;
const repositoryName = z
  .string()
  .regex(/^[\w-]+\/[\w.-]+$/)
  .refine((name) => !/\/\.{1,2}$/.test(name));

function deliveryKey(event: string, payload: unknown): string | symbol {
  const body = payload as {
    repository?: { full_name?: unknown };
    check_suite?: unknown;
    check_run?: { check_suite?: { id?: unknown }; head_sha?: unknown };
  };
  const repository = repositoryName.safeParse(body?.repository?.full_name);
  const check = suite.safeParse(
    event === "check_suite"
      ? body?.check_suite
      : { id: body?.check_run?.check_suite?.id, head_sha: body?.check_run?.head_sha },
  );
  if (repository.success && check.success)
    return JSON.stringify([repository.data.toLowerCase(), check.data.id, check.data.head_sha]);
  return Symbol();
}

export function createItemCiQueue(record: (event: string, payload: unknown) => Promise<void>) {
  const waiting = new Map<string | symbol, { event: string; payload: unknown }>();
  let running = 0;
  let drain: PromiseWithResolvers<void> | undefined;

  function startNext() {
    const next = waiting.entries().next().value;
    if (!next || running === MAX_ACTIVE) return;
    const [key, { event, payload }] = next;
    waiting.delete(key);
    running++;
    const finish = () => {
      running--;
      startNext();
      if (running === 0) {
        drain?.resolve();
        drain = undefined;
      }
    };
    void Promise.resolve()
      .then(() => record(event, payload))
      .then(finish, (error: unknown) => {
        journalCaught(error, "mergeJobs.itemCi", null);
        finish();
      });
  }

  return {
    enqueue(event: string, payload: unknown): void {
      if (event !== "check_suite" && event !== "check_run") return;
      const key = deliveryKey(event, payload);
      const queued = waiting.get(key);
      if (queued) {
        if (queued.event === "check_run" && event === "check_suite")
          waiting.set(key, { event, payload });
        return;
      }
      if (waiting.size === MAX_WAITING) {
        journal("mergeJobs.itemCi: dropped delivery because the CI recording queue is full");
        return;
      }
      waiting.set(key, { event, payload });
      drain ??= Promise.withResolvers<void>();
      startNext();
    },
    idle: () => drain?.promise ?? Promise.resolve(),
  };
}

export async function recordItemCiDelivery(
  store: Db,
  event: string,
  payload: unknown,
  binding: (repository: string) => GitHubBinding | null,
) {
  if (event !== "check_suite") return;
  const body = payload as {
    repository?: { full_name?: string };
    check_suite?: unknown;
  };
  const repository = body?.repository?.full_name;
  const check = suite.safeParse(body?.check_suite);
  if (
    typeof repository !== "string" ||
    !/^[\w-]+\/[\w.-]+$/.test(repository) ||
    /\/\.{1,2}$/.test(repository) ||
    !check.success
  )
    return;
  const { id, head_sha: head, head_branch: branch } = check.data;
  const [owner, repo] = repository.split("/") as [string, string];
  const openItems = await store.run((q) => ciRunItemsSteps(q, owner, repo));
  const matches = (ref: string | null) =>
    openItems.filter(
      (item) => ref === ciBranchForIssue(taskBranchKey(item)) || ref === worktreeBranch(item),
    );
  if (openItems.length === 0 || (branch && matches(branch).length === 0)) return;
  const github = binding(repository);
  if (!github) return;
  const token = await acquireOperationToken({ ...github, owner, repo }, "ci_read");
  const signal = AbortSignal.timeout(ITEM_CI_DEADLINE_MS);
  const get = async (path: string, accept?: "text") => {
    const response = await github.client.request({
      method: "GET",
      path: `/repos/${repository}/actions/${path}`,
      token,
      accept,
      signal,
    });
    return response.status === 200 ? response.body : null;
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
  const items = matches(run.head_branch);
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
    const found = failedJobs;
    await store.run((q) => saveCiRunJobsSteps(q, row, itemIds, found));
    failed = found;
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
