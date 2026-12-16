import { AsyncLocalStorage } from "node:async_hooks";
import { journalCaught } from "../journal";
import { incrementCounter } from "../metrics";
import { parse } from "yaml";
import { z } from "zod";
import {
  acquireOperationToken,
  type GitHubCredentialInput,
  type GitHubTokenProvider,
} from "./auth";
import { githubCaller } from "./call-metrics";
import type { CiJobStep } from "./ci-result";
import { githubRateLimitResetAt, repoApiPath } from "./client";
import { GitHubHttpError, type CiCheck, type CiCheckState, type GitHubClient } from "./types";

const pageInfoSchema = z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() });

type PageInfo = z.infer<typeof pageInfoSchema>;

const contextsSchema = z.object({
  pageInfo: pageInfoSchema,
  nodes: z.array(
    z
      .object({
        name: z.string().optional(),
        status: z.string().optional(),
        conclusion: z.string().nullable().optional(),
        detailsUrl: z.string().nullable().optional(),
        startedAt: z.string().nullable().optional(),
        completedAt: z.string().nullable().optional(),
        databaseId: z.number().nullable().optional(),
        summary: z.string().nullable().optional(),
        checkSuite: z
          .object({
            app: z.object({ slug: z.string() }).nullable().optional(),
            workflowRun: z
              .object({
                event: z.string(),
                url: z.string(),
                file: z.object({ path: z.string() }).nullable(),
              })
              .nullable()
              .optional(),
          })
          .nullable()
          .optional(),
        context: z.string().optional(),
        state: z.string().optional(),
        targetUrl: z.string().nullable().optional(),
        createdAt: z.string().nullable().optional(),
        description: z.string().nullable().optional(),
      })
      .nullable(),
  ),
});

const rollupSchema = z.object({ contexts: contextsSchema.optional() }).nullable();

const responseSchema = z.object({
  errors: z.array(z.unknown()).optional(),
  data: z.object({
    repository: z.object({
      object: z.object({
        oid: z.string(),
        statusCheckRollup: rollupSchema,
      }),
      pullRequest: z.object({
        headRefOid: z.string(),
        createdAt: z.string().optional(),
        state: z.enum(["OPEN", "CLOSED", "MERGED"]),
        baseRefName: z.string(),
        baseRef: z
          .object({
            target: z.object({
              oid: z.string().optional(),
              statusCheckRollup: rollupSchema.optional(),
            }),
          })
          .nullable(),
        reviewThreads: z
          .object({
            nodes: z.array(
              z.object({
                isResolved: z.boolean(),
                comments: z
                  .object({
                    totalCount: z.number(),
                    nodes: z.array(
                      z.object({
                        author: z.object({ login: z.string() }).nullable(),
                        body: z.string(),
                        url: z.string().optional(),
                      }),
                    ),
                  })
                  .optional(),
              }),
            ),
            pageInfo: pageInfoSchema,
          })
          .optional(),
      }),
    }),
  }),
});

const query = `query MergeReadiness($owner: String!, $repo: String!, $number: Int!, $head: GitObjectID!, $checksCursor: String, $baseChecksCursor: String, $threadsCursor: String, $readChecks: Boolean!, $readBaseChecks: Boolean!, $readThreads: Boolean!) {
  repository(owner: $owner, name: $repo) {
    object(oid: $head) {
      ... on Commit {
        oid
        statusCheckRollup {
          state
          contexts(first: 100, after: $checksCursor) @include(if: $readChecks) { ...Contexts }
        }
      }
    }
    pullRequest(number: $number) {
      headRefOid
      createdAt
      state
      baseRefName
      baseRef {
        target {
          ... on Commit {
            oid
            statusCheckRollup {
              state
              contexts(first: 100, after: $baseChecksCursor) @include(if: $readBaseChecks) { ...Contexts }
            }
          }
        }
      }
      reviewThreads(first: 100, after: $threadsCursor) @include(if: $readThreads) {
        nodes { isResolved comments(first: 100) { totalCount nodes { author { login } body url } } }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}

fragment Contexts on StatusCheckRollupContextConnection {
  pageInfo { hasNextPage endCursor }
  nodes {
    ... on CheckRun { name status conclusion detailsUrl startedAt completedAt databaseId summary checkSuite { app { slug } workflowRun { event url file { path } } } }
    ... on StatusContext { context state targetUrl createdAt description }
  }
}`;

export type FailedCheck = {
  name: string;
  url: string | null;
  logTail?: string | null;
  /** The check with this name also failed on the base branch's head. */
  failsOnBase?: boolean;
};

export type WaitingCiCheck = Omit<CiCheck, "state"> & {
  state: CiCheckState | "queued";
  required: boolean;
};

export type Readiness = (
  | { outcome: "pending"; checks?: WaitingCiCheck[] }
  | {
      outcome: "ready" | "blocked" | "sha_moved" | "ci_failed";
      checks?: CiCheck[];
      checksForWait?: WaitingCiCheck[];
    }
) & {
  message: string;
  failedChecks?: FailedCheck[];
  waitingChecks?: { name: string; url: string | null }[];
  onlyCancelled?: true;
  failedActions?: string[];
  failedJobs?: { conclusion: string | null; steps: CiJobStep[] | null }[];
  /** Set when CI is green and only unresolved review threads hold the merge. */
  unresolvedThreads?: number;
  /** Every check on the head with its conclusion, set when CI is green. */
  passed?: PassedCheck[];
  main?: MainCi;
  pullRunMissing?: true;
  pullRunDueAt?: number;
  rateLimitResetAt?: number;
};

