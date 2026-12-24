import { createEvidenceStore } from "../../src/evidence";
import { createExecutionControls, type ExecutionControlCore } from "../../src/execution-controls";
import { useFixtureSettings } from "../fixture-agent-defaults";
import {
  createCloseoutGate,
  type CloseoutGate,
  type CloseoutGateOptions,
  type CodexReviewer,
} from "../../src/closeout";
import { useGitReader } from "../../src/closeout-spec";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, watch, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { systemClock, WORK_ITEM_STATES, type Clock } from "../../src/core";
import {
  getItemCandidate,
  recordItemCandidate,
  JobLoop,
  OutboxDispatcher,
  ISSUE_SOURCE_TARGET,
  listWorkItemEventRows,
  listWorkItemsByStates,
  openPawsStore,
  submitCommand,
  type Db,
  type Q,
} from "../../src/db";
import {
  ensureLayout,
  loadDeploymentDefaults,
  pawsPaths,
  useMemorySettings,
  type EnvSource,
} from "../../src/config";
import { count as countRows, inArray, eq, type SQL } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import {
  createFakeTracker,
  linearIssueClosedEvent,
  type AcceptedLinearEvent,
  type FakeTracker,
} from "../../src/linear";
import {
  createFakeGitHub,
  createFakeMergeQueue,
  createGitHubGitReader,
  defaultGitExec,
  fakeMergeReadiness,
  fakeRequiredChecks,
  type FakeGitHub,
  type FakeMergeQueue,
  type GitHubClient,
  type GitHubBinding,
} from "../../src/github";
import {
  acceptGitHubDelivery,
  repositoryCommentFilter,
  attachOrchestrator,
  closeClosedIssueTasks,
  repositoryAtPath,
  type AgentLaunch,
  type OrchestratorOptions,
} from "../../src/loop";
import type { FakeResult, FakeScript, FakeStep } from "../../src/acp/testing/script";
import { copySeededRepo } from "../e2e-harness";
import { workspaceAdmission } from "../fake-workspace";
import { linkReviewers } from "../linked-reviewers";
import { tempStore } from "../pglite";
import { parseRepositoryConfig } from "../../src/repository-config";
import { SESSION_MESSAGE_PATH, handleSessionMessage } from "../../src/session-controls";

export type LaunchInput = Parameters<AgentLaunch>[0];
type GitHubRequest = Parameters<GitHubClient["request"]>[0];

