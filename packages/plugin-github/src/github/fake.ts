import { type GitHubResponse } from "../host-fault";
import type {
  GitHubApp,
  InstallationToken,
  MergePullRequest,
  MergeResult,
  MintTokenInput,
  OpenPullRequest,
  PullRequestRef,
  PullRequests,
} from "./app";

export type FakeGitHub = GitHubApp &
  PullRequests & {
    minted: MintTokenInput[];
    opened: OpenPullRequest[];
    merged: MergePullRequest[];
  };

export type FakeCheckContext = {
  name?: string;
  status?: string;
  conclusion?: string | null;
  detailsUrl?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  databaseId?: number | null;
  summary?: string | null;
  checkSuite?: {
    app: { slug: string } | null;
    workflowRun?: { event: string; url: string; file: { path: string } | null } | null;
  } | null;
  context?: string;
  state?: string;
  targetUrl?: string | null;
} | null;

function fakeContexts(nodes: FakeCheckContext[]) {
  return {
    nodes,
    pageInfo: { hasNextPage: false, endCursor: null as string | null },
  };
}

export function fakeMergeReadiness(head: string, base = "f".repeat(40)) {
  return {
    data: {
      repository: {
        object: {
          oid: head,
          statusCheckRollup: {
            state: "SUCCESS",
            contexts: fakeContexts([{ name: "ci", conclusion: "SUCCESS", detailsUrl: null }]),
          },
        },
        pullRequest: {
          headRefOid: head,
          createdAt: "2026-01-01T00:00:00Z",
          state: "OPEN",
          baseRefName: "main",
          baseRef: {
            target: {
              oid: base,
              statusCheckRollup: { state: "SUCCESS", contexts: fakeContexts([]) },
            },
          },
          reviewThreads: {
            nodes: [] as {
              isResolved: boolean;
              comments?: {
                totalCount: number;
                nodes: { author: { login: string } | null; body: string; url?: string }[];
              };
            }[],
            pageInfo: { hasNextPage: false, endCursor: null as string | null },
          },
        },
      },
    },
  };
}

export type FakeReviewThread = {
  resolved?: boolean;
  outdated?: boolean;
  path?: string | null;
  line?: number | null;
  comments: {
    author?: string | null;
    authorId?: number;
    authorAssociation?: string;
    bot?: boolean;
    body: string;
    reviewId?: number | null;
    url?: string;
    databaseId?: number;
  }[];
};

export function createFakeReviewThreads(
  threads: FakeReviewThread[] = [],
  options: { commentsPerPage?: number } = {},
): {
  threads: FakeReviewThread[];
  reads: number;
  respond(request: { method: string; path: string; body?: unknown }): GitHubResponse | null;
} {
  const perPage = options.commentsPerPage ?? 100;
  const comments = (thread: FakeReviewThread, offset: number) => {
    const page = thread.comments.slice(offset, offset + perPage);
    const next = offset + page.length;
    return {
      pageInfo: {
        hasNextPage: next < thread.comments.length,
        endCursor: next < thread.comments.length ? String(next) : null,
      },
      nodes: page.map((comment) => ({
        body: comment.body,
        ...(comment.url ? { url: comment.url } : {}),
        ...(comment.databaseId === undefined ? {} : { databaseId: comment.databaseId }),
        authorAssociation: comment.authorAssociation,
        author: comment.author
          ? {
              login: comment.author,
              ...(comment.authorId === undefined ? {} : { id: comment.authorId }),
              type: comment.bot === undefined ? undefined : comment.bot ? "Bot" : "User",
            }
          : null,
        pullRequestReview: comment.reviewId == null ? null : { databaseId: comment.reviewId },
      })),
    };
  };
  const fake = {
    threads,
    reads: 0,
    respond(request: { method: string; path: string; body?: unknown }): GitHubResponse | null {
      const body = request.body as
        | { query?: string; variables?: Record<string, unknown> }
        | undefined;
      if (request.method !== "POST" || request.path !== "/graphql") return null;
      if (body?.query?.includes("query ReviewThreadComments")) {
        fake.reads += 1;
        const thread = fake.threads[Number(String(body.variables?.id).replace("RT_", ""))];
        if (!thread) return { status: 200, body: { errors: [{ message: "Could not resolve" }] } };
        return {
          status: 200,
          body: { data: { node: { comments: comments(thread, Number(body.variables?.cursor)) } } },
        };
      }
      if (!body?.query?.includes("query ReviewThreads")) return null;
      fake.reads += 1;
      return {
        status: 200,
        body: {
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: fake.threads.map((thread, index) => ({
                    id: `RT_${index}`,
                    isResolved: thread.resolved ?? false,
                    isOutdated: thread.outdated ?? false,
                    path: thread.path ?? null,
                    line: thread.line ?? null,
                    comments: comments(thread, 0),
                  })),
                },
              },
            },
          },
        },
      };
    },
  };
  return fake;
}

