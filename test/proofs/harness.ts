import { deliverGitHub } from "../github-delivery";
import "../host-addresses";
import { openStoreWithAgents } from "../agent-facts";
import { createEvidenceStore } from "../../src/evidence";
import { createExecutionControls, type ExecutionControlCore } from "../../src/execution-controls";
import { fixtureRepositoryConfig, useFixtureAgents } from "../fixture-agents";
import {
  createCloseoutGate,
  type CloseoutGate,
  type CloseoutGateOptions,
  type Reviewer,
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
  listOutbox,
  listWorkItemsByStates,
  submitCommand,
  type Db,
  type IssueSourceDelivery,
  type Q,
  saveTaskClassificationSteps,
  type SessionActivityKind,
  type TaskScopeEstimate,
  type WorkItemRecord,
} from "../../src/db";
import { ensureLayout, pawsPaths, type AgentProfiles, type EnvSource } from "../../src/config";
import { count as countRows, inArray, eq, type SQL } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { boundGitHubHost } from "../../packages/plugin-github/src/host";
import { createFakeRepositoryAccess, createRepositoryReader, defaultGitExec } from "../../src/git";
import {
  createFakeGitHub,
  createFakeMergeQueue,
  fakeMergeReadiness,
  fakePull,
  fakeRequiredChecks,
  type FakeGitHub,
  type FakeMergeQueue,
  type GitHubClient,
  type GitHubBinding,
} from "../../packages/plugin-github/src/github";
import {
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
import { withTrackers } from "../tracker-settings";
import {
  answerOpenQuestion,
  askedQuestions,
  postedTexts,
  seedTestWorkspace,
  startTestWork,
  TEST_STARTER,
  TEST_WORKSPACE,
  type TestIssue,
} from "../start-work";
import { parseRepositoryConfig } from "../../src/repository-config";
import { findOpenQuestion, handleLinkAskAnswer, LINK_ASK_ANSWER_PATH } from "../../src/questions";
import { SESSION_MESSAGE_PATH, handleSessionMessage } from "../../src/session-controls";
import { saveAndStartWork } from "../../src/work-start";
import { forGitHub } from "../github-repository";
import { withCloseoutRunner } from "../closeout-runner";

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

export type FakeComment = {
  id: number;
  body: string;
  html_url: string;
  created_at: string;
  user: { login: string; type: string };
};
type GitHubCall = { method: string; path: string; outcome: string; token: string };

export function fixtureGitHub(input: {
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
  ci: {
    pending: boolean;
    failed: boolean;
    dirty: boolean;
    unreadable: boolean;
    review: "REVIEW_REQUIRED" | "APPROVED" | null;
    required: string[];
  };
  git: { failRemote: boolean; calls: string[][] };
  calls: GitHubCall[];
  squashMessages: string[];
  comments: Map<number, FakeComment[]>;
  closed: Set<number>;
  merged: Map<number, string>;
  opened: FakeGitHub["opened"];
  branchUpdates: { expected: string; rebased: string }[];
  deletedBranches: string[];
  origin: string;
} {
  const { pulls, repository } = input;
  const calls: GitHubCall[] = [];
  const squashMessages: string[] = [];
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
  const comments = new Map<number, FakeComment[]>();
  let serverErrors = input.mergeServerErrors ?? 0;
  const mergedHeads = new Map<number, string>();
  const pullJson = async (number: number) => {
    const { head, title, body } = pulls.opened[number - 1]!;
    const sha = mergedHeads.get(number) ?? (await branchTip(head)) ?? "0".repeat(40);
    const pull = fakePull({
      repository,
      number,
      branch: head,
      title,
      body,
      sha,
      state: closed.has(number) ? "closed" : "open",
    });
    const merge = merged.get(number);
    return merge
      ? { ...pull, merged: true, merged_at: "2026-11-27T00:00:00Z", merge_commit_sha: merge }
      : pull;
  };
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
  const deletedBranches: string[] = [];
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
    if (method === "GET" && /^\/repos\/[^/]+\/[^/]+$/.test(path))
      return { status: 200, body: { node_id: "proof-repository", default_branch: "main" } };
    if (path === "/graphql" && (request.body as { query: string }).query.includes("updateRefs(")) {
      const { input: mutation } = (
        request.body as {
          variables: {
            input: {
              refUpdates: { name: string; beforeOid: string; afterOid: string }[];
              clientMutationId: string;
            };
          };
        }
      ).variables;
      const { name, beforeOid, afterOid } = mutation.refUpdates[0]!;
      if ((await branchTip(name, "")) !== beforeOid)
        return { status: 200, body: { errors: [{ message: "branch moved" }] } };
      await git("-C", input.origin, "update-ref", name, afterOid, beforeOid);
      if (afterOid === "0".repeat(40)) deletedBranches.push(name);
      return {
        status: 200,
        body: { data: { updateRefs: { clientMutationId: mutation.clientMutationId } } },
      };
    }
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
    const treeOf = /\/git\/trees\/([a-f0-9]{40})\?recursive=1$/.exec(path);
    if (method === "GET" && treeOf) {
      const listed = await git("-C", input.origin, "ls-tree", "-r", treeOf[1]!);
      const tree = listed.split("\n").map((line) => {
        const [facts, name] = line.split("\t");
        const [mode, type, sha] = facts!.split(" ");
        return { mode, type, sha, path: name };
      });
      return { status: 200, body: { sha: treeOf[1], truncated: false, tree } };
    }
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
    const compare = /\/compare\/([a-f0-9]{40})\.\.\.([a-f0-9]{40})/.exec(path);
    if (method === "GET" && compare) {
      const repositoryPath = input.origin;
      for (const sha of [compare[1]!, compare[2]!])
        if (!(await branchTip(`${sha}^{commit}`, "")))
          return { status: 404, body: { message: "Not Found" } };
      const base = await git("-C", repositoryPath, "merge-base", compare[1]!, compare[2]!);
      if (request.accept === "diff")
        return {
          status: 200,
          body: await gitOutput("-C", repositoryPath, "diff", base, compare[2]!),
        };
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
      if ((request.body as { query: string }).query.includes("mergeQueue("))
        return { status: 200, body: { data: { repository: { mergeQueue: null } } } };
      if ((request.body as { query: string }).query.startsWith("query PullReview"))
        return {
          status: 200,
          body: { data: { repository: { pullRequest: { reviewDecision: ci.review } } } },
        };
      const { head } = (request.body as { variables: { head: string } }).variables;
      const body = fakeMergeReadiness(head, await git("-C", input.origin, "rev-parse", "main"));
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
      return { status: 201, body: await pullJson(pull.number) };
    }
    if (method === "GET" && /\/pulls\?/.test(path)) {
      const query = new URL(path, "http://x").searchParams;
      const head = query.get("head")?.split(":")[1];
      const state = query.get("state") ?? "open";
      const listed = await Promise.all(pulls.opened.map((_, index) => pullJson(index + 1)));
      return {
        status: 200,
        body: listed.filter(
          (pull) => (!head || pull.head.ref === head) && (state === "all" || state === pull.state),
        ),
      };
    }
    if (method === "GET" && path.includes("/reviews?")) return { status: 200, body: [] };
    if (method === "GET" && /\/pulls\/\d+\/comments/.test(path)) return { status: 200, body: [] };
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
        created_at: "2026-01-01T00:00:00Z",
        user: { login: "paws[bot]", type: "Bot" },
      });
      comments.set(number, list);
      return { status: 201, body: list.at(-1) };
    }
    if (method === "GET" && /\/pulls\/\d+$/.test(path)) {
      const merges = ci.dirty
        ? { mergeable: false, mergeable_state: "dirty" }
        : { mergeable: true, mergeable_state: "clean" };
      return { status: 200, body: { ...(await pullJson(number)), ...merges } };
    }
    if (method === "PATCH" && /\/pulls\/\d+$/.test(path)) {
      if ((request.body as { state?: string }).state === "closed") closed.add(number);
      const { title, body } = request.body as { title?: string; body?: string };
      const pull = pulls.opened[number - 1]!;
      if (title !== undefined) pull.title = title;
      if (body !== undefined) pull.body = body;
      return { status: 200, body: await pullJson(number) };
    }
    if (method === "PUT" && /\/pulls\/\d+\/merge$/.test(path)) {
      if (serverErrors-- > 0)
        return { status: 500, body: { message: "Server Error" }, requestId: "PROOF:500" };
      const { sha, commit_message } = request.body as { sha: string; commit_message: string };
      squashMessages.push(commit_message);
      await git("-C", input.origin, "merge-base", "--is-ancestor", "main", sha);
      await git("-C", input.origin, "update-ref", "refs/heads/main", sha);
      merged.set(number, sha);
      mergedHeads.set(number, sha);
      closed.add(number);
      return {
        status: 200,
        body: { sha, merged: true, message: "Pull Request successfully merged" },
      };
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
    squashMessages,
    comments,
    closed,
    merged,
    opened: pulls.opened,
    branchUpdates,
    deletedBranches,
    origin: input.origin,
  };
}

