// Shared helpers for the loop end-to-end tests.
import { generateKeyPairSync } from "node:crypto";

import { execFile } from "node:child_process";

import { existsSync, readFileSync, writeFileSync } from "node:fs";

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";

import { tmpdir } from "node:os";

import path from "node:path";

import { promisify } from "node:util";

import { afterEach, expect } from "bun:test";

import { and, eq, sql } from "drizzle-orm";

import { pgTable, serial, text as textColumn } from "drizzle-orm/pg-core";

import { loadDeploymentDefaults, useMemorySettings, type AgentSettings } from "../src/config";

import { worktreePath } from "../src/acp";

import type { FakeResult, FakeScript } from "../src/acp/testing/script";

import type { Finding } from "../src/closeout-spec";

import { JOB_KIND, systemClock } from "../src/core";

import {
  JobLoop,
  listWorkItems,
  recordItemFiledIssueSteps,
  OutboxDispatcher,
  enqueueOutboxOnce,
  getLinearSessionGeneration,
  listJobs,
  listCloseoutRounds,
  type Db,
  type Q,
} from "../src/db";

import {
  createFakeGitHub,
  createFakeMergeQueue,
  defaultGitExec,
  fakeMergeReadiness,
  type FakeMergeQueue,
  type GitExec,
} from "../src/github";

import {
  acknowledgeNewSession,
  createFakeTracker,
  LinearRateLimitError,
  type AcceptedLinearEvent,
  type ActionDetails,
} from "../src/linear";

import { findOpenQuestion } from "../src/questions";

import { handleStatusRequest, parseIssueDetailResponse } from "../src/dashboard";

import {
  acceptGitHubDelivery,
  attachOrchestrator,
  itemPathId,
  FakeGitHubIntegration,
  type OrchestratorOptions,
} from "../src/loop";

import {
  emptyReview,
  FAST_CHECK_EXEC,
  gitIdentity,
  githubClient,
  isMergeReadiness,
  repoLayout,
  stateOfPg as stateOf,
  tickWithRestartsPg as tickWithRestarts,
  writeOk,
} from "./e2e-harness";

import { writeAgentSettings } from "./fixture-agent-defaults";
import { workspaceAdmission } from "./fake-workspace";

import { tempStore } from "./pglite";

export const exec = promisify(execFile);

export const fakeAgent = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;

export const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

export const PRIVATE_KEY = privateKey as string;

export const unownedGit = defaultGitExec();

export const publicationGitExec: GitExec = (args, { signal: _signal, ...options }) =>
  unownedGit(args, options);

export let pushes = 0;

export const checksOnPush =
  (db: Db): GitExec =>
  async (args, options) => {
    const result = await publicationGitExec(args, options);
    const branch = args.find((arg) => arg.startsWith("HEAD:refs/heads/"))?.slice(16);
    const payload = JSON.stringify({ action: "completed", check_suite: { head_branch: branch } });
    if (branch)
      await acceptGitHubDelivery(
        db,
        { deliveryId: `checks-${(pushes += 1)}`, event: "check_suite", payload },
        Date.now(),
      );
    return result;
  };

export type DemoSeed = {
  parent: { title: string; description: string };
  children: Array<{ slug: string; title: string; blockedBy: string[] }>;
};

export const REBASE_INSTRUCTION =
  "The pull request no longer rebases cleanly onto main. Paws already fetched main into origin/main in your checkout. First squash this branch to one commit: note its commit subjects and Co-authored-by trailers, run `git reset --soft $(git merge-base HEAD origin/main)`, and commit once with the pull request title as the subject, the original subjects in the body and each distinct trailer kept once. Then rebase it onto origin/main without fetching again and without a merge commit, resolve every conflict so the change still does what the issue asks, and run the checks again.";

export function afterPullRequest(summaries: readonly string[]): string[] {
  return summaries.slice(summaries.findIndex((line) => line.endsWith(": publishing")) + 1);
}