export function fakeRequiredChecks(
  request: { method: string; path: string },
  required: { protection?: string[]; rulesets?: string[] } = {},
): GitHubResponse | null {
  if (request.method !== "GET") return null;
  if (/\/rules\/branches\/[^?]+/.test(request.path)) {
    const checks = required.rulesets ?? [];
    return {
      status: 200,
      body:
        checks.length === 0 || !request.path.includes("page=1")
          ? []
          : [
              {
                type: "required_status_checks",
                parameters: {
                  required_status_checks: checks.map((context) => ({ context })),
                },
              },
            ],
    };
  }
  if (/\/branches\/[^/?]+$/.test(request.path)) {
    const contexts = required.protection ?? [];
    return {
      status: 200,
      body: {
        name: "main",
        protected: contexts.length > 0,
        protection: {
          enabled: contexts.length > 0,
          required_status_checks: {
            enforcement_level: contexts.length > 0 ? "non_admins" : "off",
            contexts,
            checks: contexts.map((context) => ({ context, app_id: null })),
          },
        },
      },
    };
  }
  return null;
}

export type FakeWorkflows = {
  files?: Record<string, string>;
  runs?: {
    path: string;
    status: string;
    conclusion: string | null;
    event?: string;
    id?: number;
    html_url?: string;
    pull_requests?: { number: number }[];
  }[];
};

export function fakeWorkflowCheck(
  name: string,
  event: string,
  conclusion: string | null,
  runId = event === "push" ? 1 : 2,
) {
  const workflowRun = {
    event,
    url: `https://ci.example/actions/runs/${runId}`,
    file: { path: ".github/workflows/ci.yml" },
  };
  const startedAt = event === "push" ? "2026-12-03T03:27:00Z" : "2026-12-03T07:46:00Z";
  const checkSuite = { app: { slug: "github-actions" }, workflowRun };
  return { name, conclusion, detailsUrl: `https://ci.example/${event}`, startedAt, checkSuite };
}

export function fakeWorkflowReads(
  request: { method: string; path: string },
  workflows: FakeWorkflows = {},
): GitHubResponse | null {
  if (request.method !== "GET") return null;
  const head = /\/actions\/runs\?head_sha=([^&]+)/.exec(request.path)?.[1];
  if (head)
    return {
      status: 200,
      body: {
        workflow_runs:
          workflows.runs?.map((run) => ({
            event: "pull_request",
            id: 2,
            html_url: "https://ci.example/pull_request",
            ...run,
            head_sha: head,
          })) ?? [],
      },
    };
  const file = /\/contents\/([^?]+)\?ref=/.exec(request.path);
  if (!file) return null;
  const text = workflows.files?.[decodeURIComponent(file[1]!)];
  if (text === undefined) return { status: 404, body: {} };
  return {
    status: 200,
    body: { content: Buffer.from(text).toString("base64"), encoding: "base64" },
  };
}