export type MainCi = "green" | "pending" | "failed";

/** A check that reported green on the head. `conclusion` is GitHub's, such as `SUCCESS`. */
export type PassedCheck = { name: string; conclusion: string; url: string | null };

/** Conclusions and states that fail the pull request. Anything else that is not green waits. */
const FAILED = new Set(["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "STARTUP_FAILURE"]);
const GREEN = new Set(["SUCCESS", "SKIPPED", "NEUTRAL"]);

type Check = {
  name: string;
  result: string | null;
  status: string | null;
  url: string | null;
  startedAt: string | null;
  completedAt: string | null;
  /** The Actions job id, when GitHub Actions ran the check. */
  actionsJob: number | null;
  summary: string | null;
  /**
   * A plain commit status or a check run from an app other than GitHub Actions. It holds the
   * merge only when branch protection requires it. A check run whose app is hidden is not.
   */
  thirdParty: boolean;
  workflow: { event: string; path: string; url: string } | null;
};

/** Lines and characters of a failing check's log that Paws keeps and hands to the agent. */
export const LOG_TAIL_LINES = 60;
export const LOG_TAIL_CHARS = 6000;

export type OwnComment = (comment: { author: string | null; body: string }) => boolean;
type ReadinessRead = (head: string) => "wake" | "backstop" | "reread";
const readinessReads = new AsyncLocalStorage<ReadinessRead>();
const readinessClients = new WeakMap<GitHubClient, GitHubClient>();

export function readinessClient(
  client: GitHubClient,
  request: GitHubClient["request"],
): GitHubClient {
  const wrapped = { request };
  readinessClients.set(wrapped, readinessClients.get(client) ?? client);
  return wrapped;
}

export function trackReadinessReads<T>(read: ReadinessRead, run: () => T): T {
  return readinessReads.run(read, run);
}

type ReadinessInput = {
  client: GitHubClient;
  ownComment?: OwnComment;
  token: () => Promise<string>;
  owner: string;
  repo: string;
  prNumber: number;
  head: string;
  /** Paws publication time for the exact requested head, in milliseconds. */
  publishedAt?: (head: string) => number | null | Promise<number | null>;
  sleep?: (ms: number) => Promise<void>;
  isCancelled?: () => Promise<boolean>;
  onWait?: (message: string) => Promise<void>;
  releaseWhilePending?: boolean;
  propagateError?: (error: unknown) => boolean;
};

function threadsMessage(unresolved: number, urls: readonly string[]): string {
  if (urls.length === 0) return `Waiting for ${unresolved} unresolved review thread(s).`;
  return `Waiting for ${unresolved} unresolved review thread${unresolved === 1 ? "" : "s"}: ${urls.join(" ")}`;
}

function onlyOwnComments(
  comments:
    | { totalCount: number; nodes: { author: { login: string } | null; body: string }[] }
    | undefined,
  own: OwnComment | undefined,
): boolean {
  if (!own || !comments || comments.nodes.length === 0) return false;
  if (comments.totalCount > comments.nodes.length) return false;
  return comments.nodes.every((comment) =>
    own({ author: comment.author?.login ?? null, body: comment.body }),
  );
}

export async function waitForMergeReadiness(input: ReadinessInput): Promise<Readiness> {
  const sleep =
    input.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let previous = "";
  let failedReads = 0;
  for (let attempt = 0; attempt < 270; attempt++) {
    if (await input.isCancelled?.()) return { outcome: "blocked", message: "merge cancelled" };
    const result = await readMergeReadiness(input);
    if (
      result.outcome === "blocked" &&
      result.message.startsWith("could not read") &&
      ++failedReads < 3
    ) {
      await sleep(10_000);
      continue;
    }
    if (result.outcome !== "pending") return result;
    if (result.message !== previous) {
      await input.onWait?.(result.message);
      previous = result.message;
    }
    if (input.releaseWhilePending) return result;
    if (attempt < 269) await sleep(10_000);
  }
  return { outcome: "blocked", message: `merge timed out waiting for GitHub: ${previous}` };
}

/**
 * Read the checks and review threads once. Green means every expected check
 * (required on the base branch, or reported on the base branch's head) has
 * reported on `head`, and every reported check finished with SUCCESS.
 */
export function readMergeReadiness(input: ReadinessInput): Promise<Readiness> {
  const reason = readinessReads.getStore()?.(input.head) ?? "reread";
  incrementCounter("github.readiness_read", { reason });
  return githubCaller("checks", () => readReadiness(input));
}

async function readReadiness(input: ReadinessInput): Promise<Readiness> {
  try {
    const token = await input.token();
    const allChecks: Check[] = [];
    const baseChecks: Check[] = [];
    let baseBranch = "";
    let baseSha: string | undefined;
    let pullCreatedAt = Number.NaN;
    let unresolved = 0;
    const threadUrls: string[] = [];
    const cursors = {
      checks: null as string | null,
      base: null as string | null,
      threads: null as string | null,
    };
    const more = { checks: true, base: true, threads: true };
    const seen = new Set<string>();
    const advance = (key: keyof typeof more, info: PageInfo): boolean => {
      more[key] = info.hasNextPage;
      if (!info.hasNextPage) return true;
      if (!info.endCursor || seen.has(`${key}:${info.endCursor}`)) return false;
      seen.add(`${key}:${info.endCursor}`);
      cursors[key] = info.endCursor;
      return true;
    };
    while (more.checks || more.base || more.threads) {
      const response = await input.client.request({
        method: "POST",
        path: "/graphql",
        token,
        body: {
          query,
          variables: {
            owner: input.owner,
            repo: input.repo,
            number: input.prNumber,
            head: input.head,
            checksCursor: cursors.checks,
            baseChecksCursor: cursors.base,
            threadsCursor: cursors.threads,
            readChecks: more.checks,
            readBaseChecks: more.base,
            readThreads: more.threads,
          },
        },
      });
      if (response.status >= 500) throw new GitHubHttpError(response);
      const parsed = responseSchema.safeParse(response.body);
      const errors = parsed.success
        ? parsed.data.errors?.filter((error) => !appHiddenByAllowList(error))
        : [];
      if (response.status === 200 && !parsed.success) {
        const path = parsed.error.issues[0]?.path.map(String).join(".") || "<root>";
        const body = response.body;
        const keys =
          body !== null && typeof body === "object" && !Array.isArray(body)
            ? Object.keys(body)
            : [];
        console.error(
          `GitHub readiness read failed: status 200, unexpected response shape at ${JSON.stringify(path)}, top-level keys ${JSON.stringify(keys)}`,
        );
        return unreadable();
      }
      if (response.status !== 200 || !parsed.success || errors?.length) {
        console.error(
          `GitHub readiness read failed: status ${response.status}${
            parsed.success && errors?.length
              ? `, ${JSON.stringify(errors).slice(0, 500)}`
              : parsed.success
                ? ""
                : ", unexpected response shape"
          }`,
        );
        return unreadable();
      }
      const { object: commit, pullRequest: pull } = parsed.data.data.repository;
      if (commit.oid !== input.head || pull.headRefOid !== input.head) {
        return { outcome: "sha_moved", message: "pull request head changed before merge" };
      }
      if (pull.state !== "OPEN") {
        return { outcome: "blocked", message: "pull request is no longer open" };
      }
      if (pull.baseRef === null) {
        return { outcome: "blocked", message: "pull request base branch no longer exists" };
      }
      baseBranch = pull.baseRefName;
      baseSha = pull.baseRef.target.oid;
      pullCreatedAt = Date.parse(pull.createdAt ?? "");
      const rollups = {
        checks: commit.statusCheckRollup,
        base: pull.baseRef.target.statusCheckRollup ?? null,
      };
      for (const key of ["checks", "base"] as const) {
        if (!more[key]) continue;
        const rollup = rollups[key];
        if (rollup === null) {
          // A commit without a rollup has no checks yet.
          more[key] = false;
          continue;
        }
        if (!rollup.contexts) return unreadable();
        (key === "checks" ? allChecks : baseChecks).push(...toChecks(rollup.contexts.nodes));
        if (!advance(key, rollup.contexts.pageInfo)) return unreadable();
      }
      if (more.threads) {
        if (!pull.reviewThreads) return unreadable();
        const open = pull.reviewThreads.nodes.filter(
          (thread) => !thread.isResolved && !onlyOwnComments(thread.comments, input.ownComment),
        );
        unresolved += open.length;
        threadUrls.push(...open.flatMap((thread) => thread.comments?.nodes[0]?.url ?? []));
        if (!advance("threads", pull.reviewThreads.pageInfo)) return unreadable();
      }
    }
    const cacheKey = baseSha && JSON.stringify([input.owner, input.repo, baseBranch, baseSha]);
    const required = await requiredChecksCache(input.client, cacheKey, () =>
      readRequiredChecks(input, token, baseBranch),
    );
    if (required === null) return unreadable();
    const publishedAt = (await input.publishedAt?.(input.head)) ?? null;
    const pullRuns = await pullChecks(input, token, baseBranch, baseSha, required, allChecks);
    if (pullRuns === null) return unreadable();
    const checks = latestPerName(pullRuns.checks, (check) => check);
    const ci = judgeChecks(
      checks,
      latestPerName(baseChecks, (check) => check),
      required,
      baseBranch,
      publishedAt,
    );
    const checksForWait = () => allChecks.map((check) => waitingCheck(check, required));
    if (ci.outcome === "pending") ci.checks = checksForWait();
    if (ci.outcome === "pending" && pullRuns.missing.length) {
      const dueAt =
        Math.max(publishedAt ?? -Infinity, pullCreatedAt || -Infinity) + PULL_RUN_WAIT_MS;
      if (Number.isFinite(dueAt)) {
        if (Date.now() < dueAt) return { ...ci, pullRunDueAt: dueAt };
        return {
          ...ci,
          message: `${PULL_RUN_MISSING}: GitHub started no pull_request run of ${pullRuns.missing.join(", ")} for ${input.head.slice(0, 7)} within 10 min. Push again or re-run CI.`,
          pullRunMissing: true,
        };
      }
    }
    if (ci.outcome === "ci_failed") {
      if (ci.waitingChecks?.length) ci.checksForWait = checksForWait();
      return await withLogTails(input, token, ci, checks);
    }
    if (ci.outcome !== "ready") return ci;
    const passed = checks.map((check) => ({
      name: check.name,
      conclusion: check.result ?? "",
      url: check.url,
    }));
    const main = mainCi(latestPerName(baseChecks, (check) => check));
    return {
      ...(unresolved > 0
        ? {
            outcome: "pending",
            message: threadsMessage(unresolved, threadUrls),
            unresolvedThreads: unresolved,
            checks: checksForWait(),
            passed,
          }
        : {
            outcome: "ready",
            message:
              checks.length === 0
                ? ci.message
                : `CI passed and all review threads are resolved.${skippedNote(checks)}${optionalNote(checks, required)}`,
            passed,
          }),
      ...(main ? { main } : {}),
    };
  } catch (error) {
    if (input.propagateError?.(error)) throw error;
    journalCaught(error, "readiness.readMergeReadiness.token", null);
    if (error instanceof Error && LINEAR_WAIT.test(error.message))
      return {
        outcome: "pending",
        message: "Waiting for Linear's rate limit to reset before reading GitHub.",
      };
    const rateLimitResetAt = githubRateLimitResetAt(error, Date.now());
    return rateLimitResetAt === null ? unreadable() : { ...unreadable(), rateLimitResetAt };
  }
}

const LINEAR_WAIT = /Linear GraphQL: RATELIMITED|Linear publication freshness is pending/;

function mainCi(checks: readonly Check[]): MainCi | undefined {
  if (checks.length === 0) return undefined;
  if (checks.some((check) => FAILED.has(check.result ?? ""))) return "failed";
  return checks.every((check) => GREEN.has(check.result ?? "")) ? "green" : "pending";
}

function unreadable(): Readiness {
  return { outcome: "blocked", message: "could not read GitHub CI and review threads" };
}

function appHiddenByAllowList(error: unknown): boolean {
  const parsed = z
    .object({
      path: z.array(z.union([z.string(), z.number()])),
      extensions: z.object({ ip_allow_list_failure: z.literal(true) }),
    })
    .safeParse(error);
  return parsed.success && parsed.data.path.slice(-2).join(".") === "checkSuite.app";
}

function toChecks(nodes: z.infer<typeof contextsSchema>["nodes"]): Check[] {
  return nodes.flatMap((node) => {
    const name = node?.name ?? node?.context;
    if (!node || !name) return [];
    return [
      {
        name,
        result: node.conclusion ?? node.state ?? null,
        status: node.status ?? node.state ?? null,
        url: node.detailsUrl ?? node.targetUrl ?? null,
        startedAt: node.startedAt ?? node.createdAt ?? null,
        completedAt: node.completedAt ?? null,
        actionsJob:
          node.checkSuite?.app?.slug === "github-actions" && typeof node.databaseId === "number"
            ? node.databaseId
            : null,
        summary: node.summary ?? node.description ?? null,
        workflow: node.checkSuite?.workflowRun?.file
          ? {
              event: node.checkSuite.workflowRun.event,
              url: node.checkSuite.workflowRun.url,
              path: node.checkSuite.workflowRun.file.path,
            }
          : null,
        thirdParty:
          node.context !== undefined ||
          (typeof node.checkSuite?.app?.slug === "string" &&
            node.checkSuite.app.slug !== "github-actions"),
      },
    ];
  });
}

export function latestPerName<T extends { name: string }>(
  runs: T[],
  times: (run: T) => { startedAt: string | null; completedAt: string | null },
): T[] {
  const latest = new Map<string, T>();
  for (const run of runs) {
    const kept = latest.get(run.name);
    if (kept === undefined || !startedLater(times(kept), times(run))) latest.set(run.name, run);
  }
  return [...latest.values()];
}

function startedLater(
  a: { startedAt: string | null; completedAt: string | null },
  b: { startedAt: string | null; completedAt: string | null },
): boolean {
  for (const key of ["startedAt", "completedAt"] as const) {
    const [left, right] = [Date.parse(a[key] ?? ""), Date.parse(b[key] ?? "")];
    if (Number.isFinite(left) && Number.isFinite(right) && left !== right) return left > right;
  }
  return false;
}

const PULL_EVENTS = new Set(["pull_request", "pull_request_target"]);
/**
 * Events whose workflow runs GitHub counts toward a pull request's required checks. A check run
 * from any other event (such as `workflow_dispatch`) does not appear in the pull request's checks.
 */
const CHECK_EVENTS = new Set([
  ...PULL_EVENTS,
  "push",
  "pull_request_review",
  "deployment",
  "deployment_status",
]);
const PULL_RUN_WAIT_MS = 10 * 60_000;
export const PULL_RUN_MISSING = "CI didn't report";

function readinessCache<T>() {
  type Entry = { until: number; value: Promise<T> };
  const clients = new WeakMap<GitHubClient, Map<string, Entry>>();
  return (client: GitHubClient, key: string | undefined, read: () => Promise<T>): Promise<T> => {
    if (!key) return read();
    client = readinessClients.get(client) ?? client;
    const cache = clients.get(client) ?? new Map<string, Entry>();
    clients.set(client, cache);
    const cached = cache.get(key);
    if (cached && Date.now() < cached.until) return cached.value;
    if (!cached && cache.size >= 512) cache.delete(cache.keys().next().value!);
    const entry = { until: Infinity, value: read() };
    cache.set(key, entry);
    const discard = () => cache.get(key) === entry && cache.delete(key);
    void entry.value.then((result) => {
      if (result == null) discard();
      else entry.until = Date.now() + 10 * 60_000;
    }, discard);
    return entry.value;
  };
}

const requiredChecksCache = readinessCache<Set<string> | null>();
const pullTriggerCache = readinessCache<boolean | null | undefined>();

async function pullChecks(
  input: ReadinessInput,
  token: string,
  base: string,
  baseCommit: string | undefined,
  required: Set<string>,
  all: Check[],
): Promise<{ checks: Check[]; missing: string[] } | null> {
  const cacheKey = baseCommit && JSON.stringify([input.owner, input.repo, base, baseCommit]);
  const paths = new Set(
    all.flatMap((check) =>
      required.has(check.name) && check.workflow ? [check.workflow.path] : [],
    ),
  );
  const triggered = new Set<string>();
  for (const path of paths) {
    const on = await pullTriggerCache(input.client, cacheKey && cacheKey + path, () =>
      pullRequestTrigger(input, token, path, base, baseCommit ?? base),
    );
    if (on === null) return null;
    if (on) triggered.add(path);
  }
  if (triggered.size === 0) return { checks: all, missing: [] };
  const runs = await workflowRuns(input, token);
  if (!runs) return null;
  const gatedNames = new Set(
    all
      .filter(
        (check) => required.has(check.name) && check.workflow && triggered.has(check.workflow.path),
      )
      .map(({ name }) => name),
  );
  const checks = all.flatMap((check) => {
    if (!gatedNames.has(check.name)) return [check];
    const workflow = check.workflow;
    if (!workflow || !triggered.has(workflow.path)) return [];
    // A workflow that runs on pull requests must have a pull_request run for the head; a push
    // run alone does not prove the pull request's own CI ran.
    if (!runs.pull.has(workflow.path)) return [];
    // Required checks evaluate the latest check suite for the workflow. A newer push run decides
    // the check even when an older pull_request run passed, so a check from an older run is not
    // the one branch protection sees.
    const latest = runs.all.get(workflow.path);
    if (latest?.status !== "completed") return [];
    if (String(latest.id) !== workflowRun(workflow.url)) return [];
    const result = latest.conclusion?.toUpperCase() ?? "";
    if (!GREEN.has(result))
      return [
        {
          ...check,
          result: FAILED.has(result) ? result : "FAILURE",
          url: latest.html_url,
          actionsJob: null,
        },
      ];
    return [check];
  });
  return { checks, missing: [...triggered].filter((path) => !runs.pull.has(path)) };
}

async function pullRequestTrigger(
  input: ReadinessInput,
  token: string,
  path: string,
  base: string,
  ref: string,
): Promise<boolean | null | undefined> {
  const file = path.split("/").map(encodeURIComponent).join("/");
  const read = await input.client.request({
    method: "GET",
    path: `${repoApiPath(input.owner, input.repo, `/contents/${file}`)}?ref=${encodeURIComponent(ref)}`,
    token,
  });
  if (read.status === 404) return undefined;
  const body = read.body as { content?: unknown; encoding?: unknown } | null;
  if (read.status !== 200 || typeof body?.content !== "string" || body.encoding !== "base64")
    return null;
  try {
    const on = parse(Buffer.from(body.content, "base64").toString("utf8"))?.on;
    if (!on || typeof on !== "object" || Array.isArray(on))
      return [on].flat().some((event) => PULL_EVENTS.has(event));
    return [...PULL_EVENTS].some(
      (event) => Object.hasOwn(on, event) && matchesBase(on[event], base),
    );
  } catch (error) {
    journalCaught(error, "readiness.pullRequestTrigger", null);
    return null;
  }
}

function matchesBase(
  filters: { branches?: string[]; "branches-ignore"?: string[] } | null,
  base: string,
): boolean {
  const ignores = filters?.["branches-ignore"];
  const patterns = filters?.branches ?? ignores ?? [];
  let included = !filters?.branches;
  for (const pattern of patterns) {
    const negated = pattern.startsWith("!");
    const glob = negated ? pattern.slice(1) : pattern;
    const regex = glob.replace(/\\.|\*\*|\*|\[[^\]]+\]|[.^$${}()|]/g, (part) => {
      if (part === "**") return ".*";
      if (part === "*") return "[^/]*";
      if (part.startsWith("[")) return part;
      return RegExp.escape(part.startsWith("\\") ? part.slice(1) : part);
    });
    if (new RegExp(`^${regex}$`).test(base)) included = !ignores && !negated;
  }
  return included;
}

const workflowRunSchema = z.object({
  id: z.number(),
  path: z.string(),
  event: z.string(),
  status: z.string(),
  conclusion: z.string().nullable(),
  html_url: z.string(),
  head_sha: z.string(),
  pull_requests: z.array(z.object({ number: z.number() })).optional(),
});

type WorkflowRun = z.infer<typeof workflowRunSchema>;

/**
 * The head's workflow runs by workflow path: `all` is the latest run whose event counts toward a
 * pull request's checks, `pull` the latest pull_request run. Required checks evaluate the latest
 * check suite for each workflow, so `all` is the run branch protection reads.
 */
async function workflowRuns(
  input: ReadinessInput,
  token: string,
): Promise<{ all: Map<string, WorkflowRun>; pull: Map<string, WorkflowRun> } | null> {
  const response = await input.client.request({
    method: "GET",
    path: repoApiPath(input.owner, input.repo, `/actions/runs?head_sha=${input.head}&per_page=100`),
    token,
  });
  const parsed = z.object({ workflow_runs: z.array(workflowRunSchema) }).safeParse(response.body);
  if (response.status !== 200 || !parsed.success) return null;
  const all = new Map<string, WorkflowRun>();
  const pull = new Map<string, WorkflowRun>();
  for (const run of parsed.data.workflow_runs) {
    if (run.head_sha !== input.head) continue;
    const path = run.path.split("@")[0]!;
    if (CHECK_EVENTS.has(run.event) && run.id > (all.get(path)?.id ?? 0)) all.set(path, run);
    if (
      PULL_EVENTS.has(run.event) &&
      !(
        run.pull_requests?.length &&
        !run.pull_requests.some(({ number }) => number === input.prNumber)
      ) &&
      run.id > (pull.get(path)?.id ?? 0)
    )
      pull.set(path, run);
  }
  return { all, pull };
}

function judgeChecks(
  all: Check[],
  baseChecks: Check[],
  required: Set<string>,
  baseBranch: string,
  pushedAt: number | null,
): Readiness {
  const checks = all.filter((check) => !optional(check, required, all));
  const failed = checks.filter((check) => FAILED.has(check.result ?? ""));
  if (failed.length > 0) {
    const reported = new Set(all.map((check) => check.name));
    const waitingChecks = [
      ...checks
        .filter((c) => !GREEN.has(c.result ?? "") && !FAILED.has(c.result ?? ""))
        .map(({ name, url }) => ({ name, url })),
      ...[...required].filter((name) => !reported.has(name)).map((name) => ({ name, url: null })),
    ];
    const failedOnBase = new Set(
      baseChecks.filter((check) => FAILED.has(check.result ?? "")).map((check) => check.name),
    );
    return {
      outcome: "ci_failed",
      message: waitingChecks.length
        ? `CI failed: ${failed.map((c) => c.name).join(", ")}; waiting for ${waitingChecks.map((c) => c.name).join(", ")} to finish (up to 20 min)`
        : "CI failed on the candidate commit",
      ...(waitingChecks.length ? { waitingChecks } : {}),
      failedChecks: failed.map((check) => ({
        name: check.name,
        url: check.url,
        failsOnBase: failedOnBase.has(check.name),
      })),
      ...(onlyCancelled(failed) ? { onlyCancelled: true as const } : {}),
    };
  }
  if (checks.length === 0 && required.size === 0) {
    const pushed = pushedAt ?? Number.NaN;
    if (
      all.length === 0 &&
      baseChecks.length === 0 &&
      Number.isFinite(pushed) &&
      Date.now() - pushed >= 5 * 60_000
    ) {
      return {
        outcome: "ready",
        message: `No CI on this repository: no checks on the candidate or on ${baseBranch}, and none required.`,
      };
    }
    return { outcome: "pending", message: "Waiting for CI on the candidate commit." };
  }
  const reported = new Set(all.map((check) => check.name));
  const waiting = new Set([...required].filter((name) => !reported.has(name)));
  for (const check of checks) if (!GREEN.has(check.result ?? "")) waiting.add(check.name);
  const notes = `${skippedNote(all)}${optionalNote(all, required)}`;
  if (waiting.size > 0) {
    return {
      outcome: "pending",
      message: `Waiting for checks: ${[...waiting].sort().join(", ")}.${notes}`,
    };
  }
  return { outcome: "ready", message: `CI passed.${notes}` };
}

function optional(check: Check, required: Set<string>, checks: Check[]): boolean {
  if (required.has(check.name)) return false;
  if (required.size > 0) return true;
  return check.thirdParty && checks.some((other) => !other.thirdParty);
}

function optionalNote(checks: Check[], required: Set<string>): string {
  const notGreen = checks.filter(
    (check) => optional(check, required, checks) && !GREEN.has(check.result ?? ""),
  );
  const failed = notGreen.filter((check) => FAILED.has(check.result ?? "")).map((c) => c.name);
  const running = notGreen.filter((check) => !FAILED.has(check.result ?? "")).map((c) => c.name);
  const list = (names: string[]) => names.sort().join(", ");
  return [
    failed.length > 0
      ? ` ${list(failed)} failed and ${failed.length === 1 ? "isn't" : "aren't"} required.`
      : "",
    running.length > 0
      ? ` ${list(running)} ${running.length === 1 ? "is" : "are"} still running and ${running.length === 1 ? "isn't" : "aren't"} required.`
      : "",
  ].join("");
}

const CANCELLED = new Set(["CANCELLED", "TIMED_OUT"]);

function onlyCancelled(failed: Check[]): boolean {
  const cancelled = failed.filter((check) => CANCELLED.has(check.result ?? ""));
  return (
    cancelled.length > 0 &&
    failed.every(
      (check) =>
        CANCELLED.has(check.result ?? "") ||
        cancelled.some((cause) => ranAfterInSameRun(check, cause)),
    )
  );
}

function ranAfterInSameRun(check: Check, cause: Check): boolean {
  const run = workflowRun(cause.url);
  return (
    run !== null &&
    run === workflowRun(check.url) &&
    Date.parse(check.startedAt ?? "") >= Date.parse(cause.completedAt ?? "")
  );
}

function workflowRun(url: string | null): string | null {
  return /\/actions\/runs\/(\d+)(?:\/|$)/.exec(url ?? "")?.[1] ?? null;
}

function skippedNote(checks: Check[]): string {
  const skipped = checks.filter((check) => check.result === "SKIPPED").length;
  if (skipped === 0) return "";
  return ` ${skipped} skipped ${skipped === 1 ? "check counts" : "checks count"} as passed.`;
}

function ciState(result: string | null): CiCheckState {
  if (result === "SUCCESS") return "passed";
  if (FAILED.has(result ?? "")) return "failed";
  if (result === "SKIPPED" || result === "NEUTRAL") return "skipped";
  return "running";
}

function waitingCheck(check: Check, required: Set<string>): WaitingCiCheck {
  const { name, url, startedAt, completedAt, status } = check;
  const state = ciState(check.result);
  const queued =
    state === "running" &&
    (status === null ? startedAt === null : status !== "IN_PROGRESS" && status !== "COMPLETED");
  return {
    name,
    state: queued ? "queued" : state,
    required: required.has(name),
    url,
    startedAt,
    completedAt,
    logTail: null,
    logSource: null,
  };
}

/** Every check on the head, with the log tail of each failing one. A log that can't be read is left out. */
async function withLogTails(
  input: ReadinessInput,
  token: string,
  ci: Exclude<Readiness, { outcome: "pending" }>,
  checks: Check[],
): Promise<Readiness> {
  const read: CiCheck[] = [];
  for (const check of checks) {
    const state = ciState(check.result);
    const log = state === "failed" ? await readLogTail(input, token, check) : null;
    read.push({
      name: check.name,
      state,
      url: check.url,
      startedAt: check.startedAt,
      completedAt: check.completedAt,
      logTail: log?.tail ?? null,
      logSource: log?.source ?? null,
    });
  }
  const failedActions = checks.flatMap((check) =>
    FAILED.has(check.result ?? "") && (check.actionsJob !== null || check.workflow !== null)
      ? [check.name]
      : [],
  );
  const tails = new Map(read.map((check) => [check.name, check.logTail]));
  const failedNames = new Set((ci.failedChecks ?? []).map((check) => check.name));
  const failedJobs = [];
  for (const check of checks)
    if (failedNames.has(check.name) && FAILED.has(check.result ?? ""))
      failedJobs.push({ conclusion: check.result, steps: await readJobSteps(input, token, check) });
  return {
    ...ci,
    failedJobs,
    failedChecks: (ci.failedChecks ?? []).map((check) => ({
      ...check,
      logTail: tails.get(check.name) ?? null,
    })),
    checks: read,
    ...(failedActions.length > 0 ? { failedActions } : {}),
  };
}

const jobStepsSchema = z.object({
  steps: z.array(z.object({ name: z.string(), conclusion: z.string().nullable() })),
});

async function readJobSteps(
  input: ReadinessInput,
  token: string,
  check: Check,
): Promise<CiJobStep[] | null> {
  if (check.actionsJob === null) return null;
  try {
    const response = await input.client.request({
      method: "GET",
      path: repoApiPath(input.owner, input.repo, `/actions/jobs/${check.actionsJob}`),
      token,
      signal: AbortSignal.timeout(30_000),
    });
    const parsed = jobStepsSchema.safeParse(response.body);
    return response.status === 200 && parsed.success ? parsed.data.steps : null;
  } catch (error) {
    journalCaught(error, "readiness.readJobSteps", null);
    return null;
  }
}

/** The job log for GitHub Actions, otherwise the check's summary text. */
async function readLogTail(
  input: ReadinessInput,
  token: string,
  check: Check,
): Promise<{ tail: string; source: "actions" | "summary" } | null> {
  if (check.actionsJob !== null) {
    try {
      const response = await input.client.request({
        method: "GET",
        path: repoApiPath(input.owner, input.repo, `/actions/jobs/${check.actionsJob}/logs`),
        token,
        accept: "text",
        signal: AbortSignal.timeout(30_000),
      });
      const tail =
        response.status === 200 && typeof response.body === "string" ? logTail(response.body) : "";
      if (tail !== "") return { tail, source: "actions" };
      console.error(`GitHub Actions log read for ${check.name} failed: status ${response.status}`);
    } catch (error) {
      journalCaught(error, "readiness.readLogTail.request", null);
    }
  }
  const summary = logTail(check.summary ?? "");
  return summary === "" ? null : { tail: summary, source: "summary" };
}

/**
 * The end of a log, up to the last `##[error]` line when there is one, so post-job cleanup
 * does not push the failure out. Timestamps, colour codes and group markers are removed.
 */
export function logTail(log: string): string {
  const lines = cleanLogLines(log);
  const lastError = lines.findLastIndex((line) => line.startsWith("##[error]"));
  const kept = (lastError === -1 ? lines : lines.slice(0, lastError + 1)).slice(-LOG_TAIL_LINES);
  const tail = kept
    .join("\n")
    .replace(/^(?:[ \t]*\n)+/, "")
    .trimEnd();
  return tail.length > LOG_TAIL_CHARS ? tail.slice(tail.length - LOG_TAIL_CHARS) : tail;
}

const ANSI_COLOUR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, "g");