export async function runGitHubQueue(
  onQueued: (queue: FakeMergeQueue, pull: number, round: number, enqueued: number) => void,
  options: { branches?: string[] } = {},
): Promise<{
  state: string | null;
  implementRuns: number;
  enqueued: number;
  selfMerges: number;
  lines: string[];
  summaries: string[];
  questions: string[];
  prompts: string[];
  /** The dashboard's GitHub merge queue line for the item, each time GitHub acted. */
  dashboard: (string | null)[];
  detail: string;
}> {
  const layout = await repoLayout("paws-e2e-");
  useMemorySettings(layout.pawsRoot, '[merge]\norder = "github-queue"\n');
  const dashboard: (string | null)[] = [];
  const tracker = createFakeTracker([
    {
      linearIssueId: "gh-queue",
      identifier: "ENG-95",
      title: "Write ok.txt",
      description: null,
      subIssues: [],
    },
  ]);
  const { db, close } = await tempStore();
  const queuedSummary = await queuedSummaries(db);
  const jobs = new JobLoop(db, systemClock);
  const outbox = new OutboxDispatcher(db, systemClock);
  const github = createFakeGitHub();
  const base = githubClient(layout.bare, github);
  const queue = createFakeMergeQueue({
    ...(options.branches ? { branches: options.branches } : {}),
    ahead: 1,
    headOf: async () =>
      (
        await exec("git", [
          "--git-dir",
          layout.bare,
          "for-each-ref",
          "--format=%(objectname)",
          "refs/heads/paws",
        ])
      ).stdout
        .trim()
        .split("\n")[0] ?? "",
  });
  const prompts: string[] = [];
  const pulls = new Map<string, number>();
  let sequence = 0;
  let implementRuns = 0;
  const orchestrator = attachOrchestrator({
    store: db,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    tracker,
    repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare }],
    publicationGitExec,
    githubForRepository: () => ({
      appId: "1",
      installationId: "2",
      privateKeyPem: PRIVATE_KEY,
      client: {
        async request(req) {
          const answered = await queue.respond(req);
          if (answered) return answered;
          // GitHub keeps one pull request per branch, so a later pass gets the same number.
          if (req.method === "POST" && req.path.endsWith("/pulls")) {
            const head = (req.body as { head: string }).head;
            const known = pulls.get(head);
            if (known !== undefined)
              return {
                status: 201,
                body: {
                  number: known,
                  html_url: `https://github.com/pmdroid/paws-demo/pull/${known}`,
                  body: (req.body as { body: string }).body,
                },
              };
            const opened = await base.request(req);
            pulls.set(head, (opened.body as { number: number }).number);
            return opened;
          }
          return base.request(req);
        },
      },
    }),
    launch(input) {
      sequence += 1;
      const scriptPath = path.join(layout.root, `gh-queue-${sequence}.json`);
      const resultPath =
        input.purpose === "implement"
          ? path.join(layout.root, `gh-queue-result-${sequence}.json`)
          : "";
      if (input.purpose === "implement") {
        implementRuns += 1;
        prompts.push(input.prompt);
      }
      const steps: FakeScript["steps"] =
        input.purpose === "implement"
          ? [writeOk(input.worktree, `ok-${implementRuns}\n`), { type: "end" }]
          : emptyReview().steps;
      writeFileSync(
        scriptPath,
        JSON.stringify({
          model: input.role === "reviewer" ? "test-codex-model" : "test-claude-model",
          steps,
        }),
      );
      return {
        command: process.execPath,
        args: [fakeAgent, resultPath, scriptPath],
        env: process.env,
      };
    },
  });
  try {
    await orchestrator.onLinearEvent(linearEvent("created", null, null, "gh-queue"));
    const deadline = Date.now() + 90_000;
    let rounds = 0;
    let lastEnqueued = 0;
    while (Date.now() < deadline) {
      const state = (await stateOf(db, "ENG-95")) ?? "";
      if (["merged", "failed", "awaiting_input"].includes(state)) break;
      if (queue.enqueued.length !== lastEnqueued) {
        lastEnqueued = queue.enqueued.length;
        rounds = 0;
      }
      if ((await tickWithRestarts(jobs, orchestrator, db)) !== null) continue;
      const pull = [...pulls.values()][0] ?? 0;
      if (pull > 0 && queue.isQueued(pull)) {
        const response = await handleStatusRequest(
          new Request("http://localhost/api/issues/ENG-95"),
          { store: db },
        );
        const parsed = parseIssueDetailResponse(await response!.json());
        if (!parsed.ok) throw new Error("Invalid issue detail");
        dashboard.push(parsed.response.issue.githubQueue?.line ?? null);
        // The pull request waits in GitHub's queue: act as GitHub, then let the parked merge job
        // read it again now instead of after its poll interval.
        onQueued(queue, pull, rounds, queue.enqueued.length);
        rounds += 1;
        await wakeJobs(db, JOB_KIND.merge);
        continue;
      }
      await Bun.sleep(25);
    }
    while ((await outbox.tick()).length > 0) await outbox.idle();
    return {
      state: await stateOf(db, "ENG-95"),
      implementRuns,
      enqueued: queue.enqueued.length,
      selfMerges: github.merged.length,
      lines: tracker.progress.map((update) => update.body),
      summaries: await queuedSummary(),
      questions: tracker.questions.map((question) => question.body),
      prompts,
      dashboard,
      detail: await debug(layout, db),
    };
  } finally {
    await orchestrator.shutdown().catch(() => undefined);
    await close();
    await layout.cleanup();
  }
}