export const ACME = {
  repository: "acme/widgets",
  id: "issue-acme-7",
  identifier: "ACME-7",
  title: "Count widgets per shelf",
  description: "Write the shelf count to widgets.txt.",
} satisfies TestIssue;

export const ACME_B = {
  repository: "acme/widgets",
  id: "issue-acme-8",
  identifier: "ACME-8",
  title: "Report empty shelves",
  description: "Write the empty shelf report to empty.txt.",
} satisfies TestIssue;

type SessionUpdate = {
  op: string;
  sessionId: string;
  plan?: { content: string; status: string }[];
  summary?: string;
};

export type Assertion = { name: string; passed: boolean; observed: unknown };

type StartOptions = {
  /* Why: A proof can start work as someone other than the starter of the test workspace. */
  actor?: { workspaceId: string; userId: string };
  /* Why: How big the change is picks the preset of a routing rule. Saved by hand: no start of work in Paws saves an estimate. */
  estimate?: TaskScopeEstimate;
};

type LinkAskInput = Parameters<ReturnType<typeof attachOrchestrator>["decideLinkAsk"]>[0];

/* Why: The person who starts the work in a scenario. */
export const STARTER = { workspaceId: TEST_WORKSPACE, userId: TEST_STARTER, name: "Ada" };

export type ProofContext = {
  store: Db;
  origin: string;
  github: ReturnType<typeof fixtureGitHub>;
  remote: ReturnType<typeof createFakeRepositoryAccess>;
  launches: LaunchInput[];
  item(issue?: TestIssue): Promise<WorkItemRecord | undefined>;
  itemState(issue?: TestIssue): Promise<string | null>;
  itemBranch(): Promise<string | null>;
  itemRunId(): Promise<string | null>;
  transitions(): Promise<{ from: string; to: string; event: string }[]>;
  originMainFiles(): Promise<string[]>;
  originMainLog(): Promise<string[]>;
  pushToMain(path: string, content: string, message: string): Promise<void>;
  pushToBranch(branch: string, path: string, content: string, message: string): Promise<string>;
  checkPolicyBlocks(): Promise<void>;
  sweepHandMerges(): Promise<string[]>;
  dispatch(): Promise<void>;
  deliverIssueUpdates(handler: Parameters<OutboxDispatcher["setTargetHandler"]>[1]): void;
  deliverGitHub(event: string, body: unknown): Promise<boolean>;
  linkReviewers(logins: readonly string[]): Promise<void>;
  closeoutReports(): string[];
  hostTools(launch: LaunchInput): string[];
  toolResults(launch: LaunchInput): { name: string; ok: boolean; text?: string; error?: string }[];
  heldWork(): Promise<{ activeRuns: number; reservations: number; runningJobs: number }>;
  ageCandidate(): Promise<boolean>;
  start(issue?: TestIssue, options?: StartOptions): Promise<WorkItemRecord>;
  /* Why: Answers the open question of this work on its Paws session page. */
  answer(answer: string, issue?: TestIssue): Promise<"answered" | "rejected">;
  openQuestion(issue?: TestIssue): ReturnType<typeof findOpenQuestion>;
  questions(issue?: TestIssue): ReturnType<typeof askedQuestions>;
  posts(kind?: SessionActivityKind): ReturnType<typeof postedTexts>;
  sessionUpdates(): Promise<SessionUpdate[]>;
  /* Why: Rows that still wait for a delivery to Linear. Paws has no such delivery, so there are none. */
  rowsForLinear(): Promise<{ op: string; status: string }[]>;
  issueUpdates: IssueSourceDelivery[];
  decideLinkAsk: ReturnType<typeof attachOrchestrator>["decideLinkAsk"];
  /* Why: Decides the open ask of this work as the person who started it. */
  decide(
    decision: LinkAskInput["decision"],
    input?: Partial<Pick<LinkAskInput, "actor" | "bypasses" | "note">> & { issue?: TestIssue },
  ): Promise<"answered" | "forbidden" | "rejected">;
  answerQuestionInPaws(input: {
    questionId: string;
    answer: string;
    answeredBy: string;
  }): Promise<"answered" | "rejected">;
  sendFromPaws(
    body: string,
    options?: { issue?: TestIssue; actorId?: string },
  ): Promise<"sent" | "not_running" | "rejected">;
  sendSessionMessage(input: {
    itemId: string;
    message: string;
    requestId?: string;
    principal: { workspaceId: string; userId: string };
  }): Promise<Response>;
  stopFromPaws(issue?: TestIssue): Promise<boolean>;
  executionControls(): ExecutionControlCore;
  restart(): Promise<void>;
  cancelIssue(): Promise<void>;
  waitFor(
    what: string,
    done: () => boolean | Promise<boolean>,
    timeoutMs?: number,
  ): Promise<boolean>;
  flushPosts(): Promise<void>;
  expect(name: string, passed: boolean, observed?: unknown): void;
};