export function createFakeGitHub(): FakeGitHub {
  const minted: MintTokenInput[] = [];
  const opened: OpenPullRequest[] = [];
  const merged: MergePullRequest[] = [];
  let nextNumber = 1;
  return {
    minted,
    opened,
    merged,
    async mintInstallationToken(input) {
      minted.push(input);
      const token: InstallationToken = {
        token: "fake-installation-token",
        expiresAt: Date.now() + 60 * 60 * 1000,
        repository: input.repository,
      };
      return token;
    },
    async open(input) {
      opened.push(input);
      const number = nextNumber;
      nextNumber += 1;
      const ref: PullRequestRef = {
        number,
        url: `https://github.com/${input.repository}/pull/${number}`,
      };
      return ref;
    },
    async merge(input) {
      merged.push(input);
      const result: MergeResult = { merged: true, sha: `fake-merge-${input.expectedHeadSha}` };
      return result;
    },
  };
}

type FakeQueuedPull = {
  id: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  head: string | null;
  mergeSha: string | null;
  entry: { position: number; state: string } | null;
  lastEvent: { type: "added" } | { type: "removed"; reason: string; actor: string | null } | null;
};

export type FakeMergeQueue = {
  branches: Set<string>;
  enqueued: { pullRequestId: string; head: string }[];
  calls: string[];
  refusal: string | null;
  respond(request: {
    method: string;
    path: string;
    body?: unknown;
  }): Promise<GitHubResponse | null>;
  merge(number: number, sha?: string): void;
  remove(number: number, reason: string, actor?: string | null): void;
  move(number: number, position: number, state?: string): void;
  isQueued(number: number): boolean;
};