export async function runCiFix(options: {
  rebaseAfterPr?: boolean;
  ciFixAttempts?: number;
  /** How many distinct head commits report a failing `test` check, in order. */
  failRounds: number;
  answer?: string;
  rateLimitFirstLaunch?: boolean;
  withoutReview?: boolean;
  linearTaskModes?: boolean;
  classification?: string;
  agentSettings?: AgentSettings;
  profiles?: Pick<OrchestratorOptions, "readRepositoryConfig" | "repositoryProfile">;
  /** What the reviewer reports in its `round`th review, from 1. Empty by default. */
  findings?: (round: number) => Finding[];
  publicUrl?: string;
  config?: string;
  /** `.agents/paws.yaml` committed on main before the run. */
  repositoryConfig?: string;
  projectId?: string;
  stopOnceManualMergePinned?: boolean;
  liveLineMs?: number;
  filed?: { identifier: string; title: string; url: string | null; started: boolean };
  implement?: (
    run: number,
    worktree: string,
    seen: { merged: number; reviews: number; prompt: string; pulls: number },
  ) => FakeScript["steps"];
}): Promise<{
  state: string | null;
  manualMergeOnly: boolean;
  linearCalls: string[];
  implementRuns: number;
  reviewerLaunches: number;
  lines: string[];
  bodies: string[];
  activities: { kind: string; body: string }[];
  live: ActionDetails[];
  questions: string[];
  prompts: string[];
  /** Each pull request body Paws published, in order. */
  pullBodies: string[];
  closeouts: string[][];
  merged: number;
  resumes: unknown[];
  snapshots: Record<string, unknown>[];
  detail: string;
}> {
  const layout = await repoLayout("paws-e2e-");
  if (options.agentSettings) await writeAgentSettings(layout.pawsRoot, options.agentSettings);
  const config = options.rebaseAfterPr ? '[merge]\nmain_moved = "closeout"\n' : options.config;
  const defaults =
    options.ciFixAttempts === undefined
      ? undefined
      : loadDeploymentDefaults({ PAWS_DEFAULT_CI_FIX_ATTEMPTS: String(options.ciFixAttempts) });
  if (config || defaults) useMemorySettings(layout.pawsRoot, config, defaults);
  if (options.repositoryConfig)
    await withGitIdentity(() =>
      commitOnMain(layout.bare, options.repositoryConfig!, ".agents/paws.yaml"),
    );
  if (options.withoutReview)
    await withGitIdentity(() =>
      commitOnMain(layout.bare, CLOSEOUT_POLICY_WITHOUT_REVIEW, ".agents/closeout.yaml"),
    );
  const linearCalls: string[] = [];
  const tracker = new Proxy(
    Object.assign(
      createFakeTracker([
        {
          linearIssueId: "ci-rounds",
          identifier: "ENG-94",
          title: "Write ok.txt",
          description: null,
          subIssues: [],
        },
      ]),
      {
        async getSession() {
          return {
            id: "ses_1",
            status: "active",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            endedAt: null,
            dismissedAt: null,
            appUserId: "app",
            creatorId: "human",
            issue: {
              id: "ci-rounds",
              identifier: "ENG-94",
              title: "Write ok.txt",
              description: null,
            },
            comment: null,
            sourceComment: null,
            summary: null,
            plan: null,
            context: null,
            externalLinks: [],
            pullRequest: null,
          };
        },
        async listSessionActivities() {
          return [];
        },
      },
    ),
    {
      get(target, key, receiver) {
        const value: unknown = Reflect.get(target, key, receiver);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          linearCalls.push(String(key));
          return value.apply(target, args);
        };
      },
    },
  );
  if (options.projectId) {
    tracker.projects.set("ci-rounds", { id: options.projectId, teamIds: [] });
    tracker.mergeContexts.set("ci-rounds", { projectId: options.projectId, labels: [] });
  }
  const { db, close } = await tempStore();
  const queuedSummary = await queuedSummaries(db);
  const jobs = new JobLoop(db, systemClock);
  const outbox = new OutboxDispatcher(db, systemClock);
  const github = createFakeGitHub();
  const client = githubClient(layout.bare, github);
  const heads: string[] = [];
  const prompts: string[] = [];
  const implementResults: string[] = [];
  let sequence = 0;
  let implementRuns = 0;
  let launches = 0;
  let reviewerLaunches = 0;
  let reviews = 0;
  let movedMain = false;
  const orchestrator = attachOrchestrator({
    store: db,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    tracker,
    linearTaskModes: options.linearTaskModes,
    ...options.profiles,
    ...(options.publicUrl ? { publicUrl: options.publicUrl } : {}),
    ...(options.liveLineMs ? { liveLineMs: options.liveLineMs } : {}),
    repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare }],
    publicationGitExec,
    githubForRepository: () => ({
      appId: "1",
      installationId: "2",
      privateKeyPem: PRIVATE_KEY,
      client: {
        async request(req) {
          if (req.path.endsWith("/actions/jobs/77/logs"))
            return { status: 200, body: "bun test v1.4.2\n✗ formats an empty list\n 1 fail\n" };
          if (!isMergeReadiness(req)) return client.request(req);
          if (options.rebaseAfterPr && implementRuns > 1 && !movedMain) {
            movedMain = true;
            await withGitIdentity(() => commitOnMain(layout.bare, "side\n", "side.txt"));
          }
          const head = (req.body as { variables: { head: string } }).variables.head;
          if (!heads.includes(head)) heads.push(head);
          if (heads.indexOf(head) >= options.failRounds) return client.request(req);
          const body = fakeMergeReadiness(head);
          body.data.repository.object.statusCheckRollup.contexts.nodes = [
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
          return { status: 200, body };
        },
      },
    }),
    launch(input) {
      if (input.role === "reviewer") reviewerLaunches += 1;
      if (
        (input.purpose === "implement" || input.purpose === "fix") &&
        ++launches === 1 &&
        options.rateLimitFirstLaunch
      )
        throw new LinearRateLimitError(0, {} as never);
      sequence += 1;
      const scriptPath = path.join(layout.root, `ci-rounds-${sequence}.json`);
      const resultPath =
        input.purpose === "implement" || input.purpose === "fix"
          ? path.join(layout.root, `ci-rounds-result-${sequence}.json`)
          : "";
      if (input.purpose === "implement" || input.purpose === "fix") {
        implementRuns += 1;
        prompts.push(input.prompt);
        implementResults.push(resultPath);
      }
      const steps: FakeScript["steps"] =
        input.purpose === "implement" || input.purpose === "fix"
          ? (options.implement?.(implementRuns, input.worktree, {
              merged: github.merged.length,
              reviews: reviewerLaunches,
              prompt: input.prompt,
              pulls: github.opened.length,
            }) ?? [writeOk(input.worktree, `ok-${implementRuns}\n`), { type: "end" }])
          : input.purpose === "classify"
            ? [
                {
                  type: "update",
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    content: {
                      type: "text",
                      text: options.classification ?? JSON.stringify({ mode: "code" }),
                    },
                  },
                },
                { type: "end" },
              ]
            : options.findings && input.purpose === "review"
              ? reviewReporting(options.findings(++reviews))
              : emptyReview().steps;
      writeFileSync(
        scriptPath,
        JSON.stringify({
          model: input.role === "reviewer" ? "test-codex-model" : "test-claude-model",
          steps,
        }),
      );
      return {
        command: process.execPath,
        args: [fakeAgent, resultPath, scriptPath],
        env: process.env,
      };
    },
  });
  let answered = false;
  try {
    await acknowledgeNewSession(tracker, linearEvent("created", null, null, "ci-rounds"), (event) =>
      orchestrator.onLinearEvent(event),
    );
    const filed = options.filed;
    if (filed) {
      const item = (await listWorkItems(db)).find((row) => row.linearIdentifier === "ENG-94")!;
      await db.run((q) =>
        recordItemFiledIssueSteps(q, {
          ...{ ...filed, itemId: item.id, linearIssueId: `lin-${filed.identifier}` },
          ...{ runId: "run", filedAt: Date.now() },
        }),
      );
    }
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      const state = (await stateOf(db, "ENG-94")) ?? "";
      if (["merged", "failed"].includes(state)) break;
      if (
        options.stopOnceManualMergePinned &&
        (await listWorkItems(db)).some(({ manualMergeOnly }) => manualMergeOnly)
      )
        break;
      if (state === "awaiting_input" && (await findOpenQuestion(db, "ses_1"))) {
        while ((await outbox.tick()).length > 0) await outbox.idle();
        if (options.answer === undefined || answered) break;
        answered = true;
        await orchestrator.onLinearEvent(
          linearEvent("prompted", options.answer, null, "ci-rounds"),
        );
      }
      if ((await tickWithRestarts(jobs, orchestrator, db)) === null) await Bun.sleep(25);
    }
    while ((await outbox.tick()).length > 0) await outbox.idle();
    return {
      state: await stateOf(db, "ENG-94"),
      manualMergeOnly: (await listWorkItems(db)).some(({ manualMergeOnly }) => manualMergeOnly),
      linearCalls,
      implementRuns,
      reviewerLaunches,
      lines: (await queuedSummary()).filter((body) => body.startsWith("CI: ")),
      bodies: tracker.progress.map((update) => update.body),
      activities: tracker.progress.map(({ kind, body }) => ({ kind, body })),
      live: tracker.progress.flatMap((update) =>
        update.ephemeral && update.action ? [update.action] : [],
      ),
      questions: tracker.questions.map((question) => question.body),
      prompts,
      pullBodies: github.opened.map((pull) => pull.body),
      closeouts: implementResults.map((file) => {
        try {
          return (
            (JSON.parse(readFileSync(file, "utf8")) as { closeouts?: string[] }).closeouts ?? []
          );
        } catch {
          return [];
        }
      }),
      merged: github.merged.length,
      resumes: (await listJobs(db))
        .filter((job) => job.queue === JOB_KIND.resume)
        .map((job) => job.payload),
      snapshots: (
        await db.run((q) =>
          q.all(
            q.orm
              .select({ snapshot: q.t.runProfile.snapshot })
              .from(q.t.runProfile)
              .innerJoin(q.t.run, eq(q.t.run.id, q.t.runProfile.runId))
              .orderBy(q.t.run.createdAt, q.t.run.id),
          ),
        )
      ).map((row) => row.snapshot as Record<string, unknown>),
      detail: await debug(layout, db),
    };
  } finally {
    await orchestrator.shutdown().catch(() => undefined);
    await close();
    await layout.cleanup();
  }
}