export function cleanLogLines(log: string): string[] {
  return log
    .replace(ANSI_COLOUR, "")
    .split(/\r?\n/)
    .map((line) => line.replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?/, ""))
    .filter((line) => !/^##\[(?:end)?group\]/.test(line));
}

const protectionSchema = z.object({
  protection: z
    .object({
      required_status_checks: z
        .object({
          enforcement_level: z.string().optional(),
          contexts: z.array(z.string()).optional(),
          checks: z.array(z.object({ context: z.string() })).optional(),
        })
        .optional(),
    })
    .optional(),
});

const rulesSchema = z.array(
  z.object({
    type: z.string(),
    parameters: z
      .object({
        required_status_checks: z.array(z.object({ context: z.string() })).optional(),
      })
      .passthrough()
      .optional(),
  }),
);

/** Required checks on the base branch from branch protection and rulesets, or null if unreadable. */
async function readRequiredChecks(
  input: ReadinessInput,
  token: string,
  branch: string,
): Promise<Set<string> | null> {
  const encoded = branch.split("/").map(encodeURIComponent).join("/");
  const required = new Set<string>();
  const branchResponse = await input.client.request({
    method: "GET",
    path: repoApiPath(input.owner, input.repo, `/branches/${encoded}`),
    token,
  });
  const protection = protectionSchema.safeParse(branchResponse.body);
  if (branchResponse.status !== 200 || !protection.success) {
    console.error(`GitHub required checks read failed: branch status ${branchResponse.status}`);
    return null;
  }
  const status = protection.data.protection?.required_status_checks;
  if (status && status.enforcement_level !== "off") {
    for (const name of status.contexts ?? []) required.add(name);
    for (const check of status.checks ?? []) required.add(check.context);
  }
  for (let page = 1; ; page++) {
    const response = await input.client.request({
      method: "GET",
      path: repoApiPath(
        input.owner,
        input.repo,
        `/rules/branches/${encoded}?per_page=100&page=${page}`,
      ),
      token,
    });
    const rules = rulesSchema.safeParse(response.body);
    if (response.status !== 200 || !rules.success) {
      console.error(`GitHub required checks read failed: rules status ${response.status}`);
      return null;
    }
    for (const rule of rules.data) {
      if (rule.type !== "required_status_checks") continue;
      for (const check of rule.parameters?.required_status_checks ?? [])
        required.add(check.context);
    }
    if (rules.data.length < 100) return required;
  }
}