export type Proof = {
  githubApp?: Pick<GitHubBinding, "appId" | "installationId" | "privateKeyPem">;
  covers: string[];
  summary: string;
  ciPending?: boolean;
  noCi?: boolean;
  mergeServerErrors?: number;
  mergeQueue?: boolean;
  noCommitsAhead?: boolean;
  policy?: string | null;
  repositoryConfig?: null;
  config?: string;
  agents?: Partial<AgentProfiles>;
  env?: EnvSource;
  publicUrl?: string;
  forbidRepos?: boolean;
  restoreCandidateCommits?: boolean;
  files?: Record<string, string>;
  storeEvidence?: boolean;
  reviewer?: Reviewer;
  verifyStages?: OrchestratorOptions["verifyStages"];
  missingStage?: OrchestratorOptions["missingStage"];
  clock?: Clock;
  ciReadDebounceMs?: OrchestratorOptions["ciReadDebounceMs"];
  retryBaseMs?: OrchestratorOptions["retryBaseMs"];
  closeoutGate?: (options: CloseoutGateOptions) => CloseoutGate;
  member?: { login: string; token: string; refused?: number };
  runnerSignIn?: { runner: string; signedIn: boolean };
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
  ) => Pick<OrchestratorOptions, "runnerSetupNeed" | "eligibleRunner" | "issueVm" | "itemRunners">;
  gitFault?: (args: string[], itemState: string | null) => string | null;
  agent(input: LaunchInput): FakeStep[];
  agentOptions?(input: LaunchInput): Partial<FakeScript>;
  intakeHelper?: OrchestratorOptions["intakeHelper"];
  admission?: (db: Db) => NonNullable<OrchestratorOptions["admission"]>;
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
  useFixtureAgents(pawsRoot, proof.agents, { text: proof.config ?? "", env: proof.env ?? {} });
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
  const remote = createFakeRepositoryAccess({
    [ACME.repository]: bare,
    ...(proof.secondRepository
      ? { [`${ACME.repository.split("/")[0]}/${proof.secondRepository}`]: bare }
      : {}),
  });
  const pgliteDir = pawsPaths(pawsRoot).pgliteDir;
  const externalUrl = process.env.PAWS_DATABASE_URL ?? null;
  const open = async () => {
    if (externalUrl !== null) {
      const opened = await openStoreWithAgents({ url: externalUrl, pgliteDir });
      return { store: withTrackers(opened.store), close: opened.close };
    }
    const pooled = await tempStore();
    return { store: withTrackers(pooled.db), close: pooled.close };
  };
  let database = await open();
  let db = database.store;
  const mirrorsOff = proof.forbidRepos || proof.restoreCandidateCommits;
  if (mirrorsOff)
    useGitReader(
      createRepositoryReader({
        locate: async (path) => {
          const found = await repositoryAtPath(db, pawsRoot, path);
          return found && { access: remote, repository: `${found.owner}/${found.repo}` };
        },
      }),
    );
  const { launch, launches } = scriptedAgent(dir, pawsRoot, proof.agent, proof.agentOptions);
  const [owner, repo] = ACME.repository.split("/") as [string, string];
  const repositories = [repo, ...(proof.secondRepository ? [proof.secondRepository] : [])].map(
    (each) => ({ owner, repo: each, remoteUrl: bare }),
  );
  const binding: GitHubBinding = {
    appId: "",
    installationId: "",
    privateKeyPem: "",
    client: github.client,
    ...(proof.githubApp ?? {
      tokenProvider: { mode: "token", tokenFor: async () => "proof-fake-token" },
    }),
  };
  /* Why: Starts the work as another person, who may be in another workspace. */
  const startAs = async (actor: { workspaceId: string; userId: string }, issue: TestIssue) => {
    await seedTestWorkspace(db, repositories);
    const started = await saveAndStartWork(db, {
      actor,
      title: issue.title,
      brief: issue.description || issue.title,
      acceptanceCriteria: issue.acceptanceCriteria ?? null,
      repository: issue.repository ?? null,
      source: { provider: "tracker", externalId: issue.id, key: issue.identifier },
      sourceInstance: "tracker",
      idempotencyKey: `start:${issue.id}`,
    });
    if (!started.ok) throw new Error(started.refusal.message);
    return started.item;
  };
  const issueUpdates: IssueSourceDelivery[] = [];
  let deliverIssueUpdate: Parameters<OutboxDispatcher["setTargetHandler"]>[1] = async (row) => {
    issueUpdates.push(row.payload as IssueSourceDelivery);
  };
  const attach = () => {
    const clock = proof.clock ?? systemClock;
    const jobs = new JobLoop(db, clock, {
      ...(proof.clock ? { leaseMs: 60 * 60_000 } : {}),
      ...(proof.retryBaseMs !== undefined ? { backoffBaseMs: proof.retryBaseMs } : {}),
    });
    const outbox = new OutboxDispatcher(db, clock);
    outbox.setTargetHandler(ISSUE_SOURCE_TARGET, deliverIssueUpdate);
    const orchestrator = attachOrchestrator(
      withCloseoutRunner({
        ...(proof.reviewer || proof.closeoutGate
          ? {
              closeoutGate: (options) => {
                const reviewed = proof.reviewer
                  ? { ...options, reviewer: proof.reviewer }
                  : options;
                return (proof.closeoutGate ?? createCloseoutGate)(reviewed);
              },
            }
          : {}),
        store: db,
        clock,
        verifyStages: proof.verifyStages,
        missingStage: proof.missingStage,
        ciReadDebounceMs: proof.ciReadDebounceMs,
        retryBaseMs: proof.retryBaseMs,
        modelCatalogs: proof.modelCatalogs,
        remoteExecution: proof.remoteExecution?.(db),
        ...(proof.remoteFollowUp ? { remoteFollowUp: proof.remoteFollowUp } : {}),
        readRepositoryConfig: proof.readRepositoryConfig ?? fixtureRepositoryConfig,
        repositoryProfile: proof.repositoryProfile,
        itemRunners: proof.itemRunners,
        ownerHasRunner: proof.ownerHasRunner,
        ...proof.runnerSetup?.(db),
        admission: proof.admission?.(db) ?? workspaceAdmission(db),
        jobs,
        outbox,
        pawsRoot,
        home: process.env.HOME,
        ...(proof.storeEvidence && proof.publicUrl
          ? {
              evidence: {
                publicUrl: proof.publicUrl,
                root: join(pawsRoot, "evidence"),
                store: createEvidenceStore({ store: db, root: join(pawsRoot, "evidence") }),
              },
            }
          : {}),
        workFiles: { root: join(pawsRoot, "work-files"), secrets: async () => false },
        repositories,
        githubForRepository: forGitHub(() => binding),
        codeHostLabel: "GitHub",
        codeHostForRepository: () =>
          boundGitHubHost(binding, {
            gitAccess: (...input) => remote.gitAccess(...input),
            bot: (...input) => remote.bot(...input),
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
        ...(proof.restoreCandidateCommits
          ? { repositoryToken: async () => "proof-fake-token" }
          : {}),
        intakeHelper: proof.intakeHelper ?? (async () => null),
        ...(proof.member ? { pullRequestMember: async () => proof.member! } : {}),
        ...(proof.runnerSignIn ? { runnerSignIn: async () => proof.runnerSignIn! } : {}),
        ...(proof.commitPolicyForItem
          ? { commitPolicyForItem: proof.commitPolicyForItem(db) }
          : {}),
      }),
    );
    return { jobs, outbox, orchestrator };
  };
  let { jobs, outbox, orchestrator } = attach();
  const actions: { at: string; action: string }[] = [];
  const assertions: Assertion[] = [];
  const items = async () => await listWorkItemsByStates(db, WORK_ITEM_STATES);
  const itemOf = async (issue?: TestIssue) =>
    issue
      ? (await items()).find((item) => item.issue?.externalId === issue.id)
      : (await items())[0];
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
  let deliveries = 0;
  const deliver = (kind: string, body: unknown) =>
    deliverGitHub(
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
    github,
    remote,
    launches,
    item: itemOf,
    itemState: async (issue) => (await itemOf(issue))?.state ?? null,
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
    deliverIssueUpdates(handler) {
      deliverIssueUpdate = handler;
      outbox.setTargetHandler(ISSUE_SOURCE_TARGET, handler);
    },
    issueUpdates,
    deliverGitHub: deliver,
    linkReviewers: async (logins) => linkReviewers(db, (await items())[0]!.id, logins),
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
    async start(issue = ACME, { actor, estimate } = {}) {
      act(`Start ${issue.identifier} in Paws`);
      const item = actor
        ? await startAs(actor, issue)
        : await startTestWork(db, issue, repositories);
      if (estimate)
        await db.run(function* (q) {
          yield* q.exec(
            q.orm
              .update(q.t.workItem)
              .set({ taskKey: item.id })
              .where(eq(q.t.workItem.id, item.id)),
          );
          yield* saveTaskClassificationSteps(q, item.id, { mode: "code", estimate });
        });
      await orchestrator.reconcileExecution();
      return item;
    },
    async answer(answer, issue) {
      act(`Answer on the Paws session page: ${answer}`);
      return await answerOpenQuestion(orchestrator, db, answer, (await itemOf(issue))?.sessionId);
    },
    async openQuestion(issue) {
      const item = await itemOf(issue);
      return item ? await findOpenQuestion(db, item.sessionId) : null;
    },
    async questions(issue) {
      const asked = await askedQuestions(db);
      const item = issue && (await itemOf(issue));
      return issue ? asked.filter((row) => row.itemId === item?.id) : asked;
    },
    posts: (kind) => postedTexts(db, kind),
    async rowsForLinear() {
      return (await listOutbox(db))
        .filter((row) => row.target === "linear" && row.status !== "dropped")
        .map(({ op, status }) => ({ op, status }));
    },
    async sessionUpdates() {
      return (await listOutbox(db))
        .filter((row) => row.op.startsWith("linear.session."))
        .map((row) => ({ op: row.op, ...(row.payload as Omit<SessionUpdate, "op">) }));
    },
    executionControls: () =>
      createExecutionControls({ db, bus: orchestrator.bus, getPort: () => orchestrator }),
    decideLinkAsk(input, effects) {
      act(`Choose ${input.decision} on the item page`);
      return orchestrator.decideLinkAsk(input, effects);
    },
    async decide(decision, { issue, actor = STARTER, note = null, bypasses } = {}) {
      const question = await context.openQuestion(issue);
      const item = await itemOf(issue);
      assert(question && item, "No open question");
      const response = (await handleLinkAskAnswer(
        new Request(`https://paws.example${LINK_ASK_ANSWER_PATH}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ questionId: question.id, decision, note: note ?? "", bypasses }),
        }),
        {
          store: db,
          principal: actor,
          sessionIds: [],
          submit: (input) => context.decideLinkAsk(input),
        },
      ))!;
      if (response.status === 200) return "answered";
      if (response.status === 403) return "forbidden";
      if (response.status === 409) return "rejected";
      throw new Error(`Decision refused (${response.status}): ${await response.text()}`);
    },
    answerQuestionInPaws(input) {
      act(`Answer on the Paws session page: ${input.answer}`);
      return orchestrator.answerFromPaws(input);
    },
    async sendFromPaws(body, { issue = ACME, actorId = TEST_STARTER } = {}) {
      act(`Send a message on the ${issue.identifier} Paws session page: ${body}`);
      const item = await itemOf(issue);
      if (!item) return "rejected";
      return await orchestrator.sendFromPaws({
        itemId: item.id,
        body,
        key: `proof-${actions.length}`,
        actorId,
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
      const item = await itemOf(issue);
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
    async cancelIssue() {
      act(`Cancel ${ACME.identifier} in its source`);
      const issue = (await itemOf(ACME))!.issue!;
      await closeClosedIssueTasks(
        db,
        {
          kind: "issue_closed",
          issue: {
            source: issue.provider,
            sourceName: "the tracker",
            externalId: issue.externalId,
            key: ACME.identifier,
            organizationId: null,
          },
          outcome: "cancelled",
          closedAtMs: Date.now(),
        },
        { notify: (command) => orchestrator.bus.emit(command) },
      );
    },
    async waitFor(what, done, timeoutMs = 60_000) {
      act(`Wait until ${what}`);
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await done()) return true;
        await deliverCiChange();
        await orchestrator.reconcileExecution();
        await jobs.tick();
        await outbox.tick();
        await Bun.sleep(20);
      }
      return await done();
    },
    async flushPosts() {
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
    /* Why: scripts/run-proof.ts prints these fields. */
    linear: {
      activities: await postedTexts(db),
      questions: await askedQuestions(db),
      issueChanges: issueUpdates.flatMap(({ externalId, update }) =>
        update.kind === "status" ? [{ linearIssueId: externalId, stateType: update.status }] : [],
      ),
    },
    github: github.calls,
    transitions: await transitions(),
    assertions,
  };
  await database.close();
  return result;
}