export async function runRebaseConflict(
  mode: "clean" | "linear",
  githubInstallation?: FakeGitHubIntegration,
  merging?: { toml: string; labels?: string[] },
): Promise<{
  state: string | null;
  reviews: number;
  reviewsBeforeUpdate: number;
  mergedOnMovedMain: boolean;
  movedMain: string;
  thoughts: string[];
  summaries: string[];
  prompts: string[];
  requeuedBases: (string | null)[];
  merged: number;
  rounds: string[];
  linearRequest?: { jobs: { reason?: string; handoff?: string }[]; upstreamMain: string };
  detail: string;
}> {
  const layout = await repoLayout("paws-e2e-");
  const identifier = mode === "clean" ? "ENG-73" : "ENG-74";
  const tracker = createFakeTracker([
    {
      linearIssueId: `rebase-${mode}`,
      identifier,
      title: "Rebase onto main",
      description: null,
      subIssues: [],
    },
  ]);
  if (merging !== undefined) {
    useMemorySettings(layout.pawsRoot, merging.toml);
    if (merging.labels)
      tracker.mergeContexts.set(`rebase-${mode}`, { projectId: null, labels: merging.labels });
  }
  const { db, close } = await tempStore();
  const queuedSummary = await queuedSummaries(db);
  const jobs = new JobLoop(db, systemClock);
  const outbox = new OutboxDispatcher(db, systemClock);
  const github = createFakeGitHub();
  const implementResults: string[] = [];
  let sequence = 0;
  let implementTurns = 0;
  let reviews = 0;
  const orchestrator = attachOrchestrator({
    store: db,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    tracker,
    repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare }],
    publicationGitExec: checksOnPush(db),
    githubForRepository: () => ({
      appId: "1",
      installationId: "2",
      privateKeyPem: PRIVATE_KEY,
      client: githubClient(layout.bare, github),
    }),
    ...(githubInstallation ? { githubInstallation } : {}),
    launch(input) {
      sequence += 1;
      const scriptPath = path.join(layout.root, `rebase-${mode}-${sequence}.json`);
      const resultPath =
        input.purpose === "implement"
          ? path.join(layout.root, `rebase-${mode}-result-${sequence}.json`)
          : "";
      if (resultPath) implementResults.push(resultPath);
      let steps: FakeScript["steps"];
      if (input.purpose === "review" || input.purpose === "prepare") steps = emptyReview().steps;
      else if (mode === "linear" && implementTurns > 0) steps = rebaseOntoMainSteps();
      else steps = [writeOk(input.worktree, `agent-${implementTurns}\n`), { type: "end" }];
      if (input.purpose === "implement") implementTurns += 1;
      if (input.purpose === "review") reviews += 1;
      writeFileSync(
        scriptPath,
        JSON.stringify({
          model: input.role === "reviewer" ? "test-codex-model" : "test-claude-model",
          steps,
        }),
      );
      return {
        command: process.execPath,
        args: [fakeAgent, resultPath, scriptPath],
        env: process.env,
      };
    },
  });
  try {
    await orchestrator.onLinearEvent(linearEvent("created", null, null, `rebase-${mode}`));
    await tickWithRestarts(jobs, orchestrator, db);
    expect(await stateOf(db, identifier), await debug(layout, db)).toBe("merge_queue");
    const reviewsBeforeUpdate = reviews;
    if (mode === "clean") await commitOnMain(layout.bare, "side\n", "side.txt");
    else await commitOnMain(layout.bare, "from-main\n");
    const movedMain = (
      await exec("git", ["--git-dir", layout.bare, "rev-parse", "main"])
    ).stdout.trim();
    let linearRequest:
      | { jobs: { reason?: string; handoff?: string }[]; upstreamMain: string }
      | undefined;
    if (mode === "linear") {
      // The pull request is open, and Linear's review page sends "Fix merge conflicts".
      await enqueueOutboxOnce(db, {
        target: "linear",
        op: "activity",
        orderingKey: "ses_1",
        delivery: "ordered",
        idempotencyKey: `pull-request-ready:${(await listWorkItems(db)).find((item) => item.linearIdentifier === identifier)!.id}:${await getLinearSessionGeneration(db, "ses_1")}`,
        payload: { sessionId: "ses_1", kind: "response", body: "Opened pull request #1." },
      });
      while ((await outbox.tick()).length > 0) await outbox.idle();
      await orchestrator.onLinearEvent(
        linearEvent("prompted", "Fix merge conflicts", null, `rebase-${mode}`),
      );
      linearRequest = {
        jobs: (await listJobs(db))
          .filter((job) => job.queue === JOB_KIND.resume && job.status === "pending")
          .map((job) => {
            const payload = job.payload as { reason?: string; handoff?: string };
            return { reason: payload.reason, handoff: payload.handoff };
          }),
        upstreamMain: (
          await exec("git", [
            "-C",
            worktreePath(layout.pawsRoot, await taskPath(db, identifier)),
            "rev-parse",
            "refs/paws/upstream-main",
          ])
        ).stdout.trim(),
      };
    }
    const requeuedBases: (string | null)[] = [];
    const settle = async () => {
      let idle = 0;
      for (let turn = 0; turn < 40;) {
        const state = await stateOf(db, identifier);
        if (state === "merged" || state === "failed") break;
        const job = await tickWithRestarts(jobs, orchestrator, db);
        const next = await stateOf(db, identifier);
        if (state !== "merge_queue" && next === "merge_queue")
          requeuedBases.push(await checkpointBaseOf(db, identifier));
        if (job !== null) turn += 1;
        if (job !== null || next !== state) idle = 0;
        else if (idle++ < 2400) await Bun.sleep(25);
        else break;
      }
    };
    await settle();
    while ((await outbox.tick()).length > 0) await outbox.idle();
    const prompts: string[] = [];
    for (const file of implementResults) {
      if (!existsSync(file)) continue;
      prompts.push(
        JSON.stringify((JSON.parse(await readFile(file, "utf8")) as FakeResult).prompts ?? []),
      );
    }
    return {
      state: await stateOf(db, identifier),
      reviews,
      reviewsBeforeUpdate,
      mergedOnMovedMain:
        github.merged.length === 1 &&
        (await isAncestor(layout.bare, movedMain, github.merged[0]!.expectedHeadSha)),
      movedMain,
      thoughts: tracker.progress.map((update) => update.body),
      summaries: await queuedSummary(),
      prompts,
      requeuedBases,
      merged: github.merged.length,
      rounds: (await listCloseoutRounds(db)).map((round) => round.head),
      ...(linearRequest ? { linearRequest } : {}),
      detail: await debug(layout, db),
    };
  } finally {
    await orchestrator.shutdown().catch(() => undefined);
    await close();
    await layout.cleanup();
  }
}