/** CI on the pull request's head, read once: review threads do not count. */
export type PullCi =
  | { state: "green"; checks: PassedCheck[]; main?: MainCi }
  | { state: "pending"; message: string }
  | {
      state: "failed";
      failedChecks: FailedCheck[];
      checks: CiCheck[];
      waitingChecks?: Readiness["waitingChecks"];
      message?: string;
    }
  /** The head is not the pull request's, the pull request is closed, or GitHub was unreadable. */
  | { state: "unknown"; message: string; moved?: true; rateLimitResetAt?: number };

export async function readPullCi(input: {
  client: GitHubClient;
  owner: string;
  repo: string;
  prNumber: number;
  head: string;
  propagateError?: (error: unknown) => boolean;
  tokenProvider?: GitHubTokenProvider;
  appId?: string;
  installationId?: string;
  privateKeyPem?: string;
}): Promise<PullCi> {
  const read = await readMergeReadiness({
    client: input.client,
    owner: input.owner,
    repo: input.repo,
    prNumber: input.prNumber,
    head: input.head,
    token: () => acquireOperationToken(input, "merge"),
    ...(input.propagateError ? { propagateError: input.propagateError } : {}),
  });
  if (read.passed !== undefined)
    return { state: "green", checks: read.passed, ...(read.main ? { main: read.main } : {}) };
  if (read.outcome === "ci_failed")
    return {
      state: "failed",
      failedChecks: read.failedChecks ?? [],
      checks: read.checks ?? [],
      ...(read.waitingChecks ? { waitingChecks: read.waitingChecks, message: read.message } : {}),
    };
  if (read.outcome === "pending") return { state: "pending", message: read.message };
  if (read.outcome === "sha_moved") return { state: "unknown", message: read.message, moved: true };
  return {
    state: "unknown",
    message: read.message,
    ...(read.rateLimitResetAt === undefined ? {} : { rateLimitResetAt: read.rateLimitResetAt }),
  };
}