export function createFakeMergeQueue(
  options: {
    branches?: string[];
    baseBranch?: string;
    headOf?: (number: number) => string | Promise<string>;
    ahead?: number;
  } = {},
): FakeMergeQueue {
  const pulls = new Map<number, FakeQueuedPull>();
  const enqueued: FakeMergeQueue["enqueued"] = [];
  const calls: string[] = [];
  const branches = new Set(options.branches ?? ["main"]);
  const pull = (number: number): FakeQueuedPull => {
    let found = pulls.get(number);
    if (!found) {
      found = {
        id: `PR_${number}`,
        state: "OPEN",
        head: null,
        mergeSha: null,
        entry: null,
        lastEvent: null,
      };
      pulls.set(number, found);
    }
    return found;
  };
  const byId = (id: string) => [...pulls.entries()].find(([, value]) => value.id === id);
  const fake: FakeMergeQueue = {
    branches,
    enqueued,
    calls,
    refusal: null,
    async respond(request) {
      if (request.method !== "POST" || request.path !== "/graphql") return null;
      const body = request.body as { query?: string; variables?: Record<string, unknown> };
      const query = body?.query ?? "";
      const variables = body?.variables ?? {};
      if (query.includes("query MergeQueueExists")) {
        calls.push("exists");
        const branch = String(variables.branch ?? "");
        return {
          status: 200,
          body: {
            data: {
              repository: { mergeQueue: branches.has(branch) ? { id: `MQ_${branch}` } : null },
            },
          },
        };
      }
      if (query.includes("query MergeQueueEntry")) {
        calls.push("entry");
        const number = Number(variables.number);
        const value = pull(number);
        if (options.headOf) value.head = await options.headOf(number);
        const last = value.lastEvent;
        return {
          status: 200,
          body: {
            data: {
              repository: {
                pullRequest: {
                  id: value.id,
                  state: value.state,
                  headRefOid: value.head ?? "0".repeat(40),
                  baseRefName: options.baseBranch ?? "main",
                  mergeCommit: value.mergeSha ? { oid: value.mergeSha } : null,
                  mergeQueueEntry: value.entry,
                  timelineItems: {
                    nodes:
                      last === null
                        ? []
                        : last.type === "added"
                          ? [{ kind: "AddedToMergeQueueEvent" }]
                          : [
                              {
                                kind: "RemovedFromMergeQueueEvent",
                                reason: last.reason,
                                actor: last.actor
                                  ? { login: last.actor }
                                  : { login: "github-merge-queue" },
                              },
                            ],
                  },
                },
              },
            },
          },
        };
      }
      if (query.includes("mutation DequeuePullRequest")) {
        calls.push("dequeue");
        const found = byId(String(variables.id));
        if (!found?.[1].entry)
          return { status: 200, body: { errors: [{ message: "Not in the merge queue" }] } };
        found[1].entry = null;
        found[1].lastEvent = { type: "removed", reason: "", actor: "paws" };
        return { status: 200, body: { data: { dequeuePullRequest: { clientMutationId: null } } } };
      }
      if (query.includes("mutation EnqueuePullRequest")) {
        calls.push("enqueue");
        const id = String(variables.id);
        const head = String(variables.head);
        enqueued.push({ pullRequestId: id, head });
        const found = byId(id);
        if (!found) return { status: 200, body: { errors: [{ message: "Could not resolve" }] } };
        const [, value] = found;
        if (fake.refusal !== null)
          return { status: 200, body: { errors: [{ message: fake.refusal }] } };
        if (value.head !== null && value.head !== head)
          return { status: 200, body: { errors: [{ message: "Head ref is out of date" }] } };
        value.entry = { position: (options.ahead ?? 0) + 1, state: "QUEUED" };
        value.lastEvent = { type: "added" };
        return {
          status: 200,
          body: { data: { enqueuePullRequest: { mergeQueueEntry: value.entry } } },
        };
      }
      return null;
    },
    merge(number, sha = `queue-merge-${number}`) {
      const value = pull(number);
      value.state = "MERGED";
      value.mergeSha = sha;
      value.entry = null;
    },
    remove(number, reason, actor = null) {
      const value = pull(number);
      value.entry = null;
      value.lastEvent = { type: "removed", reason, actor };
    },
    move(number, position, state = "AWAITING_CHECKS") {
      const value = pull(number);
      value.entry = { position, state };
    },
    isQueued(number) {
      return pulls.get(number)?.entry != null;
    },
  };
  return fake;
}

export type FakeCheckRun = {
  name: string;
  app: string | null;
  status: "queued" | "in_progress" | "completed";
  id?: number;
  appId?: number;
  external_id?: string;
  html_url?: string;
  conclusion?: string;
  details_url?: string;
  started_at?: string;
  completed_at?: string;
  output?: { title: string; summary: string };
};