export function rebaseOntoMainSteps(): FakeScript["steps"] {
  return [
    {
      type: "terminal",
      command: "sh",
      args: [
        "-c",
        [
          "export GIT_EDITOR=true",
          "export GIT_SEQUENCE_EDITOR=true",
          "onto=origin/main",
          "if git rev-parse --verify --quiet refs/paws/upstream-main >/dev/null 2>&1; then",
          "onto=refs/paws/upstream-main",
          "fi",
          'git_c() { git -c user.email=paws-test@example.com -c user.name=Paws -c commit.gpgsign=false -c core.editor=true "$@"; }',
          'if ! git_c rebase "$onto"; then',
          "printf 'ok\\n' > ok.txt",
          "git add ok.txt",
          "git_c rebase --continue",
          "fi",
        ].join("\n"),
      ],
    },
    { type: "end", stopReason: "end_turn" },
  ];
}

export async function withGitIdentity<T>(run: () => Promise<T>): Promise<T> {
  const identity = {
    GIT_AUTHOR_NAME: "Paws Test",
    GIT_AUTHOR_EMAIL: "paws-test@example.invalid",
    GIT_COMMITTER_NAME: "Paws Test",
    GIT_COMMITTER_EMAIL: "paws-test@example.invalid",
  };
  const previous = Object.fromEntries(Object.keys(identity).map((key) => [key, process.env[key]]));
  Object.assign(process.env, identity);
  try {
    return await run();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

export async function isAncestor(bare: string, ancestor: string, head: string): Promise<boolean> {
  return exec("git", ["--git-dir", bare, "merge-base", "--is-ancestor", ancestor, head]).then(
    () => true,
    () => false,
  );
}

export async function commitOnMain(bare: string, content: string, file = "ok.txt"): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), "paws-main-"));
  try {
    await exec("git", ["clone", bare, dir]);
    await gitIdentity(dir);
    await writeFile(path.join(dir, file), content);
    await exec("git", ["-C", dir, "add", file]);
    await exec("git", ["-C", dir, "commit", "-m", "main moves"]);
    await exec("git", ["-C", dir, "push", "origin", "HEAD:main"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export const EXPORT_P1: Finding = {
  severity: "P1",
  location: "src/export.ts",
  explanation: "export drops every row",
  evidence: "the seeded test fails until the fix lands",
};

export function demoScript(input: {
  purpose: string;
  itemId: string;
  worktree: string;
  prompt: string;
}): FakeScript {
  if (input.purpose === "review") {
    const unfixed = !existsSync(path.join(input.worktree, "fixed.txt"));
    return /^ENG-2(-|$)/.test(input.itemId) && unfixed
      ? { steps: reviewReporting([EXPORT_P1]) }
      : emptyReview();
  }
  if (input.purpose === "fix") {
    return {
      steps: [
        { type: "fs_write", path: path.join(input.worktree, "fixed.txt"), content: "fixed\n" },
        writeOk(input.worktree),
        { type: "end", stopReason: "end_turn" },
      ],
    };
  }
  if (/^ENG-4(-|$)/.test(input.itemId)) {
    if (input.prompt.includes("Handoff from the previous session.")) {
      return {
        steps: [
          {
            type: "fs_write",
            path: path.join(input.worktree, "archived.txt"),
            content: "yes\n",
          },
          { type: "end", stopReason: "end_turn" },
        ],
      };
    }
    return {
      steps: [
        {
          type: "ask_team",
          question: "Include archived rows?",
          options: ["yes", "no"],
        },
        { type: "end", stopReason: "end_turn" },
      ],
    };
  }
  return {
    steps: [
      {
        type: "fs_write",
        path: path.join(input.worktree, `${input.itemId}.txt`),
        content: "done\n",
      },
      { type: "end", stopReason: "end_turn" },
    ],
  };
}

export function scriptFor(input: {
  purpose: string;
  itemId: string;
  worktree: string;
  prompt: string;
}): FakeScript {
  if (input.purpose === "classify")
    return {
      steps: [
        {
          type: "update",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: '{"mode":"code"}' },
          },
        },
        { type: "end" },
      ],
    };
  if (input.purpose === "review") return emptyReview();
  if (input.purpose === "fix") {
    return {
      steps: [writeOk(input.worktree, "header\n"), { type: "end", stopReason: "end_turn" }],
    };
  }
  if (sourceIdentifier(input.itemId) === "ENG-2") {
    if (input.prompt.includes("Handoff from the previous session.")) {
      return {
        steps: [
          {
            type: "update",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "write-export",
              title: "Write export",
            },
          },
          {
            type: "fs_write",
            path: path.join(input.worktree, "export.txt"),
            content: "archived=yes\n",
          },
          writeOk(input.worktree),
          {
            type: "update",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Wrote the export." },
            },
          },
          { type: "end", stopReason: "end_turn" },
        ],
      };
    }
    return {
      steps: [
        {
          type: "update",
          update: {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Need a product decision." },
          },
        },
        {
          type: "ask_team",
          question: "Include archived rows?",
          options: ["yes", "no"],
        },
        { type: "end", stopReason: "end_turn" },
      ],
    };
  }
  return {
    steps: [
      {
        type: "update",
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Adding the header." },
        },
      },
      {
        type: "update",
        update: { sessionUpdate: "tool_call", toolCallId: "write-header", title: "Write header" },
      },
      {
        type: "fs_write",
        path: path.join(input.worktree, "header.txt"),
        content: "column\n",
      },
      {
        type: "update",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Header is in." },
        },
      },
      { type: "end", stopReason: "end_turn" },
    ],
  };
}