async function gitOutput(...args: string[]) {
  const child = Bun.spawn(["git", ...args], { stdout: "pipe", stderr: "pipe", env: process.env });
  const [exit, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  assert.equal(exit, 0, `git ${args.join(" ")}: ${stderr}`);
  return stdout;
}

async function git(...args: string[]) {
  return (await gitOutput(...args)).trim();
}

const fakeAgent = resolve(import.meta.dir, "../../src/acp/testing/fake-agent.ts");
function scriptedAgent(
  dir: string,
  pawsRoot: string,
  steps: (input: LaunchInput) => FakeStep[],
  options?: (input: LaunchInput) => Partial<FakeScript>,
): { launch: AgentLaunch; launches: LaunchInput[] } {
  const launches: LaunchInput[] = [];
  const launch: AgentLaunch = (input) => {
    launches.push(input);
    const sequence = launches.length;
    const agent = input.profile?.agent ?? (input.role === "reviewer" ? "codex" : "claude");
    const model = `test-${agent}-model`;
    const script: FakeScript = {
      model,
      models: [...new Set([model, input.profile?.model ?? model])],
      ...options?.(input),
      steps: [...steps(input), { type: "end", stopReason: "end_turn" }],
    };
    const scriptPath = join(dir, `agent-${sequence}.json`);
    writeFileSync(scriptPath, JSON.stringify(script));
    return {
      command: "timeout",
      args: [
        "--signal=TERM",
        "--kill-after=2s",
        "30s",
        process.execPath,
        "--no-env-file",
        fakeAgent,
        join(dir, `agent-${sequence}-result.json`),
        scriptPath,
      ],
      env: { ...process.env, PAWS_HOME: pawsRoot },
    };
  };
  return { launch, launches };
}

export const REMOTE_GIT = ["fetch", "ls-remote", "push"];

export type GitHubCall = { method: string; path: string; outcome: string; token: string };

function fixtureGitHub(input: {
  pulls: FakeGitHub;
  repository: string;
  origin: string;
  ciPending?: boolean;
  noCi?: boolean;
  refusedToken?: { token: string; status: number };
  mergeServerErrors?: number;
  mergeQueue?: boolean;
  noCommitsAhead?: boolean;
}): {
  client: GitHubClient;
  queue: FakeMergeQueue | null;
  /** `dirty`: GitHub reports the pull request conflicting with main and runs no checks on it. */
  ci: {
    pending: boolean;
    failed: boolean;
    dirty: boolean;
    unreadable: boolean;
    review: "REVIEW_REQUIRED" | "APPROVED" | null;
    required: string[];
  };
  /** `failRemote`: publication git calls to a remote throw, as when git cleanup cannot be verified. */
  git: { failRemote: boolean; calls: string[][] };
  calls: GitHubCall[];
  comments: Map<number, { id: number; body: string; html_url: string }[]>;
  closed: Set<number>;
  merged: Map<number, string>;
  opened: FakeGitHub["opened"];
  /** Each `updatePullRequestBranch` call: the expected head, and the head GitHub's rebase made. */
  branchUpdates: { expected: string; rebased: string }[];
  origin: string;
} {
  const { pulls, repository } = input;
  const calls: GitHubCall[] = [];
  const closed = new Set<number>();
  const merged = new Map<number, string>();
  const ci = {
    pending: input.ciPending ?? false,
    failed: false,
    dirty: false,
    unreadable: false,
    review: null as "REVIEW_REQUIRED" | "APPROVED" | null,
    required: [] as string[],
  };
  const publication = { failRemote: false, calls: [] as string[][] };
  const comments = new Map<number, { id: number; body: string; html_url: string }[]>();
  let serverErrors = input.mergeServerErrors ?? 0;
  const pullJson = (number: number) => ({
    number,
    state: closed.has(number) ? "closed" : "open",
    merged: merged.has(number),
    merge_commit_sha: merged.get(number) ?? null,
    head: { ref: pulls.opened[number - 1]!.head, repo: { full_name: repository } },
    base: { ref: "main", repo: { full_name: repository } },
  });
  async function updateBranch(body: { query: string; variables: Record<string, unknown> }) {
    if (body.query.startsWith("query PullRequestBranch")) {
      const pull = pulls.opened[Number(body.variables.number) - 1];
      const headRefOid =
        pull && (await git("-C", input.origin, "rev-parse", `refs/heads/${pull.head}`));
      return {
        status: 200,
        body: {
          data: {
            repository: {
              pullRequest: pull ? { id: `PR_${body.variables.number}`, headRefOid } : null,
            },
          },
        },
      };
    }
    if (!body.query.startsWith("mutation UpdatePullRequestBranch")) return null;
    const pull = pulls.opened[Number(String(body.variables.id).replace(/^PR_/, "")) - 1]!;
    const clone = join(input.origin, "..", `github-update-${branchUpdates.length + 1}`);
    await git("clone", "-q", input.origin, clone);
    await git("-C", clone, "checkout", "-q", String(body.variables.expectedHead));
    await git(
      "-C",
      clone,
      "-c",
      "user.name=GitHub",
      "-c",
      "user.email=noreply@github.com",
      "rebase",
      "-q",
      "origin/main",
    );
    await git("-C", clone, "push", "-qf", "origin", `HEAD:refs/heads/${pull.head}`);
    const headRefOid = await git("-C", clone, "rev-parse", "HEAD");
    branchUpdates.push({ expected: String(body.variables.expectedHead), rebased: headRefOid });
    return {
      status: 200,
      body: { data: { updatePullRequestBranch: { pullRequest: { headRefOid } } } },
    };
  }
  const branchUpdates: { expected: string; rebased: string }[] = [];
  const branchTip = (branch: string, prefix = "refs/heads/") =>
    git("-C", input.origin, "rev-parse", "--verify", "--quiet", `${prefix}${branch}`).catch(
      () => null,
    );
  const queue = input.mergeQueue
    ? createFakeMergeQueue({
        headOf: (number) =>
          git("-C", input.origin, "rev-parse", `refs/heads/${pulls.opened[number - 1]!.head}`),
      })
    : null;
  async function respond(request: GitHubRequest) {
    const { method, path } = request;
    const queued = await queue?.respond(request);
    if (queued) return queued;
    if (method === "GET" && /\/collaborators\/[^/]+\/permission$/.test(path))
      return { status: 200, body: { permission: "write", role_name: "write" } };
    if (method === "GET" && path.endsWith("/git/ref/heads/main"))
      return {
        status: 200,
        body: {
          object: { type: "commit", sha: await git("-C", input.origin, "rev-parse", "main") },
        },
      };
    const branchRef = /\/git\/ref\/heads\/((?:paws|feature)\/.+)$/.exec(path);
    if (method === "GET" && branchRef) {
      const sha = await branchTip(branchRef[1]!);
      return sha
        ? { status: 200, body: { object: { type: "commit", sha } } }
        : { status: 404, body: { message: "Not Found" } };
    }
    const branchCompare = /\/compare\/([a-f0-9]{40})\.\.\.((?:paws|feature)%2F[^?]+)$/.exec(path);
    if (method === "GET" && branchCompare) {
      const tip = await branchTip(decodeURIComponent(branchCompare[2]!));
      if (!tip) return { status: 404, body: { message: "Not Found" } };
      const log = ["log", "--reverse", "--format=%H%x00%an%x00%s", `${branchCompare[1]}..${tip}`];
      const ahead = (await gitOutput("-C", input.origin, ...log)).split("\n").filter(Boolean);
      return {
        status: 200,
        body: {
          status: ahead.length ? "ahead" : "behind",
          commits: ahead.map((line) => {
            const [sha, author, subject] = line.split("\0");
            return { sha, author: { login: author }, commit: { message: subject } };
          }),
        },
      };
    }
    const tree = /\/git\/trees\/([a-f0-9]{40})\?recursive=1$/.exec(path);
    if (method === "GET" && tree) {
      const entries = (await gitOutput("-C", input.origin, "ls-tree", "-r", "-t", "-z", tree[1]!))
        .split("\0")
        .filter(Boolean);
      return {
        status: 200,
        body: {
          truncated: false,
          tree: entries.map((entry) => {
            const [meta, entryPath] = entry.split("\t");
            const [mode, type, sha] = meta!.split(" ");
            return { mode, type, sha, path: entryPath };
          }),
        },
      };
    }
    const blob = /\/git\/blobs\/([a-f0-9]{40})$/.exec(path);
    if (method === "GET" && blob)
      return {
        status: 200,
        body: {
          encoding: "base64",
          content: Buffer.from(
            await gitOutput("-C", input.origin, "cat-file", "blob", blob[1]!),
          ).toString("base64"),
        },
      };
    const range = /\/compare\/main\.\.\.([a-f0-9]{40})\?per_page=1$/.exec(path);
    if (method === "GET" && range) {
      const head = range[1]!;
      const base = await git("-C", input.origin, "merge-base", "main", head);
      const ahead = await git("-C", input.origin, "rev-list", "--count", `main..${head}`);
      return { status: 200, body: { merge_base_commit: { sha: base }, ahead_by: Number(ahead) } };
    }
    const compare = /\/compare\/([a-f0-9]{40})\.\.\.([a-f0-9]{40})/.exec(path);
    if (method === "GET" && compare) {
      const repositoryPath = input.origin;
      for (const sha of [compare[1]!, compare[2]!])
        if (!(await branchTip(`${sha}^{commit}`, "")))
          return { status: 404, body: { message: "Not Found" } };
      const base = await git("-C", repositoryPath, "merge-base", compare[1]!, compare[2]!);
      const files = (
        await gitOutput(
          "-C",
          repositoryPath,
          "diff",
          "--no-renames",
          "--name-only",
          "-z",
          base,
          compare[2]!,
        )
      )
        .split("\0")
        .filter(Boolean);
      return {
        status: 200,
        body: { merge_base_commit: { sha: base }, files: files.map((filename) => ({ filename })) },
      };
    }
    if (path === "/graphql") {
      const update = await updateBranch(
        request.body as { query: string; variables: Record<string, unknown> },
      );
      if (update) return update;
      if (ci.unreadable)
        return { status: 200, body: { errors: [{ message: "CI data unavailable" }] } };
      if ((request.body as { query: string }).query.startsWith("query PullReview"))
        return {
          status: 200,
          body: { data: { repository: { pullRequest: { reviewDecision: ci.review } } } },
        };
      const { head } = (request.body as { variables: { head: string } }).variables;
      const body = fakeMergeReadiness(head);
      if (input.noCi || ci.dirty) {
        body.data.repository.object.statusCheckRollup.contexts.nodes = [];
      }
      if (ci.pending) {
        body.data.repository.object.statusCheckRollup.state = "PENDING";
        body.data.repository.object.statusCheckRollup.contexts.nodes[0]!.conclusion = null;
      }
      if (ci.failed)
        body.data.repository.object.statusCheckRollup.contexts.nodes.push({
          ...body.data.repository.object.statusCheckRollup.contexts.nodes[0]!,
          name: "acme failure",
          conclusion: "FAILURE",
        });
      return { status: 200, body };
    }
    const required = fakeRequiredChecks(request, { protection: ci.required });
    if (required) return required;
    if (method === "GET" && path.endsWith("/protection/required_status_checks"))
      return { status: 404, body: { message: "Branch not protected" } };
    const number = Number(/\/(?:pulls|issues)\/(\d+)/.exec(path)?.[1]);
    if (method === "POST" && path.endsWith("/pulls")) {
      if (request.token === input.refusedToken?.token)
        return { status: input.refusedToken.status, body: { message: "Resource not accessible" } };
      const body = request.body as { title: string; head: string; base: string; body: string };
      if (input.noCommitsAhead)
        return {
          status: 422,
          body: { errors: [{ message: `No commits between main and ${body.head}` }] },
        };
      if (pulls.opened.some((pull, index) => pull.head === body.head && !closed.has(index + 1)))
        return { status: 422, body: { message: "A pull request already exists" } };
      const pull = await pulls.open({ repository, ...body });
      return { status: 201, body: { number: pull.number, html_url: pull.url, body: body.body } };
    }
    if (method === "GET" && /\/pulls\?/.test(path) && path.includes("state=closed")) {
      const head = new URL(path, "http://x").searchParams.get("head")?.split(":")[1];
      const listed = pulls.opened.map(async (pull, index) => ({
        ...pullJson(index + 1),
        merged_at: merged.has(index + 1) ? "2026-11-27T00:00:00Z" : null,
        head: { ...pullJson(index + 1).head, sha: await branchTip(pull.head) },
      }));
      return {
        status: 200,
        body: (await Promise.all(listed)).filter(
          (pull) => pull.state === "closed" && pull.head.ref === head,
        ),
      };
    }
    if (method === "GET" && /\/pulls\?/.test(path)) {
      const head = new URL(path, "http://x").searchParams.get("head")?.split(":")[1];
      const open = pulls.opened
        .map((_, index) => pullJson(index + 1))
        .filter((pull) => pull.state === "open" && (!head || pull.head.ref === head));
      return { status: 200, body: open };
    }
    if (method === "GET" && path.includes("/reviews?")) return { status: 200, body: [] };
    if (method === "GET" && path.includes("/comments"))
      return { status: 200, body: path.includes("page=2") ? [] : (comments.get(number) ?? []) };
    const edited = /\/issues\/comments\/(\d+)$/.exec(path)?.[1];
    const target = [...comments.values()].flat().find((comment) => comment.id === Number(edited));
    if (method === "PATCH" && target) {
      target.body = (request.body as { body: string }).body;
      return { status: 200, body: target };
    }
    if (method === "POST" && path.endsWith("/comments")) {
      const list = comments.get(number) ?? [];
      const body = (request.body as { body: string }).body;
      list.push({
        id: [...comments.values()].flat().length + 1,
        body,
        html_url: `https://github.com/${repository}/pull/${number}#c${list.length}`,
      });
      comments.set(number, list);
      return { status: 201, body: list.at(-1) };
    }
    if (method === "GET" && /\/pulls\/\d+$/.test(path)) {
      const pull = pullJson(number);
      const sha = await git("-C", input.origin, "rev-parse", `refs/heads/${pull.head.ref}`);
      const merges = ci.dirty
        ? { mergeable: false, mergeable_state: "dirty" }
        : { mergeable: true, mergeable_state: "clean" };
      return { status: 200, body: { ...pull, head: { ...pull.head, sha }, ...merges } };
    }
    if (method === "PATCH" && /\/pulls\/\d+$/.test(path)) {
      if ((request.body as { state?: string }).state === "closed") closed.add(number);
      return { status: 200, body: pullJson(number) };
    }
    if (method === "PUT" && /\/pulls\/\d+\/merge$/.test(path)) {
      if (serverErrors-- > 0)
        return { status: 500, body: { message: "Server Error" }, requestId: "PROOF:500" };
      const { sha } = request.body as { sha: string };
      await git("-C", input.origin, "merge-base", "--is-ancestor", "main", sha);
      await git("-C", input.origin, "update-ref", "refs/heads/main", sha);
      merged.set(number, sha);
      closed.add(number);
      return {
        status: 200,
        body: { sha, merged: true, message: "Pull Request successfully merged" },
      };
    }
    const deletedBranch = /\/git\/refs\/heads\/(.+)$/.exec(path)?.[1];
    if (method === "DELETE" && deletedBranch) {
      await git(
        "-C",
        input.origin,
        "update-ref",
        "-d",
        `refs/heads/${decodeURIComponent(deletedBranch)}`,
      );
      return { status: 204, body: null };
    }
    if (method === "POST" && path.endsWith("/labels"))
      return { status: 201, body: { name: "paws" } };
    throw new Error(`Unexpected fake GitHub request: ${method} ${path}`);
  }
  const client: GitHubClient = {
    async request(request) {
      const call = {
        method: request.method,
        path: request.path,
        outcome: "pending",
        token: request.token,
      };
      calls.push(call);
      try {
        const response = await respond(request);
        call.outcome = String(response.status);
        return response;
      } catch (error) {
        call.outcome = `threw: ${error instanceof Error ? error.message : String(error)}`;
        throw error;
      }
    },
  };
  return {
    client,
    queue,
    ci,
    git: publication,
    calls,
    comments,
    closed,
    merged,
    opened: pulls.opened,
    branchUpdates,
    origin: input.origin,
  };
}

export const ACME = {
  repository: "acme/widgets",
  issueId: "issue-acme-7",
  identifier: "ACME-7",
  sessionId: "session-acme-7",
};

export const ACME_B = {
  issueId: "issue-acme-8",
  identifier: "ACME-8",
  sessionId: "session-acme-8",
  title: "Report empty shelves",
  description: "Write the empty shelf report to empty.txt.",
};

export type ProofIssue = { issueId: string; identifier: string; sessionId: string };

export type Assertion = { name: string; passed: boolean; observed: unknown };

export type ProofContext = {
  store: Db;
  /** The fixture repository's origin, as a remote URL a repository catalog entry can name. */
  origin: string;
  linear: FakeTracker;
  github: ReturnType<typeof fixtureGitHub>;
  launches: LaunchInput[];
  itemState(issue?: ProofIssue): Promise<string | null>;
  itemBranch(): Promise<string | null>;
  itemRunId(): Promise<string | null>;
  transitions(): Promise<{ from: string; to: string; event: string }[]>;
  originMainFiles(): Promise<string[]>;
  originMainLog(): Promise<string[]>;
  /** Someone else pushes a commit to origin main. */
  pushToMain(path: string, content: string, message: string): Promise<void>;
  pushToBranch(branch: string, path: string, content: string, message: string): Promise<string>;
  checkPolicyBlocks(): Promise<void>;
  sweepHandMerges(): Promise<string[]>;
  dispatch(): Promise<void>;
  deliverIssueUpdates(handler: Parameters<OutboxDispatcher["setTargetHandler"]>[1]): void;
  deliverGitHub(event: string, body: unknown): Promise<boolean>;
  linkReviewers(logins: readonly string[]): Promise<void>;
  storedReviewFindings(): Promise<number>;
  closeoutReports(): string[];
  hostTools(launch: LaunchInput): string[];
  toolResults(launch: LaunchInput): { name: string; ok: boolean; text?: string; error?: string }[];
  heldWork(): Promise<{ activeRuns: number; reservations: number; runningJobs: number }>;
  ageCandidate(): Promise<boolean>;
  delegate(issue?: ProofIssue): Promise<void>;
  answerInLinear(
    answer: string,
    issue?: ProofIssue,
    actorId?: string,
    sentAt?: number,
  ): Promise<void>;
  decideLinkAsk: ReturnType<typeof attachOrchestrator>["decideLinkAsk"];
  /** Answer an open question from the item's Paws session, as the session page route does. */
  answerQuestionInPaws(input: {
    questionId: string;
    answer: string;
    answeredBy: string;
    answeredByName: string;
  }): Promise<"answered" | "rejected">;
  /** Send a message from the item's Paws session page, as the session message route does. */
  sendFromPaws(
    body: string,
    options?: { issue?: ProofIssue; actorId?: string; startFresh?: boolean },
  ): Promise<"sent" | "not_running" | "rejected">;
  /** Send a message through the session page's route, as a signed-in workspace member. */
  sendSessionMessage(input: {
    itemId: string;
    message: string;
    requestId?: string;
    principal: { workspaceId: string; userId: string };
  }): Promise<Response>;
  /** Press Stop on the item's Paws session page, as the execution controls do. */
  stopFromPaws(issue?: ProofIssue): Promise<boolean>;
  /** The dashboard's execution controls over the running orchestrator, as Paws wires them. */
  executionControls(): ExecutionControlCore;
  restart(): Promise<void>;
  stopInLinear(): Promise<void>;
  cancelInLinear(): Promise<void>;
  waitFor(
    what: string,
    done: () => boolean | Promise<boolean>,
    timeoutMs?: number,
  ): Promise<boolean>;
  flushLinear(): Promise<void>;
  expect(name: string, passed: boolean, observed?: unknown): void;
};

export type Proof = {
  forbidLinear?: boolean;
  githubApp?: Pick<GitHubBinding, "appId" | "installationId" | "privateKeyPem">;
  covers: string[];
  summary: string;
  ciPending?: boolean;
  noCi?: boolean;
  /** How many squash merges GitHub answers with HTTP 500 before it merges. */
  mergeServerErrors?: number;
  mergeQueue?: boolean;
  noCommitsAhead?: boolean;
  /** `.agents/closeout.yaml` for this scenario, instead of the default. */
  policy?: string | null;
  repositoryConfig?: null;
  /** Appended to the scenario's saved settings. */
  config?: string;
  env?: EnvSource;
  publicUrl?: string;
  forbidRepos?: boolean;
  restoreCandidateCommits?: boolean;
  files?: Record<string, string>;
  evidenceUploads?: NonNullable<OrchestratorOptions["files"]>;
  reviewer?: CodexReviewer;
  clock?: Clock;
  ciReadDebounceMs?: OrchestratorOptions["ciReadDebounceMs"];
  retryBaseMs?: OrchestratorOptions["retryBaseMs"];
  linearSessionDetail?: OrchestratorOptions["linearSessionDetail"];
  closeoutGate?: (options: CloseoutGateOptions) => CloseoutGate;
  member?: { login: string; token: string; refused?: number };
  runnerSignIn?: { runner: string; signedIn: boolean };
  secondIssue?: boolean;
  secondRepository?: string;
  modelCatalogs?: OrchestratorOptions["modelCatalogs"];
  remoteExecution?: (db: Db) => OrchestratorOptions["remoteExecution"];
  remoteFollowUp?: OrchestratorOptions["remoteFollowUp"];
  readRepositoryConfig?: OrchestratorOptions["readRepositoryConfig"];
  repositoryProfile?: OrchestratorOptions["repositoryProfile"];
  itemRunners?: OrchestratorOptions["itemRunners"];
  ownerHasRunner?: OrchestratorOptions["ownerHasRunner"];
  runnerSetup?: (
    db: Db,
  ) => Pick<OrchestratorOptions, "runnerSetupNeed" | "eligibleRunner" | "issueVm">;
  conversations?: OrchestratorOptions["conversations"];
  linearProject?: { id: string; name: string };
  delegatePayload?: Record<string, unknown>;
  /** An error message to throw instead of running this Paws git call, or null to run it. */
  gitFault?: (args: string[], itemState: string | null) => string | null;
  agent(input: LaunchInput): FakeStep[];
  agentOptions?(input: LaunchInput): Partial<FakeScript>;
  linearTaskModes?: boolean;
  /**
   * Admission and the publication check as Paws wires them at startup, in place of the fake
   * workspace admission and no publication check.
   */
  startupGates?: (db: Db) => Required<Pick<OrchestratorOptions, "admission" | "publicationReady">>;
  /** The commit policy each run starts with, as Paws resolves it from the store. */
  commitPolicyForItem?: (db: Db) => OrchestratorOptions["commitPolicyForItem"];
  run(context: ProofContext): Promise<void>;
};

const defaultPolicy = `specVersion: "0.1"
retry:
  maxFailedAttemptsPerItem: 3
  scope: task
items:
  - id: test
    kind: command
    gate: beforePR
    exec: ["true"]
    timeoutSeconds: 10
`;

export async function runProof(name: string, proof: Proof, dir: string) {
  const pawsRoot = process.env.PAWS_HOME!;
  const bare = join(dir, "origin.git");
  const seed = join(dir, "seed");
  mkdirSync(pawsRoot, { recursive: true });
  if (proof.env) useMemorySettings(pawsRoot, proof.config, loadDeploymentDefaults(proof.env));
  else useFixtureSettings(pawsRoot, proof.config ?? "");
  const repos = join(pawsRoot, "repos");
  const reposEvents: string[] = [];
  const reposWatch = proof.forbidRepos
    ? watch(pawsRoot, (_event, file) => {
        if (file === "repos") reposEvents.push(String(file));
      })
    : undefined;
  ensureLayout(pawsPaths(pawsRoot));
  const seedFiles: Record<string, string> = {
    "README.md": "# Acme widgets\n",
    ...(proof.policy !== null ? { ".agents/closeout.yaml": proof.policy ?? defaultPolicy } : {}),
    ...(proof.repositoryConfig !== null ? { ".agents/paws.yaml": "version: 1\n" } : {}),
    ...(proof.files ?? {}),
  };
  await copySeededRepo(seedFiles, bare, seed, "Seed acme widgets");
  const project = proof.linearProject
    ? { projectId: proof.linearProject.id, projectName: proof.linearProject.name }
    : {};
  const tracker = createFakeTracker([
    {
      linearIssueId: ACME.issueId,
      identifier: ACME.identifier,
      title: "Count widgets per shelf",
      description: "Write the shelf count to widgets.txt.",
      subIssues: [],
      ...project,
    },
    ...(proof.secondIssue
      ? [
          {
            linearIssueId: ACME_B.issueId,
            identifier: ACME_B.identifier,
            title: ACME_B.title,
            description: ACME_B.description,
            subIssues: [],
            ...project,
          },
        ]
      : []),
  ]);
  const calls: string[] = [];
  const linear = !proof.forbidLinear
    ? tracker
    : new Proxy(tracker, {
        get(target, key) {
          const value = Reflect.get(target, key);
          if (typeof value !== "function") return value;
          return () => {
            calls.push(String(key));
            throw new Error("Unexpected Linear call: " + String(key));
          };
        },
      });
  const github = fixtureGitHub({
    pulls: createFakeGitHub(),
    repository: ACME.repository,
    origin: bare,
    ciPending: proof.ciPending,
    noCi: proof.noCi,
    mergeServerErrors: proof.mergeServerErrors,
    mergeQueue: proof.mergeQueue,
    noCommitsAhead: proof.noCommitsAhead,
    ...(proof.member?.refused
      ? { refusedToken: { token: proof.member.token, status: proof.member.refused } }
      : {}),
  });
  const pgliteDir = pawsPaths(pawsRoot).pgliteDir;
  const externalUrl = process.env.PAWS_DATABASE_URL ?? null;
  const open = async () => {
    if (externalUrl !== null) return await openPawsStore({ url: externalUrl, pgliteDir });
    const pooled = await tempStore();
    return { store: pooled.db, close: pooled.close };
  };
  let database = await open();
  let db = database.store;
  const mirrorsOff = proof.forbidRepos || proof.restoreCandidateCommits;
  if (mirrorsOff)
    useGitReader(
      createGitHubGitReader({
        locate: async (path) => {
          const repository = await repositoryAtPath(db, pawsRoot, path);
          return repository
            ? {
                ...repository,
                client: github.client,
                tokenProvider: { mode: "token", tokenFor: async () => "proof-fake-token" },
              }
            : null;
        },
      }),
    );
  const { launch, launches } = scriptedAgent(dir, pawsRoot, proof.agent, proof.agentOptions);
  const [owner, repo] = ACME.repository.split("/") as [string, string];
  const attach = () => {
    const clock = proof.clock ?? systemClock;
    const jobs = new JobLoop(db, clock, {
      ...(proof.clock ? { leaseMs: 60 * 60_000 } : {}),
      ...(proof.retryBaseMs !== undefined ? { backoffBaseMs: proof.retryBaseMs } : {}),
    });
    const outbox = new OutboxDispatcher(db, clock);
    const orchestrator = attachOrchestrator({
      ...(proof.reviewer || proof.closeoutGate
        ? {
            closeoutGate: (options) => {
              const reviewed = proof.reviewer ? { ...options, reviewer: proof.reviewer } : options;
              return (proof.closeoutGate ?? createCloseoutGate)(reviewed);
            },
          }
        : {}),
      store: db,
      clock,
      ciReadDebounceMs: proof.ciReadDebounceMs,
      retryBaseMs: proof.retryBaseMs,
      linearSessionDetail: proof.linearSessionDetail,
      modelCatalogs: proof.modelCatalogs,
      remoteExecution: proof.remoteExecution?.(db),
      ...(proof.remoteFollowUp ? { remoteFollowUp: proof.remoteFollowUp } : {}),
      readRepositoryConfig: proof.readRepositoryConfig,
      repositoryProfile: proof.repositoryProfile,
      itemRunners: proof.itemRunners,
      ownerHasRunner: proof.ownerHasRunner,
      ...proof.runnerSetup?.(db),
      ...(proof.conversations
        ? { conversations: proof.conversations, linearComments: { appUserId: null } }
        : {}),
      ...(proof.startupGates?.(db) ?? { admission: workspaceAdmission(db) }),
      jobs,
      outbox,
      pawsRoot,
      home: process.env.HOME,
      tracker: linear,
      ...(proof.evidenceUploads && proof.publicUrl
        ? {
            files: proof.evidenceUploads,
            evidence: {
              publicUrl: proof.publicUrl,
              root: join(pawsRoot, "evidence"),
              store: createEvidenceStore({ store: db, root: join(pawsRoot, "evidence") }),
            },
          }
        : {}),
      workFiles: { root: join(pawsRoot, "work-files") },
      repositories: [
        { owner, repo, remoteUrl: bare },
        ...(proof.secondRepository
          ? [{ owner, repo: proof.secondRepository, remoteUrl: bare }]
          : []),
      ],
      githubForRepository: () => ({
        appId: "",
        installationId: "",
        privateKeyPem: "",
        client: github.client,
        ...(proof.githubApp ?? {
          tokenProvider: { mode: "token", tokenFor: async () => "proof-fake-token" },
        }),
      }),
      launch,
      publicationGitExec: async (args, { signal: _signal, ...options }) => {
        github.git.calls.push(args);
        if (github.git.failRemote && REMOTE_GIT.some((command) => args.includes(command)))
          throw new Error("fetch failed: Git process cleanup could not be verified");
        const fault = proof.gitFault?.(args, (await items())[0]?.state ?? null) ?? null;
        if (fault !== null) throw new Error(fault);
        return defaultGitExec()(args, options);
      },
      publicUrl: proof.publicUrl,
      githubMirrors: mirrorsOff ? false : undefined,
      ...(proof.restoreCandidateCommits ? { repositoryToken: async () => "proof-fake-token" } : {}),
      ...(proof.linearTaskModes ? { linearTaskModes: true } : {}),
      ...(proof.member ? { pullRequestMember: async () => proof.member! } : {}),
      ...(proof.runnerSignIn ? { runnerSignIn: async () => proof.runnerSignIn! } : {}),
      ...(proof.commitPolicyForItem ? { commitPolicyForItem: proof.commitPolicyForItem(db) } : {}),
    });
    return { jobs, outbox, orchestrator };
  };
  let { jobs, outbox, orchestrator } = attach();
  const actions: { at: string; action: string }[] = [];
  const assertions: Assertion[] = [];
  const items = async () => await listWorkItemsByStates(db, WORK_ITEM_STATES);
  const transitions = async () => {
    const rows = [];
    for (const item of await items())
      for (const row of await listWorkItemEventRows(db, item.id))
        rows.push({ item: item.id, from: row.fromState, to: row.toState, event: row.event });
    return rows;
  };
  const count = async (table: (q: Q) => PgTable, where?: (q: Q) => SQL) =>
    (await db.run((q) => q.one(q.orm.select({ n: countRows() }).from(table(q)).where(where?.(q)))))
      ?.n ?? 0;
  const event = (
    action: "created" | "prompted",
    extra: Partial<AcceptedLinearEvent> = {},
    issue: ProofIssue = ACME,
  ) =>
    orchestrator.onLinearEvent({
      dedupeKey: `proof-${action}-${actions.length}`,
      deliveryId: null,
      source: "webhook",
      action,
      sessionId: issue.sessionId,
      issueId: issue.issueId,
      activityId: null,
      body: null,
      signal: null,
      updatedAtMs: Date.now(),
      payload: "{}",
      ...extra,
    });
  let deliveries = 0;
  const deliver = (kind: string, body: unknown) =>
    acceptGitHubDelivery(
      db,
      { deliveryId: `proof-${(deliveries += 1)}`, event: kind, payload: JSON.stringify(body) },
      Date.now(),
      {
        appId: async () => null,
        appLogin: () => null,
        ignoredComments: repositoryCommentFilter(
          proof.readRepositoryConfig ?? (async () => parseRepositoryConfig("version: 1\n")),
        ),
        repositoryPermission: async () => "write",
      },
    );
  const ciState = () =>
    JSON.stringify([
      github.ci,
      github.branchUpdates.length,
      github.git.calls.filter((args) => args.includes("push")).length,
    ]);
  let deliveredCi = ciState();
  const deliverCiChange = async () => {
    if (ciState() === deliveredCi) return;
    deliveredCi = ciState();
    for (const pull of github.opened)
      await deliver("check_suite", {
        action: "completed",
        check_suite: { head_branch: pull.head },
      });
  };
  const act = (action: string) => {
    actions.push({ at: new Date().toISOString(), action });
    console.log(`ACT ${action}`);
  };
  const context: ProofContext = {
    store: db,
    origin: bare,
    linear,
    github,
    launches,
    itemState: async (issue) =>
      (issue
        ? (await items()).find((item) => item.linearIssueId === issue.issueId)
        : (await items())[0]
      )?.state ?? null,
    itemBranch: async () => (await items())[0]?.branchName ?? null,
    itemRunId: async () => (await items())[0]?.currentRunId ?? null,
    transitions,
    async originMainFiles() {
      return (await git("-C", bare, "ls-tree", "-r", "--name-only", "main")).split("\n");
    },
    async originMainLog() {
      return (await git("-C", bare, "log", "--format=%s", "main")).split("\n");
    },
    async pushToMain(path, content, message) {
      act(`Push "${message}" to origin main`);
      await git("-C", seed, "pull", "-q", "--ff-only", "origin", "main");
      writeFileSync(join(seed, path), content);
      await git("-C", seed, "add", path);
      await git("-C", seed, "commit", "-q", "-m", message);
      await git("-C", seed, "push", "-q", "origin", "HEAD:main");
      await deliver("push", {
        ref: "refs/heads/main",
        after: await git("-C", seed, "rev-parse", "HEAD"),
        repository: { full_name: ACME.repository, default_branch: "main" },
      });
    },
    async pushToBranch(branch, path, content, message) {
      act(`Push "${message}" to origin ${branch}`);
      const person = join(dir, `person-${branch.replaceAll("/", "-")}-${Date.now()}`);
      await git("clone", "-q", bare, person);
      const exists = await git("-C", person, "rev-parse", "--verify", "-q", `origin/${branch}`)
        .then(() => true)
        .catch(() => false);
      await git("-C", person, "checkout", "-q", "-B", branch, exists ? `origin/${branch}` : "main");
      writeFileSync(join(person, path), content);
      await git("-C", person, "add", path);
      await git("-C", person, "-c", "user.name=rita", "commit", "-q", "-m", message);
      await git("-C", person, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);
      return git("-C", person, "rev-parse", "HEAD");
    },
    checkPolicyBlocks: () => orchestrator.checkPolicyBlocks(),
    sweepHandMerges: () => orchestrator.sweepHandMerges(),
    dispatch: () => orchestrator.reconcileExecution(),
    deliverIssueUpdates: (handler) => outbox.setTargetHandler(ISSUE_SOURCE_TARGET, handler),
    deliverGitHub: deliver,
    linkReviewers: async (logins) => linkReviewers(db, (await items())[0]!.id, logins),
    storedReviewFindings: () => count((q) => q.t.reviewFinding),
    closeoutReports: () =>
      launches.flatMap((_, index) => {
        const file = join(dir, `agent-${index + 1}-result.json`);
        if (!existsSync(file)) return [];
        return (JSON.parse(readFileSync(file, "utf8")) as { closeouts?: string[] }).closeouts ?? [];
      }),
    hostTools(input) {
      const file = join(dir, `agent-${launches.indexOf(input) + 1}-result.json`);
      if (!existsSync(file)) return [];
      const { mcpServers } = JSON.parse(readFileSync(file, "utf8")) as {
        mcpServers: { env?: { name: string; value: string }[] }[];
      };
      const tools = mcpServers[0]?.env?.find((entry) => entry.name === "PAWS_HOST_TOOLS");
      return tools ? tools.value.split(",") : [];
    },
    toolResults(input) {
      const file = join(dir, `agent-${launches.indexOf(input) + 1}-result.json`);
      if (!existsSync(file)) return [];
      return (JSON.parse(readFileSync(file, "utf8")) as FakeResult).hostTools ?? [];
    },
    heldWork: async () => ({
      activeRuns: await count(
        (q) => q.t.run,
        (q) => inArray(q.t.run.status, ["active", "provisioning"]),
      ),
      reservations: await count((q) => q.t.runnerReservation),
      runningJobs: await count(
        (q) => q.t.job,
        (q) => eq(q.t.job.status, "running"),
      ),
    }),
    async ageCandidate() {
      const item = (await items())[0];
      const candidate = item && (await getItemCandidate(db, item.id));
      if (!candidate) return false;
      await recordItemCandidate(db, {
        ...candidate,
        recordedAt: Date.now() - 6 * 60_000,
      });
      return true;
    },
    async delegate(issue = ACME) {
      act(`Delegate ${issue.identifier} to Paws in Linear`);
      await event(
        "created",
        proof.delegatePayload ? { payload: JSON.stringify(proof.delegatePayload) } : {},
        issue,
      );
    },
    async answerInLinear(answer, issue = ACME, actorId = "acme-user", sentAt = Date.now()) {
      act(`Answer the question in the ${issue.identifier} agent session: ${answer}`);
      await event(
        "prompted",
        {
          activityId: `proof-answer-${actions.length}`,
          actorId,
          body: answer,
          updatedAtMs: sentAt,
        },
        issue,
      );
    },
    executionControls: () =>
      createExecutionControls({ db, bus: orchestrator.bus, getPort: () => orchestrator }),
    decideLinkAsk(input, effects) {
      act(`Choose ${input.decision} on the item page`);
      return orchestrator.decideLinkAsk(input, effects);
    },
    answerQuestionInPaws(input) {
      act(`Answer on the Paws session page: ${input.answer}`);
      return orchestrator.answerFromPaws(input);
    },
    async sendFromPaws(body, { issue = ACME, actorId = "acme-user", startFresh } = {}) {
      act(
        `${startFresh ? "Start fresh" : "Send a message"} on the ${issue.identifier} Paws session page: ${body}`,
      );
      const item = (await items()).find((row) => row.linearIssueId === issue.issueId);
      if (!item) return "rejected";
      return await orchestrator.sendFromPaws({
        itemId: item.id,
        body,
        key: `proof-${actions.length}`,
        actorId,
        ...(startFresh ? { startFresh: true } : {}),
        requestedAt: Date.now(),
      });
    },
    async sendSessionMessage({ itemId, message, requestId, principal }) {
      act(`Send a message on the Paws session page: ${message}`);
      return (await handleSessionMessage(
        new Request(`https://paws.example${SESSION_MESSAGE_PATH}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            itemId,
            message,
            ...(requestId === undefined ? {} : { requestId }),
          }),
        }),
        {
          store: db,
          principal,
          sessionIds: [],
          send: (input) => orchestrator.sendFromPaws(input),
        },
      ))!;
    },
    async stopFromPaws(issue = ACME) {
      act(`Press Stop on the ${issue.identifier} Paws session page`);
      const item = (await items()).find((row) => row.linearIssueId === issue.issueId);
      if (!item) return false;
      const { applied } = await submitCommand(db, orchestrator.bus, {
        type: "stop",
        source: "dashboard",
        itemId: item.id,
        requestedAt: Date.now(),
      });
      if (applied) await orchestrator.interruptItem(item.id);
      return applied;
    },
    async restart() {
      act("Restart Paws against the same database");
      await orchestrator.shutdown();
      await outbox.idle();
      if (externalUrl !== null) {
        await database.close();
        database = await open();
        db = database.store;
        context.store = db;
      }
      ({ jobs, outbox, orchestrator } = attach());
    },
    async stopInLinear() {
      act(`Press Stop in the ${ACME.identifier} agent session`);
      await event("prompted", { activityId: "proof-stop", signal: "stop" });
    },
    async cancelInLinear() {
      act(`Move ${ACME.identifier} to Canceled in Linear`);
      linear.issueStateTypes.set(ACME.issueId, "canceled");
      await closeClosedIssueTasks(
        db,
        linearIssueClosedEvent({
          issueId: ACME.issueId,
          organizationId: null,
          identifier: ACME.identifier,
          stateType: "canceled",
          closedAtMs: Date.now(),
        }),
        {
          notify: (command) => orchestrator.bus.emit(command),
          interrupt: (sessionId) => orchestrator.interruptLinearSession(sessionId),
        },
      );
    },
    async waitFor(what, done, timeoutMs = 60_000) {
      act(`Wait until ${what}`);
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await done()) return true;
        await deliverCiChange();
        // The process's recurring scheduler tick, without its 30 second wait.
        await orchestrator.reconcileExecution();
        await jobs.tick();
        await outbox.tick();
        await Bun.sleep(20);
      }
      return await done();
    },
    async flushLinear() {
      await orchestrator.flushPosts();
      while ((await outbox.tick()).length) await outbox.idle();
    },
    expect(assertion, passed, observed = null) {
      assertions.push({ name: assertion, passed, observed });
      console.log(`${passed ? "PASS" : "FAIL"} ${assertion}: ${JSON.stringify(observed)}`);
    },
  };
  const root = process.env.PAWS_VERIFY_ROOT!;
  const home = realpathSync(process.env.HOME!);
  context.expect(
    "HOME and PAWS_HOME are under the temp root",
    !relative(root, home).startsWith("..") && !relative(root, pawsRoot).startsWith(".."),
    { root, home, pawsHome: pawsRoot },
  );
  try {
    await proof.run(context);
  } catch (error) {
    context.expect("scenario ran to the end", false, error instanceof Error ? error.stack : error);
  } finally {
    await orchestrator.shutdown();
    await outbox.idle();
    if (mirrorsOff) useGitReader(null);
  }
  await Bun.sleep(50);
  if (proof.forbidLinear) context.expect("no calls reached Linear", calls.length === 0, calls);
  reposWatch?.close();
  if (proof.forbidRepos)
    context.expect(
      "PAWS_HOME/repos was never created or changed from startup through shutdown",
      reposEvents.length === 0 && !existsSync(repos),
      { events: reposEvents, exists: existsSync(repos) },
    );
  const result = {
    name,
    summary: proof.summary,
    covers: proof.covers,
    passed: assertions.every((assertion) => assertion.passed),
    actions,
    linear: {
      activities: linear.progress,
      questions: linear.questions,
      issueChanges: linear.statuses,
      sessionUpdates: linear.sessionUpdates,
    },
    github: github.calls,
    transitions: await transitions(),
    assertions,
  };
  await database.close();
  return result;
}
