import { askSteps as rawAsk } from "../../src/questions";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { blockingIssuesSteps } from "../../src/intake";
import { mergeWaitActions } from "../../src/loop";
import { parkMerge } from "../../src/merge";
import { FakeClock } from "../../src/core";
import {
  applyWorkItemEventSteps,
  claimNextJob,
  enqueueJob,
  beginImplementRun,
  enterMergeQueue,
  finishCloseoutProgressSteps,
  getConfirmedRemoteMergeSteps,
  getWorkItemSteps,
  insertQueuedItem,
  markCloseoutAcceptedSteps,
  markRunSteps,
  getItemCandidate,
  recordItemCandidate,
  recordItemPullRequestSteps,
  saveCheckpointSteps,
  DEFAULT_PULL_FEEDBACK_WAIT,
  type PullFeedbackWait,
  type Db,
  type TaskMergeSettings,
  type WorkItemRecord,
  syncSteps,
} from "../../src/db";
import { defaultGitExec, type GitExec } from "../../src/git";
import { type GitHubResponse } from "../../packages/plugin-github/src/host-fault";
import {
  createFakeGitHub,
  fakeMergeReadiness,
  fakeRequiredChecks,
  fakeWorkflowReads,
  readPullCi,
  readPullMergeable,
  type FakeMergeQueue,
  type FakeWorkflows,
  type GitHubBinding,
  type GitHubClient,
} from "../../packages/plugin-github/src/github";
import {
  advanceMerge,
  type MainPolicyUnreadable,
  type MergeCapabilities,
  type MergeResultPolicyError,
  type RunnerRebase,
} from "../../src/merge/advance";
import type { CodeHost } from "../../src/plugins";
import { joinFakeWorkspaceSteps } from "../fake-workspace";
import type { RiskApproval } from "../../src/merge/mergeable";
import { gitHubRepository } from "../../packages/plugin-github/src/host";
import { mergePublication, mergePull } from "../../src/loop/merge-host";
import { returnQueuedConflicts } from "../../src/merge/queue-conflicts";
import type { MergeAsk } from "../../src/merge/returns";
import type { MergeStep } from "../../src/merge/step";

export {
  createFakeMergeQueue,
  fakeWorkflowCheck,
  type FakeWorkflows,
} from "../../packages/plugin-github/src/github";

const exec = promisify(execFile);

export const CLOSEOUT_DIGEST = "sha256:harness-policy";

export const CLOSEOUT_RECHECK_DIGEST = "sha256:harness-recheck";

type CheckNodes = ReturnType<
  typeof fakeMergeReadiness
>["data"]["repository"]["object"]["statusCheckRollup"]["contexts"]["nodes"];

export type Line = { kind: "thought" | "status" | "afterPullRequest"; body: string };

export type HarnessItem = {
  id: string;
  worktree: string;
  pull: number;
  accepted: string;
  base: string;
};

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await exec("git", ["-C", cwd, ...args])).stdout.trim();
}

async function identity(dir: string): Promise<void> {
  await git(dir, "config", "user.email", "paws-test@example.com");
  await git(dir, "config", "user.name", "Paws Test");
  await git(dir, "config", "commit.gpgsign", "false");
}

export const LOG_TAIL = "bun test v1.4.2\n✗ formats an empty list\n 1 fail";

export function failingTest(): CheckNodes {
  return [
    { name: "lint", conclusion: "SUCCESS", detailsUrl: "https://ci.example/0" },
    {
      name: "test",
      conclusion: "FAILURE",
      detailsUrl: "https://ci.example/1",
      databaseId: 77,
      checkSuite: {
        app: { slug: "github-actions" },
        workflowRun: {
          event: "pull_request",
          url: "https://github.com/acme/app/actions/runs/900",
          file: { path: ".github/workflows/ci.yml" },
        },
      },
    },
    { name: "e2e", conclusion: "SUCCESS", detailsUrl: "https://ci.example/2" },
  ];
}

export function pendingCi(): CheckNodes {
  return [{ name: "ci", conclusion: null, detailsUrl: null }];
}

type GraphqlBody = { query: string; variables: Record<string, unknown> };

type HarnessOptions = {
  settings?: Partial<Pick<TaskMergeSettings, "order" | "mainMoved">>;
  queue?: FakeMergeQueue;
  mirror?: boolean;
  storedCandidates?: boolean;
  githubMirrors?: boolean;
};