export function linearEvent(
  action: "created" | "prompted",
  body: string | null,
  signal: string | null,
  issueId: string | null = null,
): AcceptedLinearEvent {
  return {
    dedupeKey: `${action}:${issueId ?? body ?? signal ?? "x"}`,
    deliveryId: null,
    source: "webhook",
    action,
    sessionId: "ses_1",
    issueId,
    activityId: action === "prompted" ? "act-1" : null,
    actorId: action === "prompted" ? "human-1" : null,
    body,
    signal,
    updatedAtMs: Date.now(),
    payload: "{}",
  };
}

export function reviewReporting(findings: Finding[]): FakeScript["steps"] {
  return [
    {
      type: "update",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: JSON.stringify(findings) },
      },
    },
    { type: "end", stopReason: "end_turn" },
  ];
}

export const CLOSEOUT_POLICY_WITHOUT_REVIEW = `specVersion: "0.1"
retry:
  maxFailedAttemptsPerItem: 3
  scope: task
items:
  - id: test
    kind: command
    gate: beforePR
    exec: ${FAST_CHECK_EXEC}
    timeoutSeconds: 60
`;

export const write = (db: Db, query: (q: Q) => PromiseLike<unknown>) =>
  db.run((q) => q.exec(query(q)));

export const pendingJobs = (q: Q, queue: string) =>
  and(eq(q.t.job.queue, queue), eq(q.t.job.status, "pending"));