export function createFakeCheckRuns(runs: Record<string, FakeCheckRun[]> = {}): {
  runs: Record<string, FakeCheckRun[]>;
  pushedAt: Record<string, number>;
  failing: boolean;
  reads: number;
  /* Why: Null knows every commit. */
  commits: (() => readonly string[]) | null;
  respond(request: { method: string; path: string; body?: unknown }): GitHubResponse | null;
} {
  let lastId = 0;
  const noCommit = (sha: string): GitHubResponse => ({
    status: 422,
    body: { message: `No commit found for SHA: ${sha}` },
  });
  const show = (run: FakeCheckRun) => {
    const { app, appId, ...shown } = run;
    return { ...shown, app: app === null ? null : { slug: app, ...(appId ? { id: appId } : {}) } };
  };
  const write = (method: string, path: string, body: unknown): GitHubResponse | null => {
    const match = /^(\/repos\/[^/]+\/[^/]+)\/check-runs(?:\/(\d+))?$/.exec(path);
    if (!match) return null;
    if (method === "PATCH") {
      const run = Object.values(fake.runs)
        .flat()
        .find(({ id }) => id === Number(match[2]));
      if (!run) return { status: 404, body: { message: "Not Found" } };
      return { status: 200, body: show(Object.assign(run, body)) };
    }
    if (method !== "POST" || match[2]) return null;
    const { head_sha: head, ...fields } = body as FakeCheckRun & { head_sha: string };
    if (fake.commits && !fake.commits().includes(head)) return noCommit(head);
    const id = ++lastId;
    const html_url = `https://github.com${match[1]!.slice("/repos".length)}/runs/${id}`;
    const run: FakeCheckRun = { ...fields, id, app: "paws", appId: 7, html_url };
    (fake.runs[head] ??= []).push(run);
    return { status: 201, body: show(run) };
  };
  const fake = {
    runs,
    pushedAt: {} as Record<string, number>,
    failing: false,
    reads: 0,
    commits: null as (() => readonly string[]) | null,
    respond(request: { method: string; path: string; body?: unknown }): GitHubResponse | null {
      const written = write(request.method, request.path, request.body);
      if (written) return written;
      const match = /\/commits\/([^/]+)\/(check-runs|check-suites)/.exec(request.path);
      if (request.method !== "GET" || !match) return null;
      if (fake.failing) return { status: 502, body: null };
      const head = match[1]!;
      if (match[2] === "check-suites") {
        const pushed = fake.pushedAt[head];
        return {
          status: 200,
          body: {
            check_suites:
              pushed === undefined ? [] : [{ created_at: new Date(pushed).toISOString() }],
          },
        };
      }
      fake.reads += 1;
      if (fake.commits && !fake.commits().includes(head)) return noCommit(head);
      const query = new URLSearchParams(request.path.split("?")[1]);
      const name = query.get("check_name");
      const app = query.get("app_id");
      const list = (fake.runs[head] ?? []).filter(
        (run) => (!name || run.name === name) && (!app || run.appId === Number(app)),
      );
      const size = Number(query.get("per_page") ?? 30);
      const page = query.get("page");
      const shown = page ? list.slice((Number(page) - 1) * size, Number(page) * size) : list;
      return { status: 200, body: { total_count: list.length, check_runs: shown.map(show) } };
    },
  };
  return fake;
}

type FakeCiJob = {
  id?: number;
  name: string;
  status?: string;
  conclusion: string | null;
  run_attempt?: number;
};

export type FakeCiRun = {
  id: number;
  run_attempt?: number;
  head_sha: string;
  head_branch: string;
  event?: string;
  status?: string;
  conclusion?: string | null;
  updated_at?: string;
  run_started_at?: string;
  html_url?: string;
  path?: string;
  jobs?: readonly FakeCiJob[];
  jobCount?: number;
};

type FakeCiRequest = { method: string; path: string; body?: unknown };