export async function mergeHarnessPg(
  open: { db: Db; close(): Promise<void> },
  options: HarnessOptions = {},
) {
  return { ...(await harness(open.db, options, open.close)), db: open.db };
}

async function harness(store: Db, options: HarnessOptions, close: () => Promise<void>) {
  const root = await mkdtemp(path.join(tmpdir(), "paws-advance-"));
  const bare = path.join(root, "origin.git");
  const mirror = options.mirror ? path.join(root, "repos", "acme", "app.git") : undefined;
  const candidate = (id: string) => `refs/paws/candidates/${id}`;
  const seed = path.join(root, "seed");
  await exec("git", ["init", "--bare", "-b", "main", bare]);
  await exec("git", ["clone", "-q", bare, seed]);
  await identity(seed);
  await writeFile(path.join(seed, "README.md"), "demo\n");
  await writeFile(path.join(seed, "ok.txt"), "base\n");
  await git(seed, "add", ".");
  await git(seed, "commit", "-qm", "init");
  await git(seed, "push", "-q", "origin", "HEAD:main");
  if (mirror && !options.storedCandidates)
    await exec("git", ["clone", "-q", "--bare", bare, mirror]);
  const laneHead = async (item: HarnessItem) => {
    if (options.storedCandidates) return (await getItemCandidate(store, item.id))!.sha;
    return mirror
      ? git(mirror, "rev-parse", candidate(item.id))
      : git(item.worktree, "rev-parse", "HEAD");
  };
  const adopt = async (item: { id: string; worktree: string }) => {
    if (mirror && !options.storedCandidates)
      await git(mirror, "fetch", "-q", item.worktree, `+HEAD:${candidate(item.id)}`);
    if (options.storedCandidates)
      await recordItemCandidate(store, {
        itemId: item.id,
        sha: await git(item.worktree, "rev-parse", "HEAD"),
        branch: `paws/${item.id}`,
        recordedAt: clock.now(),
      });
  };

  const clock = new FakeClock(1_000_000);
  const github = createFakeGitHub();
  const items = new Map<string, HarnessItem>();
  const payloads = new Map<string, Record<string, unknown>>();
  const lines: Line[] = [];
  const keys = new Set<string>();
  const verified: string[] = [];
  const completed: string[] = [];
  const settings: Pick<TaskMergeSettings, "order" | "mainMoved"> = {
    order: options.settings?.order ?? "ci-green",
    mainMoved: options.settings?.mainMoved ?? "closeout",
  };
  const state = {
    ci: (_head: string): CheckNodes | undefined => undefined,
    baseCi: (): CheckNodes | undefined => undefined,
    pullHead: (head: string): string => head,
    reviews: new Map<number, "REVIEW_REQUIRED" | "CHANGES_REQUESTED" | "APPROVED" | "UNREADABLE">(),
    policyDigest: CLOSEOUT_DIGEST as string | null,
    recheckDigest: CLOSEOUT_RECHECK_DIGEST,
    ciMappings: [] as { id: string; ci: string; selectsTests?: boolean }[],
    mainPolicy: null as MainPolicyUnreadable | null,
    policyHolds: [] as { id: string; repository: string; message: string }[],
    policyLoads: [] as string[],
    mergeResultPolicy: async (
      _worktree: string,
      _heads: { base: string; head: string },
    ): Promise<MergeResultPolicyError | undefined> => undefined,
    repositoryConfigError: undefined as MergeCapabilities["repositoryConfigError"],
    ciFixAttempts: 3,
    feedbackWait: DEFAULT_PULL_FEEDBACK_WAIT as PullFeedbackWait,
    ciReads: [] as string[],
    ciReruns: [] as string[],
    runJobs: (_run: number): unknown[] | undefined => undefined,
    stopped: false,
    orders: new Map<string, TaskMergeSettings["order"]>(),
    upToDateRule: false,
    required: [] as string[],
    workflows: {} as FakeWorkflows,
    packages: [] as string[],
    risk: (_head: string): RiskApproval => "not_required",
    riskAsked: [] as string[],
    sameRiskRules: () => true,
    lanes: new Map<string, string>(),
    parallel: 1,
    blockedBy: new Map<string, string[]>(),
    handMerged: new Map<number, string>(),
    closedByHand: new Set<number>(),
    handMergeSeenAfter: 0,
    mergeReadUnknown: false,
    dropMergeResponse: false,
    mergeResponseStatus: 200,
    mergeDenial: null as (() => Promise<GitHubResponse | null>) | null,
    sleeps: [] as number[],
    mergeState: null as string | null,
    beforeMergeToken: (_purpose?: string): void => {},
    beforeGit: (_args: string[], _env?: NodeJS.ProcessEnv): void => {},
    gitCwds: [] as string[],
    lazyMergeable: new Map<number, number>(),
    pullReads: new Map<number, number>(),
    onPullRead: async (_number: number): Promise<void> => {},
    squashGate: null as Promise<void> | null,
    squashing: false,
    publication: new AbortController(),
    runnerRebase: null as
      | ((
          id: string,
          heads: { head: string; main: string },
          signal: AbortSignal,
        ) => Promise<RunnerRebase>)
      | null,
    updateBranch: null as ((id: string) => Promise<GitHubResponse | null>) | null,
    branchUpdates: [] as { id: string; expectedHead: string }[],
    compareDiffStatus: 200,
    baseBranch: "main",
    wrapHost: (host: CodeHost): CodeHost => host,
  };
  const publishedIds: string[] = [];
  const handMergeReads: string[] = [];
  let jobId = 0;

  const client: GitHubClient = {
    async request(req): Promise<GitHubResponse> {
      const queued = await options.queue?.respond(req);
      if (queued) return queued;
      if (req.path.endsWith("/actions/jobs/77/logs")) return { status: 200, body: `${LOG_TAIL}\n` };
      const jobs = state.runJobs(Number(/\/actions\/runs\/(\d+)\/jobs\?/.exec(req.path)?.[1]));
      if (jobs) return { status: 200, body: { total_count: jobs.length, jobs } };
      if (req.path === "/graphql") {
        const update = await updateBranch(req.body as GraphqlBody);
        if (update) return update;
        const variables = (req.body as { variables: { number?: number; head?: string } })
          .variables as { number: number; head?: string };
        if (variables.number === undefined)
          return { status: 200, body: { data: { repository: { mergeQueue: null } } } };
        if (variables.head === undefined && state.reviews.get(variables.number) === "UNREADABLE")
          return { status: 502, body: {} };
        if (variables.head === undefined)
          return {
            status: 200,
            body: {
              data: {
                repository: {
                  pullRequest: { reviewDecision: state.reviews.get(variables.number) ?? null },
                },
              },
            },
          };
        const body = fakeMergeReadiness(variables.head);
        const nodes = state.ci(variables.head);
        if (nodes) body.data.repository.object.statusCheckRollup.contexts.nodes = nodes;
        const baseNodes = state.baseCi();
        if (baseNodes)
          body.data.repository.pullRequest.baseRef.target.statusCheckRollup.contexts.nodes =
            baseNodes;
        body.data.repository.pullRequest.headRefOid = state.pullHead(variables.head);
        body.data.repository.pullRequest.baseRefName = state.baseBranch;
        body.data.repository.pullRequest.createdAt = "1970-01-01T00:00:00Z";
        body.data.repository.pullRequest.baseRef.target.oid = await baseTip();
        if (state.handMerged.has(variables.number))
          (body.data.repository.pullRequest as { state: string }).state = "MERGED";
        else if (state.closedByHand.has(variables.number))
          (body.data.repository.pullRequest as { state: string }).state = "CLOSED";
        return { status: 200, body };
      }
      if (state.upToDateRule && req.method === "GET" && req.path.includes("/rules/branches/main"))
        return {
          status: 200,
          body: [
            {
              type: "required_status_checks",
              parameters: { strict_required_status_checks_policy: true },
            },
          ],
        };
      const checkRuns = /^\/repos\/acme\/app\/commits\/([0-9a-f]+)\/check-runs/.exec(req.path);
      if (req.method === "GET" && checkRuns) {
        const nodes = state.ci(checkRuns[1]!) ?? [];
        return {
          status: 200,
          body: {
            check_runs: nodes.map((node) => ({
              name: node?.name ?? node?.context ?? "",
              started_at: node?.startedAt ?? null,
              completed_at: node?.completedAt ?? null,
              status: node?.conclusion ? "completed" : "in_progress",
              conclusion: node?.conclusion?.toLowerCase() ?? null,
              html_url: node?.detailsUrl ?? null,
              app: node?.checkSuite?.app ?? null,
            })),
          },
        };
      }
      const read = req.method === "GET" && (await gitRead(req));
      if (read) return read;
      if (req.method === "POST" && req.path.endsWith("/rerun-failed-jobs")) {
        state.ciReruns.push(req.path);
        return { status: 201, body: {} };
      }
      const required =
        fakeRequiredChecks(req, { protection: state.required }) ??
        (state.workflows.files ? fakeWorkflowReads(req, state.workflows) : null);
      if (required) return required;
      const pull = /^\/repos\/acme\/app\/pulls\/(\d+)$/.exec(req.path);
      if (req.method === "GET" && pull) return pullResponse(Number(pull[1]));
      if (req.method === "PUT" && req.path.endsWith("/merge")) {
        state.squashing = true;
        await state.squashGate;
        if (state.mergeResponseStatus === 403) return { status: 403, body: {} };
        const denied = await state.mergeDenial?.();
        if (denied) return denied;
        const body = req.body as { sha: string; commit_title: string };
        const number = Number(req.path.split("/").at(-2));
        if (state.handMerged.has(number))
          return { status: 405, body: { message: "not mergeable" } };
        const result = await github.merge({
          repository: "acme/app",
          number,
          expectedHeadSha: body.sha,
        });
        if (state.dropMergeResponse || state.mergeResponseStatus !== 200)
          state.handMerged.set(number, result.sha);
        if (state.dropMergeResponse) {
          throw new Error("The connection closed before GitHub answered.");
        }
        return { status: state.mergeResponseStatus, body: { sha: result.sha, merged: true } };
      }
      return { status: 404, body: {} };
    },
  };

  async function gitRead(req: { path: string; accept?: string }): Promise<GitHubResponse | null> {
    const at = (...args: string[]) => exec("git", ["-C", bare, ...args]).then((r) => r.stdout);
    const ref = /^\/repos\/acme\/app\/git\/ref\/(heads\/.+)$/.exec(req.path);
    if (ref) {
      const sha = await at("rev-parse", "--verify", `refs/${ref[1]}`).catch(() => null);
      if (sha === null) return { status: 404, body: {} };
      return { status: 200, body: { object: { sha: sha.trim(), type: "commit" } } };
    }
    const diffed = /^\/repos\/acme\/app\/compare\/([^.]+)\.\.\.([^?]+)$/.exec(req.path);
    if (diffed && req.accept === "diff") {
      if (state.compareDiffStatus !== 200) return { status: state.compareDiffStatus, body: "" };
      const [, base, head] = diffed as unknown as [string, string, string];
      return {
        status: 200,
        body: await at("diff", (await at("merge-base", base, head)).trim(), head),
      };
    }
    const compared = /^\/repos\/acme\/app\/compare\/([^.]+)\.\.\.([^?]+)\?(.*)$/.exec(req.path);
    if (compared) {
      const [, base, head, query] = compared as unknown as [string, string, string, string];
      const params = new URLSearchParams(query);
      const perPage = Number(params.get("per_page") ?? 30);
      const page = Number(params.get("page") ?? 1);
      const mergeBase = (await at("merge-base", base, head)).trim();
      const ahead = (await at("rev-list", "--reverse", `${mergeBase}..${head}`))
        .split("\n")
        .filter(Boolean);
      const behind = Number((await at("rev-list", "--count", `${mergeBase}..${base}`)).trim());
      const status = ahead.length
        ? behind
          ? "diverged"
          : "ahead"
        : behind
          ? "behind"
          : "identical";
      return {
        status: 200,
        body: {
          status,
          merge_base_commit: { sha: mergeBase },
          total_commits: ahead.length,
          commits: ahead.slice((page - 1) * perPage, page * perPage).map((sha) => ({ sha })),
        },
      };
    }
    const commit = /^\/repos\/acme\/app\/commits\/([0-9a-f]{40})(\?.*)?$/.exec(req.path);
    if (!commit) return null;
    if (req.accept === "diff")
      return { status: 200, body: await at("diff", `${commit[1]}^`, commit[1]!) };
    const parents = (await at("rev-list", "--parents", "-n1", commit[1]!)).trim().split(" ");
    return {
      status: 200,
      body: { sha: commit[1], parents: parents.slice(1).map((sha) => ({ sha })) },
    };
  }

  async function updateBranch(body: GraphqlBody): Promise<GitHubResponse | null> {
    const { query, variables } = body;
    const id = String(variables.id ?? "").replace(/^PR_/, "");
    if (query.startsWith("query PullRequestBranch")) {
      const pull = [...items.values()].find((item) => item.pull === variables.number);
      if (!pull) return { status: 200, body: { data: { repository: { pullRequest: null } } } };
      const headRefOid = await git(bare, "rev-parse", `refs/heads/paws/${pull.id}`);
      return {
        status: 200,
        body: { data: { repository: { pullRequest: { id: `PR_${pull.id}`, headRefOid } } } },
      };
    }
    if (!query.startsWith("mutation UpdatePullRequestBranch")) return null;
    const expectedHead = String(variables.expectedHead);
    state.branchUpdates.push({ id, expectedHead });
    const answer = await state.updateBranch?.(id);
    if (answer) return answer;
    const clone = path.join(root, `github-update-${state.branchUpdates.length}`);
    await exec("git", ["clone", "-q", bare, clone]);
    await identity(clone);
    await git(clone, "checkout", "-q", expectedHead);
    await git(clone, "rebase", "-q", "origin/main");
    await git(clone, "push", "-qf", "origin", `HEAD:refs/heads/paws/${id}`);
    const headRefOid = await git(clone, "rev-parse", "HEAD");
    return {
      status: 200,
      body: { data: { updatePullRequestBranch: { pullRequest: { headRefOid } } } },
    };
  }

  const binding: GitHubBinding = {
    appId: "1",
    installationId: "2",
    privateKeyPem: "unused",
    client,
    tokenProvider: {
      mode: "app",
      tokenFor: async (purpose) => {
        state.beforeMergeToken(purpose);
        return "ghs_test";
      },
    },
  };

  const target = { owner: "acme", repo: "app", remoteUrl: bare };

  function openPull(item: HarnessItem, current: WorkItemRecord) {
    const bound = gitHubRepository(binding, target, async () => {});
    return mergePull(
      {
        repository: target,
        pull: { number: item.pull, url: `https://github.com/acme/app/pull/${item.pull}` },
        head: current.checkpoint?.wipCommit ?? item.accepted,
        signal: state.publication.signal,
      },
      bound,
      state.wrapHost(bound.host),
    );
  }

  function readPull(prNumber: number) {
    return readPullMergeable({
      client,
      owner: "acme",
      repo: "app",
      prNumber,
      tokenProvider: { mode: "app", tokenFor: async () => "ghs_test" },
      sleep: async () => {},
    });
  }

  const baseTip = () => git(bare, "rev-parse", state.baseBranch);

  function behindMain(id: string): Promise<boolean> {
    const branch = `refs/heads/paws/${id}`;
    return git(bare, "merge-base", "--is-ancestor", "refs/heads/main", branch).then(
      () => false,
      () => true,
    );
  }

  async function pullResponse(number: number): Promise<GitHubResponse> {
    state.pullReads.set(number, (state.pullReads.get(number) ?? 0) + 1);
    await state.onPullRead(number);
    const id = [...items.values()].find((item) => item.pull === number)?.id;
    if (id === undefined) return { status: 404, body: {} };
    const head = state.pullHead(await git(bare, "rev-parse", `refs/heads/paws/${id}`));
    const merged = state.handMerged.get(number);
    const repo = { full_name: "acme/app" };
    const shown = {
      number,
      html_url: `https://github.com/acme/app/pull/${number}`,
      title: `${id} change`,
      body: "",
      user: { login: "paws[bot]", type: "Bot" },
      state: merged === undefined && !state.closedByHand.has(number) ? "open" : "closed",
      merged: merged !== undefined,
      merged_at: merged === undefined ? null : "2026-01-02T00:00:00Z",
      merge_commit_sha: merged ?? null,
      created_at: "1970-01-01T00:00:00Z",
      head: { ref: `paws/${id}`, sha: head, repo },
      base: { ref: state.baseBranch, sha: await baseTip(), repo },
    };
    const lazy = state.lazyMergeable.get(number) ?? 0;
    if (lazy > 0) {
      state.lazyMergeable.set(number, lazy - 1);
      return { status: 200, body: { ...shown, mergeable: null, mergeable_state: "unknown" } };
    }
    const merges = await exec("git", [
      "-C",
      bare,
      "merge-tree",
      "--write-tree",
      "refs/heads/main",
      `refs/heads/paws/${id}`,
    ]).then(
      () => true,
      () => false,
    );
    return {
      status: 200,
      body: {
        ...shown,
        mergeable: merges,
        mergeable_state:
          state.mergeState ??
          (!merges ? "dirty" : state.upToDateRule && (await behindMain(id)) ? "behind" : "clean"),
      },
    };
  }

  async function addItem(
    id: string,
    change: { file?: string; content?: string } = {},
  ): Promise<HarnessItem> {
    const worktree = path.join(root, id);
    await exec("git", ["clone", "-q", bare, worktree]);
    await identity(worktree);
    await git(worktree, "checkout", "-qb", `paws/${id}`);
    const file = path.join(worktree, change.file ?? `${id}.txt`);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, change.content ?? `${id}\n`);
    await git(worktree, "add", ".");
    await git(worktree, "commit", "-qm", `${id} change`);
    await git(worktree, "push", "-q", "origin", `HEAD:paws/${id}`);
    const head = await git(worktree, "rev-parse", "HEAD");
    const base = await git(worktree, "rev-parse", "origin/main");
    await insertQueuedItem(store, { id, now: clock.now(), sessionKey: `ses-${id}` });
    await store.transaction((q) => joinFakeWorkspaceSteps(q, id, true));
    const { run } = await beginImplementRun(store, id, clock.now());
    await enterMergeQueue(store, id, {
      phase: "merge_queue",
      baseSha: base,
      wipCommit: head,
    });
    await store.run((q) => markRunSteps(q, run.id, "ended", clock.now()));
    await acceptHead(id, base, head);
    const item = { id, worktree, pull: items.size + 1, accepted: head, base };
    await adopt(item);
    items.set(id, item);
    await store.run((q) =>
      recordItemPullRequestSteps(q, {
        itemId: id,
        pullNumber: item.pull,
        pullUrl: `https://github.com/acme/app/pull/${item.pull}`,
        openedAt: clock.now(),
      }),
    );
    payloads.set(id, { itemId: id, head, summary: "Closeout accepted." });
    return item;
  }

  async function acceptHead(id: string, base: string, head: string): Promise<void> {
    await store.transaction((q) =>
      finishCloseoutProgressSteps(
        q,
        id,
        {
          taskId: id,
          base,
          head,
          policyDigest: CLOSEOUT_DIGEST,
          policyPath: null,
          recheckDigest: CLOSEOUT_RECHECK_DIGEST,
        },
        "accepted",
        clock.now(),
      ),
    );
    await store.run((q) => markCloseoutAcceptedSteps(q, id, head));
  }

  async function requeue(id: string, fix?: string): Promise<string> {
    const item = items.get(id)!;
    if (fix !== undefined) {
      await writeFile(path.join(item.worktree, `${id}.txt`), fix);
      await git(item.worktree, "commit", "-qam", `${id} fix`);
      await git(item.worktree, "push", "-qf", "origin", `HEAD:paws/${id}`);
      await adopt(item);
    }
    const head = await laneHead(item);
    const current = (await store.run((q) => getWorkItemSteps(q, id)))!;
    const event = (name: "dispatched" | "turn_ended" | "closeout_accepted") =>
      store.transaction((q) => applyWorkItemEventSteps(q, id, name));
    if (current.state === "queued") await event("dispatched");
    await event("turn_ended");
    await event("closeout_accepted");
    await store.run((q) =>
      saveCheckpointSteps(q, id, { ...current.checkpoint!, phase: "merge_queue", wipCommit: head }),
    );
    await acceptHead(id, current.checkpoint?.baseSha ?? "", head);
    payloads.set(id, { itemId: id, head, summary: "Closeout accepted." });
    return head;
  }

  async function closeout(id: string): Promise<string> {
    const item = items.get(id)!;
    const head = await laneHead(item);
    const base = options.storedCandidates
      ? await git(bare, "rev-parse", "main")
      : await git(mirror ?? item.worktree, "rev-parse", "refs/paws/upstream-main");
    verified.push(head);
    if ((await store.run((q) => getWorkItemSteps(q, id)))?.state === "verifying")
      await store.transaction((q) => applyWorkItemEventSteps(q, id, "closeout_accepted"));
    await store.run((q) =>
      saveCheckpointSteps(q, id, { phase: "merge_queue", baseSha: base, wipCommit: head }),
    );
    await acceptHead(id, base, head);
    payloads.set(id, { itemId: id, head, summary: "Closeout accepted." });
    return head;
  }

  async function remoteHead(id: string): Promise<string> {
    return git(bare, "rev-parse", `refs/heads/paws/${id}`);
  }

  async function moveMain(file: string, content: string, removed: string[] = []): Promise<string> {
    await git(seed, "pull", "-q", "--ff-only", "origin", "main");
    for (const gone of removed) await git(seed, "rm", "-q", gone);
    await mkdir(path.dirname(path.join(seed, file)), { recursive: true });
    await writeFile(path.join(seed, file), content);
    await git(seed, "add", ".");
    await git(seed, "commit", "-qm", `main changes ${file}`);
    await git(seed, "push", "-q", "origin", "HEAD:main");
    return git(seed, "rev-parse", "HEAD");
  }

  function capabilities(id: string): MergeCapabilities {
    const item = items.get(id)!;
    return {
      ask,
      now: () => clock.now(),
      sleep: async (ms) => void state.sleeps.push(ms),
      stopped: async () => {
        const current = await store.run((q) => getWorkItemSteps(q, id));
        return (
          state.stopped ||
          current === null ||
          current.state === "cancelled" ||
          current.state === "paused" ||
          current.cancelRequested
        );
      },
      session: (current) => current.sessionKey,
      fetchMain: async () => {
        if (options.storedCandidates) return git(bare, "rev-parse", "main");
        const repo = mirror ?? item.worktree;
        await git(repo, "fetch", "-q", bare, "+refs/heads/main:refs/paws/upstream-main");
        return git(repo, "rev-parse", "refs/paws/upstream-main");
      },
      ciFixAttempts: async () => state.ciFixAttempts,
      feedbackWait: async () => state.feedbackWait,
      readPullCi: async (_, pull) => {
        state.ciReads.push(pull.head);
        return readPullCi({
          client,
          owner: "acme",
          repo: "app",
          prNumber: pull.number,
          head: pull.head,
          tokenProvider: { mode: "app", tokenFor: async () => "ghs_test" },
        });
      },
      readPull: (_, prNumber) => readPull(prNumber),
      mergeLane: async (current) => state.lanes.get(current.id) ?? "",
      mergeParallel: () => state.parallel,
      dependencyHold: function* (q, itemId) {
        const open = yield* blockingIssuesSteps(q, itemId);
        for (const blocker of state.blockedBy.get(itemId) ?? [])
          if ((yield* getConfirmedRemoteMergeSteps(q, blocker)) === null) open.push(blocker);
        return open.length ? open : null;
      },
      voice: {
        thought: (_q, _, body, key) => syncSteps(() => say("thought", body, key)),
        status: (_q, _, body, key) => syncSteps(() => say("status", body, key)),
        afterPullRequest: (_, body, key) => say("afterPullRequest", body, key),
        flush: async () => {},
      },
      openPull: async (current) => openPull(item, current),
      hostOf: () => openPull(item, { checkpoint: null } as WorkItemRecord).host,
      publish: async (current) => {
        publishedIds.push(current.id);
        const gitExec: GitExec = async (args, gitOptions) => {
          state.beforeGit(args, gitOptions.env);
          state.gitCwds.push(gitOptions.cwd);
          return defaultGitExec()(args, gitOptions);
        };
        const head = options.storedCandidates && (await getItemCandidate(store, id))?.sha;
        return mergePublication(
          { ...openPull(item, current), ...(head ? { head } : {}) },
          gitHubRepository({ ...binding, gitExec }, target),
          {
            worktree: mirror ?? item.worktree,
            ...(mirror
              ? {
                  ref: options.storedCandidates
                    ? (await getItemCandidate(store, id))!.sha
                    : candidate(id),
                  ...(options.storedCandidates ? { storedCandidate: true } : {}),
                }
              : {}),
            issue: id,
            branchKey: id,
            summary: "Closeout accepted.",
            closes: true,
            commit: { title: `${id} change` },
            fromGitHub: options.githubMirrors === false,
          },
        );
      },
      settings: async () => ({
        ...settings,
        order: state.orders.get(id) ?? settings.order,
        resolved: {},
      }),
      policyDigests: async () =>
        state.mainPolicy ??
        (state.policyDigest === null
          ? null
          : { digest: state.policyDigest, recheck: state.recheckDigest, ci: state.ciMappings }),
      holdForPolicy: async (current, repository, unreadable) => {
        const message = `held: ${unreadable.message} (${unreadable.commit ?? "unknown"})`;
        state.policyHolds.push({ id: current.id, repository, message });
        return message;
      },
      policyLoads: async (repository) => {
        state.policyLoads.push(repository);
      },
      mergeResultPolicy: (_, worktree, heads) => state.mergeResultPolicy(worktree, heads),
      repositoryConfigError: state.repositoryConfigError,
      packages: async () => state.packages,
      mirrorsOff: () => options.githubMirrors === false,
      assertReady: async () => {},
      riskApproval: async (_, published) => state.risk(published.head),
      sameRiskRules: async () => () => syncSteps(() => state.sameRiskRules()),
      askRiskApproval: async (_, published) => {
        state.riskAsked.push(published.head);
        return { kind: "asked" };
      },
      mergedOutsideLane: async () => {
        handMergeReads.push(id);
        if (state.mergeReadUnknown) return "unknown";
        const sha = state.handMerged.get(item.pull);
        if (sha === undefined || handMergeReads.length <= state.handMergeSeenAfter) return null;
        return {
          repositoryOwner: "acme",
          repositoryName: "app",
          pullNumber: item.pull,
          pullUrl: `https://github.com/acme/app/pull/${item.pull}`,
          mergeSha: sha,
        };
      },
      completed: () => completed.push(id),
      ...(state.runnerRebase
        ? { runnerRebase: (_, heads, signal) => state.runnerRebase!(id, heads, signal) }
        : {}),
    };
  }

  function say(kind: Line["kind"], body: string, key: string): void {
    if (keys.has(key)) return;
    keys.add(key);
    lines.push({ kind, body });
  }

  async function pass(
    id: string,
    jobPayload?: Record<string, unknown>,
    plane = store,
  ): Promise<MergeStep> {
    jobId += 1;
    const payload = jobPayload ?? payloads.get(id)!;
    const step = await advanceMerge(plane, { itemId: id, payload, jobId }, capabilities(id));
    if (step.kind === "wait" && step.githubReview) {
      const queue = "native-review-" + jobId;
      await enqueueJob(store, { queue, payload, now: clock.now() });
      const job = (await claimNextJob(store, { queues: [queue], now: clock.now() }))!;
      await parkMerge(store, job, clock.now(), step, mergeWaitActions);
    }
    if (step.kind === "wait")
      payloads.set(id, {
        ...payload,
        ...(step.base === undefined ? {} : { ciWaitBase: step.base }),
        ...(step.head === undefined ? {} : { ciWaitHead: step.head }),
        ...(step.summary === undefined ? {} : { ciWaitSummary: step.summary }),
        ...(step.githubQueue === undefined ? {} : { githubQueue: step.githubQueue }),
      });
    return step;
  }

  function sweep(main: string | null): Promise<string[]> {
    return returnQueuedConflicts(
      store,
      { repository: "acme/app", main },
      {
        ask,
        now: () => clock.now(),
        session: (current) => current.sessionKey,
        voice: {
          thought: (_q, _, body, key) => syncSteps(() => say("thought", body, key)),
          flush: async () => {},
        },
        readPull: (_, prNumber) => readPull(prNumber),
      },
    );
  }

  return {
    clock,
    hostOf: (id: string) => {
      const item = { ...items.get(id)! };
      return () => openPull(item, { checkpoint: null } as WorkItemRecord).host;
    },
    github,
    root,
    bare,
    mirror,
    candidate,
    state,
    settings,
    lines,
    verified,
    completed,
    published: publishedIds,
    addItem,
    requeue,
    closeout,
    remoteHead,
    moveMain,
    pass,
    sweep,
    git,
    bodies: (kind?: Line["kind"]) =>
      lines.filter((line) => kind === undefined || line.kind === kind).map((line) => line.body),
    cleanup: async () => {
      await close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

export type MergeHarness = Awaited<ReturnType<typeof mergeHarnessPg>>;
export type MergeHarnessPg = Awaited<ReturnType<typeof mergeHarnessPg>>;

const ask: MergeAsk = function* (q, { workspace, ...asker }, ...args) {
  const result = yield* rawAsk(q, asker, ...args);
  if (!workspace && (yield* getWorkItemSteps(q, asker.itemId))?.state !== "awaiting_input")
    yield* applyWorkItemEventSteps(q, asker.itemId, "blocking_question");
  return result;
};