export const wakeJobs = (db: Db, queue: string) =>
  write(db, (q) => q.orm.update(q.t.job).set({ runAt: 0 }).where(pendingJobs(q, queue)));

export const setState = (db: Db, id: string, state: string) =>
  write(db, (q) => q.orm.update(q.t.workItem).set({ state }).where(eq(q.t.workItem.id, id)));

export const cancelPendingJobs = (db: Db) =>
  write(db, (q) =>
    q.orm.update(q.t.job).set({ status: "cancelled" }).where(eq(q.t.job.status, "pending")),
  );

const reopenableStores: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const release of reopenableStores.splice(0)) await release();
});

export async function reopenable(_layout: { pawsRoot: string }) {
  const { db, close } = await tempStore();
  reopenableStores.push(close);
  return async () => ({
    store: db,
    async close() {},
  });
}

export const summaryTable = pgTable("queued_summary", {
  id: serial().primaryKey(),
  summary: textColumn(),
});

export async function queuedSummaries(db: Db): Promise<() => Promise<string[]>> {
  for (const statement of [
    sql`CREATE TABLE queued_summary (id serial PRIMARY KEY, summary text)`,
    sql`CREATE FUNCTION queue_summary() RETURNS trigger AS $$ BEGIN
      IF NEW.op = 'linear.session.summary' THEN
        INSERT INTO queued_summary (summary) VALUES (NEW.payload->>'summary');
      END IF; RETURN NEW; END $$ LANGUAGE plpgsql`,
    sql`CREATE TRIGGER queue_summary AFTER INSERT OR UPDATE OF payload ON outbox
      FOR EACH ROW EXECUTE FUNCTION queue_summary()`,
  ])
    await write(db, (q) => q.orm.execute(statement));
  return async () =>
    (await db.run((q) => q.all(q.orm.select().from(summaryTable).orderBy(summaryTable.id)))).map(
      (row) => row.summary ?? "",
    );
}