export function createFakeCiRuns(runs: FakeCiRun[] = []) {
  const cancelled: number[] = [];
  const url = (repository: string, run: FakeCiRun) =>
    `https://github.com/${repository}/actions/runs/${run.id}`;
  const jobsOf = (run: FakeCiRun) =>
    (run.jobs ?? []).map((job, i) => ({ id: run.id * 100 + i, status: "completed", ...job }));
  const shown = (repository: string, run: FakeCiRun) => ({
    run_attempt: 1,
    status: "completed",
    conclusion: (run.status ?? "completed") === "completed" ? "success" : null,
    event: "push",
    path: ".github/workflows/ci.yml",
    html_url: url(repository, run),
    head_repository: { full_name: repository },
    run_started_at: "2026-12-04T00:17:00Z",
    updated_at: "2026-12-04T00:17:00Z",
    ...run,
  });
  const listed = (path: string) => {
    const branch = /\/actions\/workflows\/ci\.yml\/runs\?branch=([^&]+)/.exec(path)?.[1];
    if (branch) return runs.filter((run) => run.head_branch === decodeURIComponent(branch));
    const head = /\/actions\/runs\?head_sha=([^&]+)/.exec(path)?.[1];
    return head ? runs.filter((run) => run.head_sha === head) : null;
  };
  /* Why: A run lists its cancelled jobs like failed ones, and only the commit's checks tell them apart. */
  const checks = ({ body }: FakeCiRequest) => {
    const { query, variables } = (body ?? {}) as {
      query?: string;
      variables?: { owner?: string; repo?: string; commit?: string };
    };
    const own = runs.filter((run) => run.head_sha === variables?.commit);
    if (!query?.includes("query CommitChecks") || own.length === 0) return null;
    const repository = `${variables?.owner}/${variables?.repo}`;
    const nodes = own.flatMap((run) =>
      jobsOf(run).map(({ id, name, status, conclusion }): FakeCheckContext => ({
        name,
        status: status.toUpperCase(),
        conclusion: conclusion?.toUpperCase() ?? null,
        databaseId: id,
        detailsUrl: `${url(repository, run)}/job/${id}`,
        checkSuite: { app: { slug: "github-actions" }, workflowRun: null },
      })),
    );
    const object = { oid: variables?.commit, statusCheckRollup: { contexts: fakeContexts(nodes) } };
    return { status: 200, body: { data: { repository: { object } } } };
  };
  return {
    runs,
    cancelled,
    respond(request: FakeCiRequest): GitHubResponse | null {
      const cancel = /\/actions\/runs\/(\d+)\/cancel$/.exec(request.path);
      const target = cancel && runs.find((run) => run.id === Number(cancel[1]));
      if (request.method === "POST" && target) {
        if (target.status === "completed") return { status: 409, body: {} };
        Object.assign(target, { status: "completed", conclusion: "cancelled" });
        cancelled.push(target.id);
        return { status: 202, body: {} };
      }
      if (request.path === "/graphql") return checks(request);
      if (request.method !== "GET") return null;
      const repository = request.path.split("/").slice(2, 4).join("/");
      const found = listed(request.path);
      if (found)
        return {
          status: 200,
          body: {
            total_count: found.length,
            workflow_runs: found.map((run) => shown(repository, run)),
          },
        };
      const jobs = /\/actions\/runs\/(\d+)\/(?:attempts\/\d+\/)?jobs\?/.exec(request.path);
      const run = jobs && runs.find((each) => each.id === Number(jobs[1]));
      if (!run?.jobs) return null;
      return {
        status: 200,
        body: {
          total_count: run.jobCount ?? run.jobs.length,
          jobs: jobsOf(run).map((job) => ({
            run_id: run.id,
            head_sha: run.head_sha,
            run_attempt: run.run_attempt ?? 1,
            ...job,
          })),
        },
      };
    },
  };
}

export type FakeGitData = {
  tip: string | null;
  trees: Map<string, string[]>;
  commits: Map<string, { tree: string; parents: string[]; message: string }>;
  blobs: string[];
  refWrites: { method: string; body: unknown }[];
  rejectRefWrites: number;
  failPath: string | null;
  respond(request: { method: string; path: string; body?: unknown }): GitHubResponse | null;
};

