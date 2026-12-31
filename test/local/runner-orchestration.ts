import assert from "node:assert/strict";
import { and, eq, isNull } from "drizzle-orm";
import { existsSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { runAgent, type RunAgentOptions } from "../../src/acp";
import { JOB_KIND, systemClock, FakeClock } from "../../src/core";
import {
  JobLoop,
  getJob,
  setIssueVmRunnerSteps,
  latestItemIssueVmSteps,
  beginImplementRun,
  OutboxDispatcher,
  getRun,
  enqueueJob,
  listJobs,
  listRuns,
  applyWorkItemEvent,
  completeMergedItem,
  recordConfirmedRemoteMerge,
  insertRun,
  setCurrentRun,
  getWorkItem,
  listWorkItems,
  markRun,
  recoverOnStartup,
  saveCheckpoint,
  getRunProfileSteps,
  saveRunProfileSteps,
} from "../../src/db";
import {
  createIssueVmSweep,
  createFakeIssueVmDriver,
  recordIssueVmSteps,
  markIssueVmAwakeSteps,
} from "../../src/issue-vm";
import { findOpenQuestion } from "../../src/questions";
import {
  fakeMergeReadiness,
  fakePull,
  fakeRequiredChecks,
} from "../../packages/plugin-github/src/github";
import { itemPathId } from "../../src/loop";
import { cloneRunnerPg, tickWithRestartsPg } from "../e2e-harness";
import { useFixtureAgents } from "../fixture-agents";
import { tempStore } from "../pglite";
import { seed } from "../pglite-fixtures";
import { forGitHub } from "../github-repository";
import { saveSchedulingContext } from "../scheduling-context";
import {
  askedQuestions,
  attachTestWork,
  postedTexts,
  startTestWork,
  TEST_STARTER,
  TEST_WORKSPACE,
  testIssue,
} from "../start-work";
import { checksOf } from "../closeout-runner";

export const RUNNER_ORCHESTRATION_SCENARIOS = [
  "success",
  "error",
  "cancelled",
  "runner-wait",
  "runner-replacement",
  "reassigned",
  "stale",
  "merge",
  "unavailable",
  "crashed-implementation",
  "crashed-review",
  "start-lease",
  "resume-lease",
  "reverify-lease",
  "rebase",
  "rebase-failing",
  "rebase-unreachable",
  "rebase-empty-report",
  "rebase-missing-check",
] as const;

async function createRunnerRepository(root: string) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const source = join(root, "source");
  const origin = join(root, "origin.git");
  async function git(args: string[]) {
    const child = Bun.spawn(["/usr/bin/git", ...args], {
      env: {
        PATH: "/usr/bin:/bin",
        HOME: root,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    assert.equal(code, 0, err);
    return out.trim();
  }
  await git(["init", "-b", "main", source]);
  mkdirSync(join(source, ".agents/skills/review"), { recursive: true });
  writeFileSync(join(source, "README.md"), "Fixture\n");
  writeFileSync(
    join(source, ".agents/skills/review/SKILL.md"),
    "Review the candidate and return findings.\n",
  );
  writeFileSync(
    join(source, ".agents/closeout.yaml"),
    JSON.stringify({
      specVersion: "0.1",
      setup: [{ id: "prepare", exec: ["/forbidden-local-check", "setup"], timeoutSeconds: 5 }],
      items: [
        {
          id: "check",
          kind: "command",
          gate: "beforePR",
          exec: ["/forbidden-local-check", "check"],
          timeoutSeconds: 5,
        },
        {
          id: "review",
          kind: "review",
          gate: "beforePR",
          skill: ".agents/skills/review/SKILL.md",
          independence: { differentSession: true, differentModel: true },
          failOn: "P1",
        },
      ],
    }),
  );
  await git(["-C", source, "add", "."]);
  await git(["-C", source, "commit", "-m", "Fixture policy"]);
  await git(["clone", "--bare", source, origin]);
  return { source, origin, git };
}

/* Why: The first Closeout ends its job while its checks run, and goes on in a run of its own. */
const FIRST_CLOSEOUT = 1;

export async function probeRunnerOrchestration(
  root: string,
  observe: (name: string, passed: boolean, value: unknown) => void,
  mergeDependencyYield = false,
  scenarios: readonly string[] = RUNNER_ORCHESTRATION_SCENARIOS,
) {
  for (const scenario of mergeDependencyYield ? ["merge"] : scenarios) {
    const unavailable = scenario === "unavailable";
    const rebase = scenario.startsWith("rebase");
    const merging = scenario === "merge" || rebase;
    const directory = join(root, scenario);
    const { source, origin, git } = await createRunnerRepository(directory);
    const home = join(directory, "paws");
    mkdirSync(home, { mode: 0o700 });
    const { db, close } = await tempStore();
    const repository = { owner: "acme", repo: "fixture", remoteUrl: origin };
    const leaseScenario = scenario.endsWith("-lease");
    const initialLease = scenario === "start-lease" || scenario === "resume-lease";
    const replaceVm = scenario === "runner-replacement";
    const runnerWait = scenario === "runner-wait" || replaceVm;
    const clock =
      leaseScenario || mergeDependencyYield || runnerWait ? new FakeClock(Date.now()) : systemClock;
    const jobs = new JobLoop(db, clock, leaseScenario ? { leaseMs: 300 } : {});
    const outbox = new OutboxDispatcher(db, systemClock);
    const calls: {
      role: string;
      prepare: boolean;
      checks: boolean;
      reverifying: boolean;
      prompt: string;
      networkGit: boolean;
      mainSha?: string;
    }[] = [];
    const checkedHeads: string[] = [];
    let implementationCount = 0;
    let sessionId = "";
    let blockerId = "";
    let reverifying = false;
    let originalRunId = "";
    let originalProfile: unknown = null;
    const storedProfile = (runId: string) => db.run((q) => getRunProfileSteps(q, runId));
    let reviewRunId = "";
    let replacementRunId = "";
    let reclaimedJobId = 0;
    let replacementTick: Promise<unknown> | undefined;
    let releaseReplacement: (() => void) | undefined;
    let leaseAborted = false;
    async function reclaim(signal: AbortSignal | undefined) {
      assert(signal);
      const first = (await listWorkItems(db))[0]?.id;
      const owned = (await listJobs(db)).find(
        (job) => job.status === "running" && (job.payload as { itemId?: string }).itemId === first,
      )!;
      assert(owned);
      const other = new JobLoop(db, clock, { leaseMs: 300 });
      let entered!: () => void;
      const started = new Promise<void>((r) => (entered = r));
      const blocked = new Promise<void>((r) => (releaseReplacement = r));
      other.register(owned.queue, async () => {
        const item = (await listWorkItems(db))[0]!;
        replacementRunId = (
          await insertRun(db, {
            itemId: item.id,
            kind: initialLease ? "implement" : "review",
            status: "active",
            now: clock.now(),
          })
        ).id;
        await setCurrentRun(db, item.id, replacementRunId);
        entered();
        await blocked;
      });
      assert(clock instanceof FakeClock);
      clock.advance(30001);
      replacementTick = other.tick();
      if (owned.queue === JOB_KIND.start) {
        assert.equal(await replacementTick, null);
        await seed(db, (q) =>
          q.orm
            .update(q.t.job)
            .set({ lockedBy: "replacement:claim" })
            .where(eq(q.t.job.id, owned.id)),
        );
        replacementRunId = (await listWorkItems(db))[0]!.currentRunId!;
      } else {
        await Promise.race([
          started,
          Bun.sleep(10_000).then(() => {
            throw new Error("Replacement could not claim job");
          }),
        ]);
        assert.notEqual((await getJob(db, owned.id))?.lockedBy, owned.lockedBy);
      }
      reclaimedJobId = owned.id;
      await Promise.race([
        new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener("abort", () => resolve(), { once: true });
        }),
        Bun.sleep(10_000).then(() => {
          throw new Error("Lease loss did not abort selected transport");
        }),
      ]);
      leaseAborted = signal.aborted;
      assert(leaseAborted);
    }
    const waitReason = replaceVm
      ? "Waiting: the issue VM's runner is paused."
      : "Waiting: runner goldbox is paused. Resume it on the Runners page.";
    const vm = (itemId: string) => db.run((q) => latestItemIssueVmSteps(q, itemId));
    const attachVm = (itemId: string, runnerId: string) =>
      db.transaction(function* (q) {
        const now = clock.now();
        const id = yield* recordIssueVmSteps(q, {
          itemId,
          workspaceId: TEST_WORKSPACE,
          memberUserId: TEST_STARTER,
          provider: "boat",
          spec: { vcpus: 2, memoryGb: 4, diskGb: null, packages: [] },
          now,
        });
        yield* setIssueVmRunnerSteps(q, { id, runnerId });
        yield* markIssueVmAwakeSteps(q, { id, now });
      });
    let runnerResumed = false;
    let runnerWatch: Promise<void> | undefined;
    async function pauseTaskRunner(runId: string) {
      const now = clock.now();
      await seed(
        db,
        (q) =>
          q.orm.insert(q.t.runner).values({
            id: "runner-1",
            workspaceId: TEST_WORKSPACE,
            ownerUserId: TEST_STARTER,
            name: "goldbox",
            status: "paused",
            createdAt: now,
            lastSeenAt: now,
          }),
        (q) =>
          q.orm.insert(q.t.runnerWork).values({
            runId,
            runnerId: "runner-1",
            workspaceId: TEST_WORKSPACE,
            generation: 1,
            runnerFence: 0,
            commandId: `cmd-${runId}`,
            leaseUntil: now + 600_000,
            lastSequence: 0,
            ...(replaceVm ? { endedAt: now, teardownConfirmedAt: now } : {}),
          }),
      );
    }
    let parked: { resolve(): void; reject(error: unknown): void } | undefined;
    let onPark: (() => void) | undefined;
    let watchFailed: { error: unknown } | undefined;
    function runnerWaitSleep(ms: number) {
      if (watchFailed) return Promise.reject(watchFailed.error);
      if (runnerResumed) return Promise.resolve();
      assert(clock instanceof FakeClock);
      clock.advance(ms);
      return new Promise<void>((resolve, reject) => {
        parked = { resolve, reject };
        onPark?.();
        onPark = undefined;
      });
    }
    async function poll() {
      if (!parked) await new Promise<void>((resolve) => (onPark = resolve));
    }
    function release() {
      const current = parked!;
      parked = undefined;
      current.resolve();
    }
    async function until(label: string, check: () => boolean | Promise<boolean>) {
      for (let polls = 0; polls < 1_000; polls++) {
        await poll();
        if (await check()) return;
        release();
      }
      throw new Error(`The runner wait polled 1000 times before ${label}`);
    }
    const closeoutSteps = (itemId: string, running: boolean) =>
      db.run((q) =>
        q.all(
          q.orm
            .select({
              id: q.t.closeoutStep.stepId,
              attempt: q.t.closeoutStep.attempt,
              detail: q.t.closeoutStep.detail,
            })
            .from(q.t.closeoutStep)
            .innerJoin(
              q.t.closeoutProgress,
              eq(q.t.closeoutProgress.id, q.t.closeoutStep.progressId),
            )
            .where(
              and(
                eq(q.t.closeoutProgress.itemId, itemId),
                running ? eq(q.t.closeoutStep.state, "running") : undefined,
              ),
            ),
        ),
      );
    async function watchRunnerWait(itemId: string) {
      const waiting = () => closeoutSteps(itemId, true);
      const thoughts = async () =>
        (await postedTexts(db)).filter(({ body }) => body === waitReason).length;
      await until("the waiting step shows its reason", async () =>
        (await waiting()).some((step) => step.detail === waitReason),
      );
      assert.equal(
        calls.filter((call) => call.checks).length,
        0,
        "no checks are sent to a paused runner",
      );
      await until("the team is asked about the unavailable runner", async () =>
        Boolean(await findOpenQuestion(db, sessionId)),
      );
      const question = (await findOpenQuestion(db, sessionId))!;
      if (replaceVm) {
        const head = (await getWorkItem(db, itemId))?.checkpoint?.wipCommit;
        assert(head);
        assert(question.body.includes(head.slice(0, 8)), question.body);
        assert.deepEqual(question.options, ["Retry in a new VM", "Keep waiting"]);
        assert.equal(await orchestrator.answerQuestion("Retry in a new VM", sessionId), "answered");
        assert.equal((await vm(itemId))?.state, "deleting");
        release();
        return;
      }
      assert(question.body.includes("Runner goldbox has been unavailable"), question.body);
      assert.deepEqual(question.options, ["Keep waiting"]);
      assert((await askedQuestions(db)).some(({ id }) => id === question.id));
      assert.equal(await orchestrator.answerQuestion("Keep waiting", sessionId), "answered");
      await until("the answer is recorded", async () => !(await findOpenQuestion(db, sessionId)));
      assert.equal((await getWorkItem(db, itemId))?.state, "verifying");
      await until("the next unanswered reminder", async () =>
        Boolean(await findOpenQuestion(db, sessionId)),
      );
      const held = await waiting();
      assert(held.some((step) => step.detail === waitReason && step.attempt <= 1));
      assert.equal(calls.filter((call) => call.checks).length, 0);
      assert.equal(await thoughts(), 1, "one thought for the wait");
      runnerResumed = true;
      await seed(db, (q) =>
        q.orm
          .update(q.t.runner)
          .set({ status: "active", lastSeenAt: clock.now() })
          .where(eq(q.t.runner.id, "runner-1")),
      );
      release();
      observe("Closeout waits for a paused runner and asks after the wait limit", true, {
        steps: held,
        question: question.body,
      });
    }
    let changed = false;
    let laterDispatches = 0;
    let pull = { title: "", body: "", head: "", base: "main" };
    const tipOf = (branch: string) =>
      git(["--git-dir", origin, "rev-parse", "--verify", `refs/heads/${branch}`])
        .then((out) => out.trim())
        .catch(() => null);
    const pullJson = async () => {
      const { head: branch, ...text } = pull;
      const sha = (await tipOf(branch)) ?? "0".repeat(40);
      return {
        ...fakePull({ repository: "acme/fixture", number: 1, branch, sha, ...text }),
        mergeable: true,
      };
    };
    const crashed = scenario.startsWith("crashed-");
    const mergeSettings = '[merge]\nmain_moved = "closeout"\n';
    const settings = useFixtureAgents(home, {}, { text: mergeSettings });
    const orchestrator = attachTestWork({
      store: db,
      clock,
      jobs,
      outbox,
      pawsRoot: home,
      home,
      repositories: [repository],
      issues: [testIssue("ENG-42", { title: "Write output" })],
      ...(scenario === "success"
        ? {
            repositoryToken: async () => "fixture",
          }
        : {}),
      ...(mergeDependencyYield ? { scheduling: async () => ({}) } : {}),
      ...(runnerWait
        ? { runnerWait: { pollMs: 20, askAfterMs: 300, sleep: runnerWaitSleep } }
        : {}),
      ...(merging
        ? {
            githubForRepository: forGitHub(() => ({
              appId: "",
              installationId: "",
              privateKeyPem: "",
              tokenProvider: {
                mode: "token" as const,
                tokenFor: async () => "fixture-github-token",
              },
              client: {
                async request(request: { method: string; path: string; body?: unknown }) {
                  if (request.path === "/graphql") {
                    const { query, variables } = request.body as {
                      query: string;
                      variables: { head: string };
                    };
                    if (query.includes("query MergeQueueExists"))
                      return { status: 200, body: { data: { repository: { mergeQueue: null } } } };
                    const main = (await tipOf("main")) ?? undefined;
                    return { status: 200, body: fakeMergeReadiness(variables.head, main) };
                  }
                  const required = fakeRequiredChecks(request);
                  if (required) return required;
                  if (request.path.endsWith("/pulls") || request.path.endsWith("/pulls/1"))
                    pull = { ...pull, ...(request.body as Partial<typeof pull>) };
                  if (request.method === "POST" && request.path.endsWith("/pulls"))
                    return { status: 201, body: await pullJson() };
                  if (request.path.endsWith("/pulls/1"))
                    return { status: 200, body: await pullJson() };
                  if (request.method === "GET" && request.path.includes("/pulls?"))
                    return { status: 200, body: pull.head ? [await pullJson()] : [] };
                  if (request.method === "POST" && request.path.endsWith("/labels"))
                    return { status: 201, body: { name: "paws" } };
                  const branch = /\/git\/ref\/heads\/(main|paws\/.+)$/.exec(request.path)?.[1];
                  if (request.method === "GET" && branch) {
                    const sha = await tipOf(branch);
                    return sha
                      ? { status: 200, body: { object: { type: "commit", sha } } }
                      : { status: 404, body: { message: "Not Found" } };
                  }
                  const range = /\/compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})\?/.exec(
                    request.path,
                  );
                  if (request.method === "GET" && range) {
                    const base = await git(["-C", origin, "merge-base", range[1]!, range[2]!]);
                    return { status: 200, body: { merge_base_commit: { sha: base } } };
                  }
                  if (request.method === "PUT" && request.path.endsWith("/merge")) {
                    const { sha } = request.body as { sha: string };
                    await git(["-C", source, "fetch", origin, sha]);
                    await git(["-C", source, "merge", "--squash", sha]);
                    await git(["-C", source, "commit", "-m", "Fixture merge"]);
                    await git(["-C", source, "push", origin, "HEAD:main"]);
                    return {
                      status: 200,
                      body: { merged: true, sha: await git(["-C", source, "rev-parse", "HEAD"]) },
                    };
                  }
                  if (request.path.includes("/check-runs?"))
                    return { status: 200, body: { total_count: 0, check_runs: [] } };
                  if (request.path.endsWith("/protection/required_status_checks"))
                    return { status: 404, body: { message: "Branch not protected" } };
                  throw new Error(
                    `Unexpected fixture GitHub request ${request.method} ${request.path}`,
                  );
                },
              },
            })),
          }
        : {}),
      launch() {
        return { command: "/forbidden-local-agent", args: [] };
      },
      remoteExecution: {
        agentForSession() {
          throw new Error("This fixture does not request a routing helper");
        },
        agentForItem(itemId) {
          return cloneRunnerPg(
            { owner: "acme", repo: "fixture" },
            async (options: RunAgentOptions) => {
              const reviewing = options.role === "reviewer" && !options.prepareOnly;
              if (reviewing) {
                assert.deepEqual([...(options.checkoutExclusions ?? [])], []);
                assert.match(options.reviewCommand?.base ?? "", /^[a-f0-9]{40}$/);
                assert.equal(options.readOnly, true);
                assert(!options.prompt.includes("Reply with a JSON array of findings"));
              }
              if (reverifying) laterDispatches++;
              const item = (await getWorkItem(db, itemId))!;
              const checks = checksOf(options) !== undefined;
              if (!checks) assert.equal((await getRun(db, item.currentRunId!))?.status, "active");
              assert.notEqual(options.closeoutChecks, "policy");
              assert.notEqual(options.closeoutChecks, "rulecheck");
              calls.push({
                role: options.role,
                prepare: !!options.prepareOnly,
                checks,
                reverifying,
                prompt: options.prompt,
                networkGit: !!options.networkGit,
                mainSha: options.mainSha,
              });
              if (unavailable) throw new Error("fixture remote transport unavailable");
              if (checks) {
                assert.equal(options.role, "implementer");
                if (runnerWait) assert(runnerResumed, "checks wait until the runner resumes");
                if (scenario === "rebase-unreachable" && reverifying)
                  throw new Error("fixture runner is offline");
                const head = await git(["-C", options.worktreePath, "rev-parse", "HEAD"]);
                checkedHeads.push(head);
                const result = {
                  role: options.role,
                  stopReason: "end_turn" as const,
                  timedOut: false,
                  cancelled: false,
                  authRequired: false,
                  agentExited: true,
                };
                if (scenario === "rebase-empty-report" && reverifying)
                  return {
                    ...result,
                    closeoutReport: JSON.stringify({
                      required: [],
                      pending: [],
                      blocked: null,
                      bypassed: false,
                    }),
                  };
                const failing =
                  !reverifying ||
                  (scenario === "rebase-failing" &&
                    calls.filter((call) => call.checks && call.reverifying).length === 1);
                const missing = reverifying && scenario === "rebase-missing-check";
                return {
                  ...result,
                  closeoutReport: JSON.stringify({
                    required: ["prepare", "check"].map((id) => ({
                      id,
                      kind: id === "prepare" ? "setup" : "command",
                      status:
                        missing && id === "check"
                          ? "missing"
                          : failing && id === "check"
                            ? "failed"
                            : "passed",
                      ...(missing && id === "check"
                        ? {}
                        : {
                            result: {
                              argv: [
                                "/forbidden-local-check",
                                id === "prepare" ? "setup" : "check",
                              ],
                              head,
                              exitCode: failing && id === "check" ? 1 : 0,
                              timedOut: false,
                              durationMs: 42,
                              timeoutSeconds: 5,
                              stdout:
                                failing && id === "check"
                                  ? `RUNNER_CHECK_FAILED on ${head}\n`
                                  : `runner ${id} output\n`,
                              stderr: "",
                              truncated: false,
                            },
                          }),
                    })),
                    pending: missing ? ["check"] : [],
                    blocked: null,
                    bypassed: false,
                  }),
                };
              }
              if (initialLease && !options.prepareOnly && options.role === "implementer")
                await reclaim(options.signal);
              if (
                scenario === "success" &&
                !options.prepareOnly &&
                options.role === "implementer" &&
                implementationCount === 0
              ) {
                const baseSha = await git(["-C", options.worktreePath, "rev-parse", "HEAD"]);
                const checkpoint = { phase: "running" as const, baseSha, wipCommit: baseSha };
                await saveCheckpoint(db, item.id, checkpoint);
                assert(options.networkGit);
                await options.networkGit(["-C", options.worktreePath, "fetch", origin, baseSha]);
                await setCurrentRun(db, item.id, null);
                try {
                  await assert.rejects(
                    options.networkGit(["-C", options.worktreePath, "fetch", origin, baseSha]),
                    /obsolete task/,
                  );
                } finally {
                  await setCurrentRun(db, item.id, item.currentRunId);
                }
                observe(
                  "candidate import fetches for the current run and refuses a superseded one",
                  true,
                  {
                    itemId,
                    currentRunId: item.currentRunId,
                    baseSha,
                    supersededRunRejected: true,
                  },
                );
              }
              const script = join(home, `agent-${calls.length}.json`);
              const reviewer = options.role === "reviewer";
              const answer = mergeDependencyYield && itemId === blockerId;
              if (!reviewer && !options.prepareOnly) implementationCount++;
              if (runnerWait && !reviewer && !options.prepareOnly && implementationCount === 1) {
                await pauseTaskRunner(item.currentRunId!);
                if (replaceVm) await attachVm(item.id, "runner-1");
                runnerWatch = watchRunnerWait(item.id).catch((error: unknown) => {
                  watchFailed = { error };
                  parked?.reject(error);
                  throw error;
                });
              }
              if (reverifying && reviewing) {
                assert.equal(item.state, "verifying");
                assert.notEqual(item.currentRunId, originalRunId);
                assert.equal((await getRun(db, item.currentRunId!))?.kind, "recheck");
                reviewRunId = item.currentRunId!;
                if (implementationCount === 2)
                  assert.deepEqual(await storedProfile(reviewRunId), originalProfile);
                if (scenario === "reverify-lease") await reclaim(options.signal);
                if (scenario === "error")
                  throw new Error("fixture remote verification unavailable");
                if (!changed) {
                  changed = true;
                  if (scenario === "cancelled") await applyWorkItemEvent(db, item.id, "cancel");
                  if (scenario === "reassigned") {
                    const replacement = await insertRun(db, {
                      itemId: item.id,
                      kind: "review",
                      status: "active",
                      now: clock.now(),
                    });
                    await setCurrentRun(db, item.id, replacement.id);
                  }
                  if (scenario === "stale") {
                    const snapshot = (await storedProfile(reviewRunId)) as {
                      candidate: { model: string };
                    };
                    snapshot.candidate.model = "unexpected-candidate";
                    await seed(db, (q) =>
                      q.orm
                        .update(q.t.runProfile)
                        .set({ snapshot })
                        .where(eq(q.t.runProfile.runId, reviewRunId)),
                    );
                  }
                }
              }
              writeFileSync(
                script,
                JSON.stringify({
                  sessionId: `session-${calls.length}`,
                  model: reviewer ? "fixture-review-model" : "fixture-implement-model",
                  steps: reviewer
                    ? [
                        {
                          type: "update",
                          update: {
                            sessionUpdate: "agent_message_chunk",
                            content: { type: "text", text: JSON.stringify({ findings: [] }) },
                          },
                        },
                        { type: "end" },
                      ]
                    : answer
                      ? [
                          {
                            type: "update",
                            update: {
                              sessionUpdate: "agent_message_chunk",
                              content: { type: "text", text: "Blocker delivered remotely." },
                            },
                          },
                          { type: "end" },
                        ]
                      : [
                          {
                            type: "fs_write",
                            path: join(options.worktreePath, "result.txt"),
                            content:
                              implementationCount === 1
                                ? `${scenario} initial\n`
                                : `${scenario} fix ${implementationCount}\n`,
                          },
                          {
                            type: "update",
                            update: {
                              sessionUpdate: "agent_message_chunk",
                              content: { type: "text", text: "PUBLIC_REMOTE_RESPONSE" },
                            },
                          },
                          { type: "end" },
                        ],
                }),
              );
              const result = await runAgent({
                ...options,
                command: process.execPath,
                args: [join(import.meta.dir, "../../src/acp/testing/fake-agent.ts"), "", script],
                env: { PATH: process.env.PATH!, HOME: home },
              });
              if (reviewer || options.prepareOnly) return result;
              return {
                ...result,
                closeoutReport: JSON.stringify(
                  implementationCount > 1
                    ? {
                        required: ["prepare", "check"].map((id) => ({
                          id,
                          status: "passed",
                          result: {
                            argv: ["/forbidden-local-check", id === "prepare" ? "setup" : "check"],
                            head: result.checkpoint?.sha ?? "",
                            exitCode: 0,
                            timedOut: false,
                            durationMs: 42,
                            timeoutSeconds: 5,
                            stdout: `remote ${id} output\n`,
                            stderr: "",
                            truncated: false,
                          },
                        })),
                        pending: [],
                        blocked: null,
                        bypassed: false,
                      }
                    : { required: ["check"], pending: ["check"], blocked: null, bypassed: false },
                ),
              };
            },
            db,
          );
        },
      },
    });
    try {
      const { id: startedId } = await orchestrator.startIssue();
      sessionId = (await getWorkItem(db, startedId))!.sessionId;
      if (mergeDependencyYield)
        await saveSchedulingContext(db, {
          itemId: startedId,
          projectId: "project",
          paths: ["src/shared"],
        });
      if (scenario === "resume-lease") {
        const pending = (await listWorkItems(db))[0]!;
        const baseSha = await git(["-C", source, "rev-parse", "HEAD"]);
        const checkpoint = { phase: "running" as const, baseSha };
        await beginImplementRun(db, pending.id, clock.now(), checkpoint, "claude");
        await applyWorkItemEvent(db, pending.id, "lease_expired");
        await enqueueJob(db, {
          queue: JOB_KIND.resume,
          payload: { itemId: pending.id },
          priority: -100,
          now: clock.now(),
        });
      }
      await jobs.tick();
      if (runnerWait) await runnerWatch;
      if (replaceVm) {
        assert(clock instanceof FakeClock);
        const waiting = (await getWorkItem(db, startedId))!;
        const head = waiting.checkpoint?.wipCommit;
        assert(head);
        const pending = (await listJobs(db)).filter((job) => job.status === "pending");
        assert.equal(waiting.state, "verifying");
        assert.equal(await findOpenQuestion(db, sessionId), null);
        const retry = pending.find((j) => j.queue === JOB_KIND.reverify);
        assert(retry, JSON.stringify(pending));
        await createIssueVmSweep(db, {
          drivers: { boat: createFakeIssueVmDriver() },
          now: () => clock.now(),
        })();
        assert.equal((await vm(startedId))?.state, "deleted");
        await seed(db, (q) =>
          q.orm.insert(q.t.runner).values({
            id: "runner-2",
            workspaceId: TEST_WORKSPACE,
            ownerUserId: TEST_STARTER,
            name: "Replacement",
            status: "active",
            createdAt: clock.now(),
            lastSeenAt: clock.now(),
          }),
        );
        await attachVm(startedId, "runner-2");
        clock.advance(Math.max(0, retry.runAt - clock.now()));
        originalRunId = waiting.currentRunId!;
        runnerResumed = true;
        reverifying = true;
        assert.equal((await jobs.tick([retry.queue]))?.id, retry.id);
        assert.deepEqual(checkedHeads, [head]);
        assert.equal((await vm(startedId))?.runnerId, "runner-2");
        assert.equal((await getWorkItem(db, startedId))?.state, "merge_queue");
        assert.equal(await findOpenQuestion(db, sessionId), null);
        observe("Closeout checks the saved commit again after VM replacement", true, { head });
        continue;
      }
      if (runnerWait)
        await seed(db, (q) =>
          q.orm
            .update(q.t.runnerWork)
            .set({ endedAt: clock.now(), teardownConfirmedAt: clock.now() })
            .where(isNull(q.t.runnerWork.endedAt)),
        );
      if (!initialLease && (await listWorkItems(db))[0]?.state === "queued") {
        await orchestrator.reconcileExecution();
        await jobs.tick([JOB_KIND.resume]);
      }
      const item = (await listWorkItems(db))[0]!;
      if (initialLease) {
        assert.equal(item.state, "running");
        assert.equal(item.currentRunId, replacementRunId);
        assert.equal((await getRun(db, replacementRunId))?.status, "active");
        assert.equal((await getJob(db, reclaimedJobId))?.status, "running");
        assert(leaseAborted);
        observe(
          "selected initial transport aborts on lease loss without ending current run: " + scenario,
          true,
          {
            state: item.state,
            replacementRunId,
            job: await getJob(db, reclaimedJobId),
            leaseAborted,
          },
        );
        continue;
      }
      if (unavailable) {
        assert.equal(item.state, "awaiting_input", JSON.stringify(item));
        assert.equal(calls.length, 1);
      } else {
        assert.equal(
          item.state,
          "merge_queue",
          JSON.stringify({ item, question: await findOpenQuestion(db, sessionId) }),
        );
        assert.equal(implementationCount, 2);
        assert(calls.filter((call) => call.prepare).length === 2);
        assert(calls.some((call) => call.role === "reviewer" && !call.prepare));
        const [implementation, fix] = calls.filter(
          (call) => call.role === "implementer" && !call.prepare && !call.checks,
        );
        assert(implementation && fix);
        assert(fix.prompt.includes("PUBLIC_REMOTE_RESPONSE"));
        assert(fix.prompt.includes("Write output"));
        assert.equal(calls.filter((call) => call.checks).length, 1);
        assert(fix.prompt.includes(`RUNNER_CHECK_FAILED on ${checkedHeads[0]}`), fix.prompt);
        assert.equal(fix.networkGit, implementation.networkGit);
      }
      assert.equal((await getRun(db, item.currentRunId!))?.status, "ended");
      assert.equal(existsSync(join(home, "local-agent")), false);
      if (runnerWait) {
        await runnerWatch;
        assert.equal(await findOpenQuestion(db, sessionId), null);
        const steps = await closeoutSteps(item.id, false);
        assert(steps.every((step) => step.detail !== waitReason));
        observe("resuming the runner continues Closeout without using an attempt", true, {
          state: item.state,
          checks: calls.filter((call) => call.checks).length,
        });
        continue;
      }
      if (!unavailable) {
        originalRunId = item.currentRunId!;
        originalProfile = await storedProfile(originalRunId);
        let foreignRunId = originalRunId;
        if (crashed) {
          if (scenario === "crashed-review") {
            foreignRunId = (
              await insertRun(db, {
                itemId: item.id,
                kind: "review",
                status: "active",
                now: clock.now(),
              })
            ).id;
            await db.run((q) =>
              saveRunProfileSteps(q, foreignRunId, originalProfile as object, clock.now()),
            );
            await setCurrentRun(db, item.id, foreignRunId);
          } else await markRun(db, originalRunId, "active", Date.now());
          assert.deepEqual(await recoverOnStartup(db), [{ type: "reverify" }]);
          assert.equal((await getWorkItem(db, item.id))?.state, "verifying");
          assert.equal((await getRun(db, foreignRunId))?.status, "active");
        }
        if (mergeDependencyYield) {
          blockerId = (
            await startTestWork(db, testIssue("ENG-43", { title: "New blocker" }), [repository])
          ).id;
          await saveSchedulingContext(db, {
            itemId: blockerId,
            projectId: "project",
            paths: ["src/shared"],
          });
          await seed(db, (q) =>
            q.orm.insert(q.t.workDependency).values({
              blockerKind: "item",
              blockerRef: blockerId,
              blockedKind: "item",
              blockedRef: item.id,
            }),
          );
          const deferred = await jobs.tick();
          assert.equal(deferred?.queue, JOB_KIND.merge);
          assert.equal((await getWorkItem(db, item.id))?.state, "merge_queue");
          assert.equal((await getWorkItem(db, blockerId))?.state, "queued");
          observe("A verified merge waits when work that it needs is still open", true, {
            job: deferred?.id,
          });
          await orchestrator.reconcileExecution();
          const dispatched = calls.length;
          const blocker = await jobs.tick();
          assert(blocker);
          assert.equal((blocker.payload as { itemId: string }).itemId, blockerId);
          assert(calls.length > dispatched);
          observe(
            "The blocker shares the footprint of the waiting merge and runs through the selected remote port",
            true,
            { job: blocker.id, state: (await getWorkItem(db, blockerId))?.state },
          );
          // Why: The merge only needs its blocker merged. How a change merges has its own scenarios.
          await seed(
            db,
            (q) =>
              q.orm
                .update(q.t.workItem)
                .set({ state: "merge_queue" })
                .where(eq(q.t.workItem.id, blockerId)),
            (q) =>
              q.orm
                .update(q.t.job)
                .set({ status: "cancelled" })
                .where(and(eq(q.t.job.status, "pending"), eq(q.t.job.queue, JOB_KIND.resume))),
          );
          await recordConfirmedRemoteMerge(db, {
            itemId: blockerId,
            repositoryOwner: "acme",
            repositoryName: "fixture",
            pullNumber: 2,
            pullUrl: null,
            mergeSha: "abc",
            confirmedAt: clock.now(),
          });
          await completeMergedItem(db, { itemId: blockerId, now: clock.now() });
          assert(clock instanceof FakeClock);
          clock.advance(30001);
        }
        /* Why: Reverify ownership scenarios require a fresh review rather than reuse of the
         * accepted head.
         */
        rmSync(join(home, "closeout", "evidence", itemPathId(item)), {
          recursive: true,
          force: true,
        });
        reverifying = true;
        const accepted = item.checkpoint?.wipCommit;
        let movedMain = "";
        if (rebase) {
          writeFileSync(join(source, "other.txt"), `Another task merged before ${scenario}\n`);
          await git(["-C", source, "add", "other.txt"]);
          await git(["-C", source, "commit", "-m", "Another task"]);
          await git(["-C", source, "push", origin, "HEAD:main"]);
          movedMain = await git(["-C", source, "rev-parse", "HEAD"]);
        }
        const reverifyId = merging
          ? (await listJobs(db)).find(
              (job) => job.queue === JOB_KIND.merge && job.status === "pending",
            )!.id
          : await enqueueJob(db, {
              queue: JOB_KIND.reverify,
              priority: -100,
              payload: { itemId: item.id },
              now: clock.now(),
            });
        assert.equal((await tickWithRestartsPg(jobs, orchestrator, db))?.id, reverifyId);
        if (rebase) {
          assert.equal((await getWorkItem(db, item.id))?.state, "verifying");
          assert.equal(
            calls.filter((call) => call.checks && call.reverifying).length,
            0,
            "the merge job ran Closeout",
          );
          for (let idle = 0, turns = 0; turns < 40 && idle < 400;) {
            const state = (await getWorkItem(db, item.id))?.state;
            if (state === "merged" || state === "awaiting_input" || state === "failed") break;
            if (await tickWithRestartsPg(jobs, orchestrator, db)) {
              turns++;
              idle = 0;
            } else {
              idle++;
              await Bun.sleep(25);
            }
          }
        }
        const verified = (await getWorkItem(db, item.id))!;
        if (rebase) {
          const reverifyChecks = calls.filter((call) => call.checks && call.reverifying);
          const question = await findOpenQuestion(db, sessionId);
          const rebased = checkedHeads.at(-1);
          if (scenario === "rebase-unreachable" || scenario === "rebase-empty-report") {
            assert.equal(verified.state, "awaiting_input");
            assert.equal(reverifyChecks.length, 1);
            assert.equal(reviewRunId, "");
            assert(question);
            assert(question.body.includes("The Closeout checks could not run on the runner"));
            assert(
              question.body.includes(
                scenario === "rebase-unreachable"
                  ? "fixture runner is offline"
                  : "the runner's Closeout listed no checks",
              ),
              question.body,
            );
            assert(!question.body.includes("Checks you can bypass"), question.body);
            assert(!question.body.includes("output is missing"), question.body);
          } else if (scenario === "rebase-missing-check") {
            assert.equal(verified.state, "awaiting_input");
            assert.equal(reverifyChecks.length, 1);
            assert(question);
            assert(question.body.includes("no result for check (it never started)"), question.body);
          } else {
            assert.equal(verified.state, "merged", question?.body ?? "no question");
            assert.equal(question, null);
            assert(rebased && rebased !== accepted);
            await git(["-C", source, "merge-base", "--is-ancestor", movedMain, rebased]);
            assert.equal(reverifyChecks.length, 1);
            assert.equal(reverifyChecks.at(-1)!.mainSha, movedMain);
            assert.notEqual(reviewRunId, "");
            if (scenario === "rebase-failing") {
              const fixes = calls.filter(
                (call) =>
                  call.reverifying && call.role === "implementer" && !call.checks && !call.prepare,
              );
              assert.equal(fixes.length, 1);
              assert(fixes[0]!.prompt.includes(`RUNNER_CHECK_FAILED on ${rebased}`));
              assert.equal(implementationCount, 3);
            } else assert.equal(implementationCount, 2);
          }
          observe(`remote rebase before merge runs the checks on the runner: ${scenario}`, true, {
            accepted,
            rebased,
            state: verified.state,
            checks: reverifyChecks.length,
          });
        } else if (scenario === "merge") {
          assert.equal(verified.state, "merged");
          assert.equal(reviewRunId, "");
          assert.equal(laterDispatches, 0);
          assert.equal((await listJobs(db)).find((job) => job.id === reverifyId)?.status, "done");
          assert.equal(
            (await listJobs(db)).filter(
              (job) =>
                job.queue === JOB_KIND.reverify &&
                (job.status === "pending" || job.status === "running"),
            ).length,
            0,
          );
          assert.equal((await listRuns(db, item.id)).length, 1 + FIRST_CLOSEOUT);
          if (mergeDependencyYield) {
            observe(
              "The original merge completes a verified local squash merge once its blocker is done",
              true,
              {
                state: verified.state,
                head: await git(["--git-dir", origin, "rev-parse", "main"]),
              },
            );
          }
          observe(
            "the merge lane squashes the accepted head without running Closeout again",
            true,
            {
              state: verified.state,
              accepted,
              jobStatus: (await listJobs(db)).find((job) => job.id === reverifyId)?.status,
            },
          );
        } else if (scenario === "reverify-lease") {
          assert(leaseAborted);
          assert.equal(verified.currentRunId, replacementRunId);
          assert.equal(verified.state, "verifying");
          assert.equal((await getRun(db, replacementRunId))?.status, "active");
          assert.equal((await getRun(db, reviewRunId))?.status, "ended");
          assert.equal((await getJob(db, reclaimedJobId))?.status, "running");
          observe(
            "selected verification transport aborts on job reclaim without accepting stale result: " +
              scenario,
            true,
            {
              state: verified.state,
              replacementRunId,
              reviewRunId,
              job: await getJob(db, reclaimedJobId),
              leaseAborted,
            },
          );
        } else if (crashed) {
          assert(laterDispatches > 0);
          assert.notEqual(reviewRunId, "");
          assert.equal(verified.currentRunId, reviewRunId);
          assert.equal(verified.state, "merge_queue");
          assert.equal((await getRun(db, foreignRunId))?.status, "lost");
          assert.equal((await getRun(db, reviewRunId))?.status, "ended");
          assert.equal((await getRun(db, reviewRunId))?.kind, "recheck");
          assert.deepEqual(await storedProfile(reviewRunId), originalProfile);
          assert.equal(
            (await listRuns(db, item.id)).length,
            (scenario === "crashed-review" ? 3 : 2) + FIRST_CLOSEOUT,
          );
          assert.equal((await listJobs(db)).find((job) => job.id === reverifyId)?.status, "done");
          observe(
            "orphaned active lifetime is closed and reverified after startup recovery: " + scenario,
            true,
            {
              foreignRunId,
              state: verified.state,
              status: (await getRun(db, foreignRunId))?.status,
              laterDispatches,
            },
          );
        } else {
          assert.notEqual(reviewRunId, "");
          assert.equal((await getRun(db, reviewRunId))?.status, "ended");
          assert.equal((await getRun(db, originalRunId))?.status, "ended");
          if (scenario === "success") {
            assert.equal(
              (await listJobs(db)).find((job) => job.id === reverifyId)?.status,
              "done",
              JSON.stringify((await listJobs(db)).find((job) => job.id === reverifyId)),
            );
            assert.equal(verified.state, "merge_queue");
            assert(laterDispatches > 0);
            assert.deepEqual(await storedProfile(reviewRunId), originalProfile);
          } else if (scenario === "error") assert.equal(verified.state, "awaiting_input");
          else if (scenario === "cancelled") assert.equal(verified.state, "cancelled");
          else {
            assert.equal(verified.state, "verifying");
            if (scenario === "reassigned") {
              assert.notEqual(verified.currentRunId, reviewRunId);
              assert.equal((await getRun(db, verified.currentRunId!))?.status, "active");
            }
          }
          assert.equal(
            (await listRuns(db, item.id)).length,
            (scenario === "reassigned" ? 3 : 2) + FIRST_CLOSEOUT,
          );
          observe(
            `later remote reverify preserves candidate and owns only its lifetime: ${scenario}`,
            true,
            {
              originalRunId,
              reviewRunId,
              currentRunId: verified.currentRunId,
              state: verified.state,
              jobStatus: (await listJobs(db)).find((job) => job.id === reverifyId)?.status,
              laterDispatches,
            },
          );
        }
      }
      observe(
        unavailable
          ? "unavailable remote preparation blocks without local fallback"
          : "orchestration routes preparation, implementation, fixes and reviews through the selected port and accepts command checks from the session report",
        true,
        {
          state: item.state,
          agentCalls: calls.map(({ role, prepare }) => ({ role, prepare })),
          transport: "recording port with real scripted ACP, Git and PGlite",
        },
      );
    } finally {
      releaseReplacement?.();
      await replacementTick;
      await orchestrator.shutdown();
      settings.release();
      await close();
    }
  }
}