export type HeadCheckRun = { name: string; app: string | null; status: string };

export type HeadChecks = { runs: HeadCheckRun[]; pushedAt: number | null };

const checkRunsSchema = z.object({
  total_count: z.number(),
  check_runs: z.array(
    z.object({
      name: z.string(),
      status: z.string(),
      app: z.object({ slug: z.string() }).nullable().optional(),
    }),
  ),
});

const checkSuitesSchema = z.object({
  check_suites: z.array(z.object({ created_at: z.string().nullable().optional() })),
});

export async function readHeadCheckRuns(
  input: {
    client: GitHubClient;
    owner: string;
    repo: string;
    head: string;
    signal?: AbortSignal;
  } & GitHubCredentialInput,
): Promise<HeadChecks | null> {
  try {
    const token = await acquireOperationToken(input, "merge");
    const get = (suffix: string) =>
      input.client.request({
        method: "GET",
        path: repoApiPath(input.owner, input.repo, `/commits/${input.head}/${suffix}`),
        token,
        ...(input.signal ? { signal: input.signal } : {}),
      });
    const runs: HeadCheckRun[] = [];
    for (let page = 1; page <= 10; page++) {
      const response = await get(`check-runs?per_page=100&page=${page}`);
      const parsed = checkRunsSchema.safeParse(response.body);
      if (response.status !== 200 || !parsed.success) return null;
      for (const run of parsed.data.check_runs)
        runs.push({ name: run.name, app: run.app?.slug ?? null, status: run.status });
      if (parsed.data.check_runs.length < 100 || runs.length >= parsed.data.total_count) break;
    }
    const suites = await get("check-suites?per_page=100");
    const parsed = checkSuitesSchema.safeParse(suites.body);
    if (suites.status !== 200 || !parsed.success) return null;
    const created = parsed.data.check_suites
      .map((suite) => (suite.created_at ? Date.parse(suite.created_at) : Number.NaN))
      .filter((time) => Number.isFinite(time));
    return { runs, pushedAt: created.length > 0 ? Math.min(...created) : null };
  } catch (error) {
    journalCaught(error, "readiness.readHeadCheckRuns", null);
    return null;
  }
}