export function createFakeGitData(options: { files?: string[] } = {}): FakeGitData {
  let next = 0;
  const sha = (kind: string) => `${kind}${String(++next).padStart(40 - kind.length, "0")}`;
  const data: FakeGitData = {
    tip: null,
    trees: new Map(),
    commits: new Map(),
    blobs: [],
    refWrites: [],
    rejectRefWrites: 0,
    failPath: null,
    respond(request) {
      const match = /^\/repos\/[^/]+\/[^/]+\/git\/(.+)$/.exec(request.path);
      if (!match) return null;
      const path = match[1]!;
      if (data.failPath !== null && path.startsWith(data.failPath))
        return { status: 500, body: { message: "synthetic failure" } };
      const body = (request.body ?? {}) as Record<string, unknown>;
      if (request.method === "GET" && path === "ref/paws/evidence")
        return data.tip === null
          ? { status: 404, body: { message: "Not Found" } }
          : { status: 200, body: { ref: "refs/paws/evidence", object: { sha: data.tip } } };
      const commit = /^commits\/(\w+)$/.exec(path);
      if (request.method === "GET" && commit) {
        const found = data.commits.get(commit[1]!);
        return found ? { status: 200, body: { sha: commit[1], tree: { sha: found.tree } } } : null;
      }
      const tree = /^trees\/(\w+)$/.exec(path);
      if (request.method === "GET" && tree) {
        const paths = data.trees.get(tree[1]!) ?? [];
        return { status: 200, body: { tree: paths.map((p) => ({ path: p, type: "blob" })) } };
      }
      if (request.method === "POST" && path === "blobs") {
        data.blobs.push(String(body.content));
        return { status: 201, body: { sha: sha("b") } };
      }
      if (request.method === "POST" && path === "trees") {
        const base =
          typeof body.base_tree === "string" ? (data.trees.get(body.base_tree) ?? []) : [];
        const added = (body.tree as { path: string }[]).map((entry) => entry.path);
        const id = sha("t");
        data.trees.set(id, [...new Set([...base, ...added])]);
        return { status: 201, body: { sha: id } };
      }
      if (request.method === "POST" && path === "commits") {
        const id = sha("c");
        data.commits.set(id, {
          tree: String(body.tree),
          parents: body.parents as string[],
          message: String(body.message),
        });
        return { status: 201, body: { sha: id } };
      }
      if (
        (request.method === "POST" && path === "refs") ||
        (request.method === "PATCH" && path === "refs/paws/evidence")
      ) {
        data.refWrites.push({ method: request.method, body: request.body });
        if (data.rejectRefWrites > 0) {
          data.rejectRefWrites--;
          const moved = sha("c");
          const tip = data.tip === null ? null : data.commits.get(data.tip)!;
          const treeId = sha("t");
          data.trees.set(treeId, tip ? [...data.trees.get(tip.tree)!] : []);
          data.commits.set(moved, {
            tree: treeId,
            parents: data.tip === null ? [] : [data.tip],
            message: "another publication",
          });
          data.tip = moved;
          return { status: 422, body: { message: "Update is not a fast forward" } };
        }
        data.tip = String(body.sha);
        return {
          status: request.method === "POST" ? 201 : 200,
          body: { object: { sha: body.sha } },
        };
      }
      return null;
    },
  };
  if (options.files) {
    const treeId = sha("t");
    const commitId = sha("c");
    data.trees.set(treeId, options.files);
    data.commits.set(commitId, { tree: treeId, parents: [], message: "existing" });
    data.tip = commitId;
  }
  return data;
}

/* Why: A pull request as GitHub's REST API sends it. */
export function fakePull(
  pull: { number: number; branch: string; sha: string; repository: string } & Partial<{
    state: "open" | "closed";
    merged: string;
    title: string;
    body: string;
    base: string;
    fork: string;
  }>,
) {
  const base = { ref: pull.base ?? "main", sha: "0".repeat(40) };
  return {
    number: pull.number,
    html_url: `https://github.com/${pull.repository}/pull/${pull.number}`,
    title: pull.title ?? "A pull request",
    body: pull.body ?? "",
    state: pull.merged ? "closed" : (pull.state ?? "open"),
    merged: Boolean(pull.merged),
    merged_at: pull.merged ? "2026-01-02T00:00:00Z" : null,
    merge_commit_sha: pull.merged ?? null,
    user: { login: "paws[bot]", type: "Bot" },
    head: { ref: pull.branch, sha: pull.sha, repo: { full_name: pull.fork ?? pull.repository } },
    base: { ...base, repo: { full_name: pull.repository } },
    created_at: "2026-01-01T00:00:00Z",
  };
}