export async function itemOf(db: Db, identifier: string) {
  return (await listWorkItems(db)).find((entry) => entry.linearIdentifier === identifier);
}

export async function checkpointBaseOf(db: Db, identifier: string): Promise<string | null> {
  return (await itemOf(db, identifier))?.checkpoint?.baseSha ?? null;
}

export async function settled(db: Db, identifier: string): Promise<boolean> {
  return ["merged", "failed"].includes((await stateOf(db, identifier)) ?? "");
}

export async function delegationMerged(db: Db): Promise<boolean> {
  const items = await listWorkItems(db);
  return items.length > 0 && items.every((item) => item.state === "merged");
}

export async function branchOf(db: Db, identifier: string): Promise<string> {
  return (await itemOf(db, identifier))?.branchName ?? "";
}

export async function debug(layout: { pawsRoot: string }, db: Db): Promise<string> {
  try {
    const jobs = (await listJobs(db)).map(
      (job) => `${job.queue}:${job.status}:${job.lastError ?? ""}`,
    );
    const items = (await listWorkItems(db))
      .sort((a, b) => a.position - b.position)
      .map((item) => ({ linear_identifier: item.linearIdentifier, state: item.state }));
    return JSON.stringify({ paws: layout.pawsRoot, items, jobs });
  } catch {
    return "db closed";
  }
}

export function sourceIdentifier(taskId: string): string {
  return taskId.replace(/-[0-9A-Z]{26}$/, "");
}

export async function taskPath(db: Db, identifier: string): Promise<string> {
  const item = await itemOf(db, identifier);
  if (!item) throw new Error("Fixture task missing");
  return itemPathId(item);
}

export const PRE_EXISTING_P1: Finding = {
  severity: "P1",
  location: "README.md:1",
  explanation: "The readme names the wrong demo.\nIt predates this change.",
  evidence: "README.md line 1",
};

export const BELOW_FAIL_ON_P2: Finding = {
  severity: "P2",
  location: "ok.txt:1",
  explanation: "Ask @octocat, see [link](https://evil.example) and <b>bold</b> #12",
  evidence: "ok.txt line 1",
};

export function toolCall(
  kind: string,
  file: string,
  delayMs?: number,
): FakeScript["steps"][number] {
  return {
    type: "update",
    update: {
      sessionUpdate: "tool_call",
      toolCallId: `${kind}-${file}-${delayMs ?? 0}`,
      title: "private-title",
      kind,
      locations: [{ path: `/home/x/work/repo/${file}` }],
      rawInput: { command: "private-input" },
    },
    ...(delayMs ? { delayMs } : {}),
  };
}

export const LIVE_LINE_MS = 1_500;

export const SUGGESTED_P2: Finding = {
  severity: "P2",
  location: "ok.txt:1",
  explanation: "The token refresh swaps the resource stored on an existing grant.",
  evidence: "ok.txt line 1",
};

export const SECOND_P2: Finding = {
  severity: "P2",
  location: "ok.txt:2",
  explanation: "The path rewrite can replace a valid metadata location.",
  evidence: "ok.txt line 2",
};

export const OWN_TURN = "version: 1\nmerge:\n  suggested_findings: own_turn\n";

export function finalMessage(text: string): FakeScript["steps"][number] {
  return {
    type: "update",
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
  };
}

export function idOf(prompt: string, location: string): string {
  const match = new RegExp(`(F[0-9a-f]{6})\\. P2 ${location.replace(".", "\\.")} `).exec(prompt);
  if (!match) throw new Error(`no suggestion for ${location} in:\n${prompt}`);
  return match[1]!;
}

export const CHANGED_LINE_P1: Finding = {
  severity: "P1",
  location: "ok.txt:1",
  explanation: "unchecked grant: the refresh keeps a revoked grant alive.",
  evidence: "ok.txt line 1",
};

export const lines = (count: number) =>
  Array.from({ length: count }, (_, index) => `layer ${index}`).join("\n") + "\n";
