import { askSteps as rawAsk } from "../questions";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { FakeClock } from "../core";
import {
  applyWorkItemEventSteps,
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
  syncSteps,
} from "../db";
import {
  createFakeGitHub,
  defaultGitExec,
  fakeMergeReadiness,
  fakeRequiredChecks,
  fakeWorkflowReads,
  readPullCi,
  readPullMergeable,
  type FakeMergeQueue,
  type FakeWorkflows,
  type GitHubClient,
  type GitHubResponse,
} from "../github";
import {
  advanceMerge,
  type MainPolicyUnreadable,
  type MergeCapabilities,
  type MergeResultPolicyError,
  type RunnerRebase,
} from "./advance";
import type { RiskApproval } from "./mergeable";
import { returnQueuedConflicts } from "./queue-conflicts";
import type { MergeAsk } from "./returns";
import type { MergeStep } from "./step";
import { forgetBaseQueues } from "./base-queue";

const exec = promisify(execFile);

/** The policy digest the harness's Closeout runs record. */
export const CLOSEOUT_DIGEST = "sha256:harness-policy";

/** The digest of the checks marked `recheck: true` the harness's Closeout runs record. */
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
      checkSuite: { app: { slug: "github-actions" } },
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
  /**
   * Runner-backed items: the lane reads each head from `refs/paws/candidates/<id>` in one bare
   * mirror, and an item's clone stands in for its runner.
   */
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
  // A pooled test database reuses its store, so drop merge-queue answers an earlier test cached.
  forgetBaseQueues(store);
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
  /** Where the lane reads an item's head: its clone's HEAD, or its candidate ref in the mirror. */
  const laneHead = async (item: HarnessItem) => {
    if (options.storedCandidates) return (await getItemCandidate(store, item.id))!.sha;
    return mirror
      ? git(mirror, "rev-parse", candidate(item.id))
      : git(item.worktree, "rev-parse", "HEAD");
  };
  /** The candidate import: the mirror takes the head the item's runner made. */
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
  /** Heads Closeout ran on after the lane sent the item back to verifying. */
  const verified: string[] = [];
  const completed: string[] = [];
  const settings: Pick<TaskMergeSettings, "order" | "mainMoved"> = {
    order: options.settings?.order ?? "ci-green",
    mainMoved: options.settings?.mainMoved ?? "closeout",
  };
  const state = {
    ci: (_head: string): CheckNodes | undefined => undefined,
    /** The checks on main's head; none by default. */
    baseCi: (): CheckNodes | undefined => undefined,
    pullHead: (head: string): string => head,
    reviews: new Map<number, "REVIEW_REQUIRED" | "CHANGES_REQUESTED" | "APPROVED" | "UNREADABLE">(),
    /** The digest the lane reads now; acceptances record {@link CLOSEOUT_DIGEST}. */
    policyDigest: CLOSEOUT_DIGEST as string | null,
    /**
     * The digest of the checks marked `recheck: true` the lane reads now; acceptances record
     * {@link CLOSEOUT_RECHECK_DIGEST}.
     */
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
    /** GitHub's "Require branches to be up to date before merging" on main. */
    upToDateRule: false,
    required: [] as string[],
    workflows: {} as FakeWorkflows,
    packages: [] as string[],
    /** The risk approval the lane reads for head S; normal tier unless a test says otherwise. */
    risk: (_head: string): RiskApproval => "not_required",
    /** Heads the lane asked a person to approve. */
    riskAsked: [] as string[],
    /** Each task's merge-queue lane; the repository-wide lane unless a test says otherwise. */
    lanes: new Map<string, string>(),
    parallel: 1,
    /** Each task's Linear blockers; a blocker releases it once its merge is confirmed. */
    blockedBy: new Map<string, string[]>(),
    /** Pull requests a person merged on GitHub, by number, with the merge commit. */
    handMerged: new Map<number, string>(),
    /** Lane reads of GitHub's merge state for the task's pull request before it reports one. */
    handMergeSeenAfter: 0,
    mergeReadUnknown: false,
    /** GitHub merges the pull request, but its answer to the merge call never arrives. */
    dropMergeResponse: false,
    mergeResponseStatus: 200,
    mergeDenial: null as (() => Promise<GitHubResponse | null>) | null,
    /** Waits the lane asked for, in milliseconds. */
    sleeps: [] as number[],
    mergeState: null as string | null,
    /** Runs before each operation token the lane acquires, with its purpose. */
    beforeMergeToken: (_purpose?: string): void => {},
    beforeGit: (_args: string[], _env?: NodeJS.ProcessEnv): void => {},
    gitCwds: [] as string[],
    /** GitHub's `mergeable` before it has computed one: null reads to answer first, per pull. */
    lazyMergeable: new Map<number, number>(),
    /** Pull request reads, by number. */
    pullReads: new Map<number, number>(),
    /** Runs during each pull request read, as if other work went on while GitHub answered. */
    onPullRead: async (_number: number): Promise<void> => {},
    /** Held open while a squash is in flight; the squash goes on when it settles. */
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
    /** GitHub's answer to `updatePullRequestBranch`, which rebases the branch onto main by default. */
    updateBranch: null as ((id: string) => Promise<GitHubResponse | null>) | null,
    branchUpdates: [] as { id: string; expectedHead: string }[],
    /** GitHub's status for a comparison rendered as a diff. */
    compareDiffStatus: 200,
  };
  /** Tasks the lane published, in order: every lane attempt past the dependency check. */
  const publishedIds: string[] = [];
  /** Tasks whose lane turn asked GitHub whether their pull request merged by hand. */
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
        const variables = (req.body as { variables: { number: number; head?: string } }).variables;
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
        if (state.handMerged.has(variables.number))
          (body.data.repository.pullRequest as { state: string }).state = "MERGED";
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
      const read = options.storedCandidates && req.method === "GET" && (await gitRead(req));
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

  /** GitHub's pull request read: `mergeable` from whether the branch merges into main. */
  async function pullResponse(number: number): Promise<GitHubResponse> {
    state.pullReads.set(number, (state.pullReads.get(number) ?? 0) + 1);
    await state.onPullRead(number);
    const id = [...items.values()].find((item) => item.pull === number)?.id;
    if (id === undefined) return { status: 404, body: {} };
    const head = await git(bare, "rev-parse", `refs/heads/paws/${id}`);
    const lazy = state.lazyMergeable.get(number) ?? 0;
    if (lazy > 0) {
      state.lazyMergeable.set(number, lazy - 1);
      return {
        status: 200,
        body: { state: "open", mergeable: null, mergeable_state: "unknown", head: { sha: head } },
      };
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
        state: "open",
        merged: state.handMerged.has(number),
        mergeable: merges,
        mergeable_state:
          state.mergeState ?? (merges ? (state.upToDateRule ? "behind" : "clean") : "dirty"),
        head: { sha: head },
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
    const { run } = await beginImplementRun(store, id, clock.now());
    await enterMergeQueue(store, id, {
      phase: "merge_queue",
      baseSha: base,
      wipCommit: head,
    });
    // The implementer run ends once Closeout accepts, as it does in the loop.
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

  /** Closeout's accept row: the accepted head and a finished run on it under the policy digest. */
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

  /** What the reverify job does for an item the lane sent back: Closeout accepts its head. */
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
      // Like the orchestrator, a stop that cancelled or paused the item stops the lane as well as the flag.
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
      feedbackWait: () => state.feedbackWait,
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
        const open: string[] = [];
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
      openPull: async (current) => ({
        github: {
          appId: "1",
          installationId: "2",
          privateKeyPem: "unused",
          client,
          tokenProvider: {
            mode: "app",
            tokenFor: async (purpose: string) => {
              state.beforeMergeToken(purpose);
              return "ghs_test";
            },
          },
        },
        repository: { owner: "acme", repo: "app", remoteUrl: bare },
        pull: { number: item.pull, url: `https://github.com/acme/app/pull/${item.pull}` },
        head: current.checkpoint?.wipCommit ?? item.accepted,
        signal: state.publication.signal,
      }),
      publish: async (current) => {
        publishedIds.push(current.id);
        return {
          github: {
            appId: "1",
            installationId: "2",
            privateKeyPem: "unused",
            client,
            tokenProvider: {
              mode: "app",
              tokenFor: async (purpose: string) => {
                state.beforeMergeToken(purpose);
                return "ghs_test";
              },
            },
            gitExec: async (args, gitOptions) => {
              state.beforeGit(args, gitOptions.env);
              state.gitCwds.push(gitOptions.cwd);
              return defaultGitExec()(args, gitOptions);
            },
          },
          repository: { owner: "acme", repo: "app", remoteUrl: bare },
          pull: { number: item.pull, url: `https://github.com/acme/app/pull/${item.pull}` },
          head: current.checkpoint?.wipCommit ?? item.accepted,
          signal: state.publication.signal,
          worktree: mirror ?? item.worktree,
          ...(mirror
            ? {
                ref: options.storedCandidates
                  ? (await getItemCandidate(store, id))!.sha
                  : candidate(id),
                ...(options.storedCandidates ? { storedCandidate: true } : {}),
              }
            : {}),
          branchKey: id,
          summary: "Closeout accepted.",
          commit: { title: `${id} change` },
        };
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

  /** One lane turn, with the harness's payload for the task or the merge job's own. */
  async function pass(id: string, jobPayload?: Record<string, unknown>): Promise<MergeStep> {
    jobId += 1;
    const payload = jobPayload ?? payloads.get(id)!;
    const step = await advanceMerge(store, { itemId: id, payload, jobId }, capabilities(id));
    if (step.kind === "wait")
      payloads.set(id, {
        ...payload,
        mergeWait: { reason: step.reason },
        ...(step.base === undefined ? {} : { ciWaitBase: step.base }),
        ...(step.head === undefined ? {} : { ciWaitHead: step.head }),
        ...(step.summary === undefined ? {} : { ciWaitSummary: step.summary }),
        ...(step.githubQueue === undefined ? {} : { githubQueue: step.githubQueue }),
      });
    return step;
  }

  /** The queue conflict sweep for main's commit `main`, as its job runs it. */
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
