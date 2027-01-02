import {
  attachTestWork,
  postedTexts,
  seedTestWorkspace,
  TEST_STARTER,
  TEST_WORKSPACE,
  type TestIssue,
} from "./start-work";
import { boundResultSubmissions } from "./bound-runner-account";
import { boundHeartbeat } from "./bound-runner-account";
import { boundPlacementAccounts } from "./bound-runner-account";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { and, count, eq, gt, isNotNull, isNull, sql } from "drizzle-orm";
import { mirrorPath, providerFor, type RunAgentOptions, type RunAgentResult } from "../src/acp";
import { useGitReader } from "../src/closeout-spec";
import { FakeClock, JOB_KIND, systemClock, TurnAway } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  getWorkItem,
  heartbeatInstance,
  INSTANCE_DEAD_MS,
  listJobs,
  listRuns,
  listWorkItems,
  releaseRunnerReservationSteps,
  reserveRunnerSlot,
  resumeUsagePauseNow,
  saveRunProfileSteps,
  enqueueJob,
  recoverOnStartup,
  type Q,
} from "../src/db";
import { boundGitHubHost } from "../packages/plugin-github/src/host";
import { BranchMovedError, createFakeRepositoryAccess, createRepositoryReader } from "../src/git";
import type { GitHubClient } from "../packages/plugin-github/src/github";
import {
  createRemoteAgentRunner,
  publishBundleHandler,
  type PublishReceipt,
} from "../src/runner-backend";
import { createRunBundles, PUBLISH_BUNDLE_JOB } from "../src/runner-bundles";
import { createFakeRunFileObjects } from "../src/run-files";
import { createRunnerControl } from "../src/runner-control";
import { createRunnerHealth } from "../src/runner-health";
import { createRunnerPlacement } from "../src/runner-placement";
import {
  RUNNER_LEASE_GRACE_MS,
  type RunnerCommand,
  type RunnerPreparation,
} from "../src/runner-protocol";
import { createRunnerResults } from "../src/runner-results";
import { createRunnerWork, RUNNER_LIVE_GRACE_MS } from "../src/runner-work";
import { CHECKPOINT_COMMIT_MESSAGE } from "../src/runner-worker";
import { restoredCheckpointNote } from "../src/runner-backend";
import { workspaceId } from "../src/workspace";
import { localGitRemotes } from "./local-git-remote";
import { tempStore } from "./pglite";
import { advanceRunnerFixtureInstance, runnerFixtureInstance } from "./runner-instance-fixture";
import { offerFixtureModels } from "./pglite-fixtures";
import { waitFor } from "./wait-for";
import { seedRun } from "./runner-rows";
import { forGitHub } from "./github-repository";

type Fault =
  | "fenced"
  | "outage"
  | "busy"
  | "unpaired"
  | "usage-limit"
  | "api-error"
  | "preparation-usage-limit"
  | "service-503"
  | "restarted"
  | "restarted-again"
  | "silent-live"
  | "silent-preparing"
  | "preparation-failure"
  | "silent-preparation-expired"
  | "silent-unconfirmed"
  | "silent-hung"
  | "silent-hung-checkpoint"
  | "silent-hung-always"
  | "deadline"
  | "sealed"
  | "sealed-deadline"
  | "sealed-refused"
  | "sealed-restart"
  | "sealed-ack-lost"
  | "sealed-outage"
  | "sealed-late-result"
  | "checkpoint-bundle";

const RUN_LOST = "The runner lost this run after it restarted; continuing from the branch.";
const SILENT_RUN_MS = 300;
const HUNG_RUN_MS = 900;
const RUN_HUNG = "The agent sent nothing for ";
const GITHUB_URL = "https://github.com/acme/fixture.git";
const REPOSITORY = { owner: "acme", repo: "fixture", remoteUrl: GITHUB_URL };
const readLocally = localGitRemotes();
test.each([
  ["no runner", "unpaired", "No available runner can access this task's repository", 1],
] as const)(
  "%s escapes failover, defers the task, and reaches Closeout once the runner is back",
  async (_label, fault, message, attempts) => {
    const result = await runRemoteFault(fault);
    expect(result.state, result.detail).toBe("merge_queue");
    expect(result.errors, result.detail).toEqual([]);
    expect(result.deferredState, result.detail).toBe("recovering");
    expect(result.retries, result.detail).toEqual([1]);
    expect(result.faultedAttempts, result.detail).toBe(attempts);
    expect(
      result.thoughts.some(
        (body) => body.includes(message) && /Paws tries again in \d+ s\.$/.test(body),
      ),
      result.detail,
    ).toBe(true);
    expect(result.runs, result.detail).toEqual(["implement:lost", "implement:ended"]);
  },
  60_000,
);

test("a run whose runner restarted without it is lost on the next heartbeat and the task resumes", async () => {
  const result = await runRemoteFault("restarted");
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.errors, result.detail).toEqual([]);
  expect(result.retries, result.detail).toEqual([]);
  expect(result.faultedAttempts, result.detail).toBe(1);
  expect(result.lostBeforeLease, result.detail).toBe(true);
  expect(
    result.thoughts.filter((body) => body.includes(RUN_LOST)),
    result.detail,
  ).toEqual([RUN_LOST]);
  expect(result.runs, result.detail).toEqual(["implement:ended"]);
}, 60_000);

test("a runner lost after sealing its candidate gets it published once with no second turn, with default mirrors", async () => {
  const result = await runRemoteFault("sealed");
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.errors, result.detail).toEqual([]);
  expect(result.faultedAttempts, result.detail).toBe(1);
  expect(result.pushes, result.detail).toBe(1);
  expect(result.turns, result.detail).toBe(1);
  expect(result.thoughts, result.detail).not.toContain(RUN_LOST);
  expect(result.runs, result.detail).toEqual(["implement:ended"]);
}, 60_000);

test("a worker that stops after scheduling publication hands the turn to another worker, which attaches with the runner offline", async () => {
  const result = await runRemoteFault("sealed-restart");
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.errors, result.detail).toEqual([]);
  expect(result.takeOvers, result.detail).toBe(1);
  expect(result.issueVmChecks, result.detail).toBe(0);
  expect(result.pushes, result.detail).toBe(1);
  expect(result.turns, result.detail).toBe(1);
  expect(result.results, result.detail).toBe(1);
  expect(result.thoughts, result.detail).not.toContain(RUN_LOST);
  expect(result.runs, result.detail).toEqual(["implement:ended"]);
}, 60_000);

test("a late result from the lost runner is fenced and the recovered publication stands", async () => {
  const result = await runRemoteFault("sealed-late-result");
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.errors, result.detail).toEqual([]);
  expect(result.lateResult, result.detail).toMatch(/^(refused|duplicate)/);
  expect(result.resultShas, result.detail).toEqual([result.candidateSha]);
  expect(result.branchUpdates, result.detail).toBe(1);
  expect(result.turns, result.detail).toBe(1);
  expect(result.thoughts, result.detail).not.toContain(RUN_LOST);
}, 60_000);

test("a runner lost after a checkpoint whose hidden ref is gone restarts from its stored bundle", async () => {
  const result = await runRemoteFault("checkpoint-bundle");
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.checkpointSha, result.detail).toMatch(/^[a-f0-9]{40}$/);
  expect(result.restoredFromBundle, result.detail).toEqual({
    sha: result.checkpointSha!,
    expected: null,
  });
  expect(result.recovered?.restore, result.detail).toBe(result.checkpointSha!);
  expect(result.recovered?.prompt, result.detail).toContain(
    restoredCheckpointNote(result.checkpointSha!),
  );
}, 60_000);

const PREPARATION_ERROR = "git fetch for acme/fixture: fatal: repository not found";
const preparationEvent = (preparation: RunnerPreparation, text: string) => ({
  type: "progress" as const,
  notice: true as const,
  preparation,
  text,
});

test("a failed preparation shows the actual git error without calling the agent hung", async () => {
  const result = await runRemoteFault("preparation-failure");
  expect(result.actions.join(" "), result.detail).toContain(PREPARATION_ERROR);
  expect(result.thoughts.join(" "), result.detail).not.toContain(RUN_HUNG);
  expect(result.hangs, result.detail).toBe(0);
}, 60_000);

test.each(["silent-preparing", "silent-preparation-expired"] as const)(
  "%s keeps preparation separate from the agent's silence budget",
  async (fault) => {
    const result = await runRemoteFault(fault);
    expect(result.state, result.detail).toBe("merge_queue");
    expect(result.hangs, result.detail).toBe(0);
    expect(result.actions.join(" "), result.detail).toContain("Preparing the repository");
    expect(result.actions.join(" "), result.detail).toContain("Temporary network issue");
    expect(result.thoughts.join(" "), result.detail).not.toContain(RUN_HUNG);
    expect(
      result.thoughts.some((text) => text.includes("did not finish")),
      result.detail,
    ).toBe(fault === "silent-preparation-expired");
  },
  60_000,
);

test("a silent run that the runner still confirms is stopped as hung after the hung bound", async () => {
  const result = await runRemoteFault("silent-hung");
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.errors, result.detail).toEqual([]);
  expect(result.retries, result.detail).toEqual([]);
  expect(result.faultedAttempts, result.detail).toBe(1);
  expect(result.hungStopped, result.detail).toBe(true);
  expect(
    result.thoughts.filter((body) => body.startsWith(RUN_HUNG)),
    result.detail,
  ).toHaveLength(1);
  expect(
    result.thoughts.some((body) => body.includes(RUN_LOST)),
    result.detail,
  ).toBe(false);
  expect(result.runs, result.detail).toEqual(["implement:ended"]);
}, 60_000);

test("a runner that is unreachable for longer than its lease keeps its run and reaches Closeout", async () => {
  const result = await runRemoteFault("outage");
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.errors, result.detail).toEqual([]);
  expect(result.retries, result.detail).toEqual([]);
  expect(result.faultedAttempts, result.detail).toBe(1);
  expect(result.runs, result.detail).toEqual(["implement:ended"]);
}, 60_000);

test("a usage limit is waited out inside failover and the task reaches Closeout after the reset", async () => {
  const result = await runRemoteFault("usage-limit");
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.errors, result.detail).toEqual([]);
  expect(result.retries, result.detail).toEqual([]);
  expect(result.faultedAttempts, result.detail).toBe(1);
  expect(result.runs, result.detail).toEqual(["implement:ended"]);
  expect(
    result.actions.some((body) => body.includes("usage limit is reached")),
    result.detail,
  ).toBe(true);
}, 60_000);

const FAULT_BUDGET_MS = 45_000;

type HandoffProbe = {
  beforePush: () => Promise<void>;
  watch: (ms: number, due: () => void) => () => void;
  report: (line: string) => void;
};

test.each([44_999, 45_000])(
  "a pending worker handoff reports the blocked publication at its deadline (%i ms)",
  async (elapsed) => {
    const clock = new FakeClock();
    const lines: string[] = [];
    const reached = Promise.withResolvers<true>();
    const release = Promise.withResolvers<void>();
    let alarm: { at: number; due: () => void } | undefined;
    const running = runRemoteFault("sealed-restart", {
      beforePush: () => {
        reached.resolve(true);
        return release.promise;
      },
      watch: (ms, due) => {
        alarm = { at: clock.now() + ms, due };
        return () => {
          alarm = undefined;
        };
      },
      report: (line) => lines.push(line),
    });
    const blocked = await Promise.race([reached.promise, running]);
    clock.advance(elapsed);
    if (alarm && clock.now() >= alarm.at) alarm.due();
    const snapshot = [...lines];
    release.resolve();
    const result = await running;
    expect(blocked).toBe(true);
    expect(lines).toEqual(snapshot);
    const pending =
      "F48 deadline foreground=tick helper=before-push last=attached takeovers=1 pushes=1 updates=0";
    expect(snapshot).toEqual(elapsed < 45_000 ? [] : [pending]);
    expect(alarm).toBeUndefined();
    expect(result).toMatchObject({
      state: "merge_queue",
      turns: 1,
      pushes: 1,
      branchUpdates: 1,
      results: 1,
      issueVmChecks: 0,
    });
  },
  60_000,
);

async function runRemoteFault(fault: Fault, probe?: HandoffProbe) {
  const root = mkdtempSync(join(tmpdir(), "paws-runner-faults-"));
  const source = join(root, "source");
  const origin = join(root, "origin.git");
  const mirror = mirrorPath(root, "acme", "fixture");
  const env = {
    PATH: "/usr/bin:/bin",
    HOME: root,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
  async function git(args: string[]) {
    const child = Bun.spawn(["/usr/bin/git", ...args], { env, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (code !== 0) throw new Error(err);
    return out.trim();
  }
  await git(["init", "-b", "main", source]);
  mkdirSync(join(source, ".agents/skills/review"), { recursive: true });
  writeFileSync(join(source, "README.md"), "Fixture\n");
  writeFileSync(join(source, ".agents/skills/review/SKILL.md"), "Review and return findings.\n");
  writeFileSync(join(source, ".agents/closeout.yaml"), CLOSEOUT_POLICY);
  await git(["-C", source, "add", "."]);
  await git(["-C", source, "commit", "-m", "Fixture policy"]);
  await git(["clone", "--bare", source, origin]);
  await git(["--git-dir", origin, "config", "uploadpack.allowFilter", "true"]);
  const remote = createFakeRepositoryAccess({ "acme/fixture": origin });
  const main = await git(["--git-dir", origin, "rev-parse", "refs/heads/main"]);
  writeFileSync(join(source, "result.txt"), "candidate\n");
  await git(["-C", source, "add", "."]);
  await git(["-C", source, "commit", "-m", "Candidate"]);
  const candidateSha = await git(["-C", source, "rev-parse", "HEAD"]);
  await git(["-C", source, "push", origin, "HEAD:refs/heads/candidate"]);
  await git(["clone", "--bare", origin, mirror]);
  await git(["--git-dir", mirror, "update-ref", "refs/remotes/origin/main", main]);
  const localGitExec = readLocally(GITHUB_URL, origin);
  const gitRef = (name: string) =>
    git(["--git-dir", origin, "rev-parse", "--verify", "--quiet", name]).catch(() => null);
  const github: GitHubClient = {
    async request({ path }) {
      const resource = path.replace("/repos/acme/fixture/", "");
      const comparison = /^compare\/(\w+)\.\.\.([\da-f]{40})\?per_page=1$/.exec(resource);
      if (comparison) {
        const files =
          comparison[1] === comparison[2] ? [] : [{ filename: "result.txt", status: "added" }];
        return {
          status: 200,
          body: { merge_base_commit: { sha: main }, ahead_by: files.length, files },
        };
      }
      const ref = resource.startsWith("git/ref/") && (await gitRef(`refs/${resource.slice(8)}`));
      return ref
        ? { status: 200, body: { object: { sha: ref, type: "commit" } } }
        : { status: 404, body: { message: "Not Found" } };
    },
  };
  const binding = {
    appId: "1",
    installationId: "2",
    privateKeyPem: "unused",
    client: github,
    tokenProvider: { mode: "app" as const, tokenFor: async () => "ghs_fixture" },
    gitExec: localGitExec,
  };

  const { db, close } = await tempStore();
  const now = Date.now();
  await seedTestWorkspace(db, [REPOSITORY]);
  const runnerRow = (q: Q, values: Partial<typeof q.t.runner.$inferInsert>) =>
    q.exec(q.orm.update(q.t.runner).set(values).where(eq(q.t.runner.id, runnerId)));
  const control = createRunnerControl({
    store: db,
    disconnect() {},
  });
  const enrollment = {
    name: "fixture",
  };
  const owner = {
    workspaceId: TEST_WORKSPACE,
    userId: TEST_STARTER,
    role: "admin" as const,
    authenticatedAt: now,
    teamIds: [],
  };
  const { runnerId } = await control.enroll({
    ...enrollment,
    token: (await control.createEnrollment(owner, enrollment)).token,
  });
  await db.run(function* (q) {
    yield* runnerRow(q, { status: "active" });
    for (const agent of ["claude", "codex"])
      yield* q.exec(q.orm.insert(q.t.runnerAgentPolicy).values({ runnerId, agent }));
  });
  const preparing = fault.startsWith("silent-prepar");
  const hung = fault.startsWith("silent-hung") || fault === "silent-preparation-expired";
  const clock = { held: fault.startsWith("silent") ? Date.now() : null };
  const clockNow = () => clock.held ?? Date.now();
  await boundPlacementAccounts(db);
  await offerFixtureModels(db, runnerId, "claude", ["fixture-implement-model"]);
  await offerFixtureModels(db, runnerId, "codex", ["fixture-review-model"]);
  const work = createRunnerWork({
    store: db,
    now: clockNow,
    eventKey: Buffer.alloc(32, 7),
  });
  boundHeartbeat(db, work);
  const results = createRunnerResults({ store: db, work, now: clockNow });
  const health = createRunnerHealth({ store: db, work, now: clockNow });
  boundResultSubmissions(db, results, health);
  const runner = {
    faulty: true,
    stale: false,
    stopped: false,
    faultedAttempts: 0,
    deferredState: null as string | null,
    heldSlots: null as number | null,
    lostBeforeLease: null as boolean | null,
    hungStopped: null as boolean | null,
    checkpointSha: null as string | null,
    stopCheckpoint: null as boolean | null,
    recovered: null as { restore: string | undefined; prompt: string } | null,
    pushes: 0,
    branchUpdates: 0,
    turns: 0,
    lateResult: null as string | null,
    restoredFromBundle: null as { sha: string; expected: string | null } | null,
    takeOvers: 0,
    issueVmChecks: 0,
  };
  let foreground = "start";
  let helper = "runner";
  let last = "none";
  const report = (reason: string) => {
    const line = `F48 ${reason} foreground=${foreground} helper=${helper} last=${last} takeovers=${runner.takeOvers} pushes=${runner.pushes} updates=${runner.branchUpdates}`;
    if (probe) probe.report(line);
    else console.error(line);
  };
  const sealed = fault.startsWith("sealed");
  const reporting =
    fault === "restarted" ||
    fault === "restarted-again" ||
    fault === "silent-live" ||
    preparing ||
    fault === "deadline" ||
    fault === "checkpoint-bundle" ||
    sealed ||
    hung;
  const live = new Map<
    string,
    {
      command: Extract<RunnerCommand, { type: "run" }>;
      at: number;
      hung?: boolean;
      unconfirmed?: boolean;
      stuck?: boolean;
      events?: number;
      confirmed?: boolean;
      advanced?: boolean;
      checked?: boolean;
    }
  >();
  const terminated: { runId: string; generation: number; commandId: string }[] = [];
  const heartbeat = async () =>
    await work.heartbeat(
      runnerId,
      {},
      undefined,
      undefined,
      reporting
        ? [...live.values()].map(({ command }) => ({
            runId: command.runId,
            generation: command.generation,
          }))
        : undefined,
      terminated,
    );
  const objects = createFakeRunFileObjects();
  const bundles = createRunBundles({ db, work, objects, key: randomBytes(32) });
  const publish: PublishReceipt = async (stored, { ref, allowed, beforePush }) => {
    runner.pushes++;
    if (fault === "sealed-outage" && runner.pushes <= 2)
      throw new Error("GitHub git push failed with status 502");
    const full = ref.startsWith("refs/") ? ref : `refs/heads/${ref}`;
    const tip = await gitRef(full);
    if (tip === stored.candidateSha) return;
    if (tip === null ? !allowed.absent : !allowed.heads.includes(tip))
      throw new BranchMovedError(ref, tip);
    helper = "before-push";
    if (probe) await probe.beforePush();
    await beforePush({
      git: (args) => git(["-C", source, ...args]),
      ...{ directory: source, tip, main: () => gitRef("refs/heads/main") },
    });
    helper = "push";
    await git(["--git-dir", origin, "update-ref", full, stored.candidateSha!]);
    last = "pushed";
    runner.branchUpdates++;
    if (fault === "sealed-ack-lost" && runner.branchUpdates === 1)
      throw new Error("GitHub git push: the connection closed before the server replied");
  };
  let late: (() => Promise<void>) | null = null;
  const issues: TestIssue[] = [
    {
      id: "issue",
      identifier: "ENG-42",
      title: "Write output",
      description: null,
    },
  ];
  const publishLost = publishBundleHandler(
    db,
    publish,
    (q, id, ws) => work.scopeSteps(q, id, ws),
    clockNow,
  );
  const recovery: typeof publishLost = async (job, context) => {
    const submit = late;
    late = null;
    await submit?.();
    helper = "publication";
    await publishLost(job, context);
    helper = "runner";
    await db.run((q) =>
      q.exec(q.orm.update(q.t.job).set({ runAt: 0 }).where(eq(q.t.job.id, job.id))),
    );
  };
  const outbox = new OutboxDispatcher(db, systemClock);
  let reviews = 0;
  function startWorker(instanceId: string, offlineIssueVm = false) {
    const backend = createRemoteAgentRunner({
      store: db,
      instanceId,
      now: clockNow,
      work,
      results: {
        ...results,
        async events(runId, generation, after) {
          const page = await results.events(runId, generation, after);
          for (const row of page) {
            if (preparing && row.event.type === "progress" && row.event.preparation === "started")
              row.receivedAt = clockNow() - 45 * 60_000 + HUNG_RUN_MS + (hung ? 0 : 1);
          }
          return page;
        },
        async read(runId, generation, commandId) {
          const entry = live.get(commandId);
          if (entry?.advanced) entry.checked = true;
          if (entry?.confirmed && !entry.advanced && !entry.stuck) {
            entry.advanced = true;
            const at = clockNow() + (entry.hung || preparing ? HUNG_RUN_MS : SILENT_RUN_MS);
            await advanceRunnerFixtureInstance(db, instanceId, at);
            clock.held = at;
          }
          return results.read(runId, generation, commandId);
        },
      },
      health,
      placement: createRunnerPlacement({ store: db, now: clockNow }),
      pollIntervalMs: 5,
      ...(fault.startsWith("silent") ? { silentRunMs: SILENT_RUN_MS } : {}),
      ...(hung || preparing ? { hungRunMs: HUNG_RUN_MS } : {}),
      ...(sealed
        ? {}
        : {
            storedCandidates: () => ({
              ref: gitRef,
              async contains(tip, sha) {
                return git(["--git-dir", origin, "merge-base", "--is-ancestor", sha, tip]).then(
                  () => true,
                  () => false,
                );
              },
              async commit(sha) {
                const [subject, parents] = (
                  await git(["--git-dir", origin, "show", "-s", "--format=%s%n%P", sha])
                ).split("\n");
                return { subject: subject!, parents: parents?.split(" ") ?? [] };
              },
            }),
            ...(fault === "checkpoint-bundle" && {
              async storedCheckpoint(itemId: string, ws: string, sha: string) {
                const stored = await bundles.latest(itemId, ws, "checkpoint", sha);
                return (
                  stored && {
                    ...stored,
                    async publish(
                      ref: string,
                      expected: string | null,
                      beforePush: () => Promise<void>,
                    ) {
                      const file = join(root, `${stored.id}.restore.bundle`);
                      writeFileSync(
                        file,
                        Buffer.concat(await Array.fromAsync(bundles.read(stored))),
                      );
                      await git(["--git-dir", origin, "bundle", "unbundle", file]);
                      await beforePush();
                      await git(["--git-dir", origin, "update-ref", ref, stored.candidateSha]);
                      runner.restoredFromBundle = { sha: stored.candidateSha, expected };
                      return true;
                    },
                  }
                );
              },
            }),
          }),
      async fetchCandidate({ mirror: into, ref, branch }) {
        if (!sealed) throw new Error("Runner faults use stored candidates");
        await git(["--git-dir", into, "fetch", "-q", origin, `+refs/heads/${branch}:${ref}`]);
      },
      async checkpointBot() {
        if (fault === "busy" && runner.faulty) {
          runner.faultedAttempts++;
          await seedRun(db, "occupant", (await listWorkItems(db))[0]!.id);
          await reserveRunnerSlot(db, { runId: "occupant", runnerId, instanceId, now: clockNow() });
        }
        if (fault === "service-503" && runner.faulty) {
          runner.faultedAttempts++;
          throw Object.assign(new Error("Identity service HTTP 503"), { status: 503 });
        }
        return {
          login: "paws[bot]",
          name: "Paws",
          email: "1+paws[bot]@users.noreply.github.com",
        };
      },
    });

    const jobs = new JobLoop(db, systemClock);
    if (fault !== "sealed-restart") jobs.register(PUBLISH_BUNDLE_JOB, recovery);
    const orchestrator = attachTestWork({
      store: db,
      ...(fault === "sealed-restart" ? { instanceId } : {}),
      ...(offlineIssueVm && {
        // oxlint-disable-next-line require-yield
        *issueVm() {
          runner.issueVmChecks++;
          return { wait: "Waiting for its issue VM runner to come online" };
        },
      }),
      jobs,
      outbox,
      pawsRoot: root,
      home: root,
      issues,
      repositories: [REPOSITORY],
      publicationGitExec: localGitExec,
      githubMirrors: sealed,
      githubForRepository: forGitHub(() => binding),
      codeHostForRepository: () => boundGitHubHost(binding, remote),
      retryBaseMs: 10,
      placementPollMs: 5,
      launch() {
        return { command: "/forbidden-local-agent", args: [] };
      },
      remoteExecution: {
        agentForItem(itemId) {
          return async (options: RunAgentOptions): Promise<RunAgentResult> => {
            if (options.role === "implementer")
              return backend
                .forItem(itemId)({
                  ...options,
                  async networkGit() {
                    throw new Error("Runner faults use the fixture GitHub API");
                  },
                  ...((fault === "deadline" || fault === "sealed-deadline") &&
                  runner.faultedAttempts === 0
                    ? { timeoutMs: 1_500 }
                    : {}),
                })
                .catch((error: unknown) => {
                  if (offlineIssueVm && runner.takeOvers > 0 && error instanceof TurnAway)
                    restart.attached = true;
                  throw error;
                });
            const sessionId = `review-${++reviews}`;
            if (!options.prepareOnly)
              await options.onEvent?.({
                type: "session_update",
                sessionId,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: JSON.stringify({ findings: [] }) },
                },
              });
            return {
              role: options.role,
              sessionId,
              identity: {
                session: sessionId,
                model: "fixture-review-model",
                provider: providerFor(options.profile!.agent),
              },
              stopReason: "end_turn",
              timedOut: false,
              cancelled: false,
              authRequired: false,
              agentExited: true,
            };
          };
        },
      },
    });

    return { instanceId, jobs, orchestrator };
  }
  let worker = startWorker(await runnerFixtureInstance(db, clockNow()));

  if (fault === "unpaired") await db.run((q) => runnerRow(q, { status: "paused" }));
  let recovering: Promise<void> | null = null;
  function recover(): Promise<void> {
    recovering ??= recoverOnce().finally(() => {
      recovering = null;
    });
    return recovering;
  }
  async function recoverOnce() {
    if (!runner.faulty) return;
    const paused = await db.run((q) =>
      q.one(q.orm.select({ runId: q.t.usagePause.runId }).from(q.t.usagePause)),
    );
    if (paused) {
      runner.faulty = false;
      await resumeUsagePauseNow(db, paused.runId, Date.now());
      return;
    }
    const deferred = (await listJobs(db)).find(
      (job) =>
        job.queue === JOB_KIND.resume ||
        (job.status === "pending" &&
          (job.payload as { capacityWait?: unknown }).capacityWait !== undefined),
    );
    if (!deferred) return;
    if (fault === "unpaired") runner.faultedAttempts++;
    runner.faulty = false;
    runner.deferredState = (await getWorkItem(
      db,
      (deferred.payload as { itemId: string }).itemId,
    ))!.state;
    if (fault === "busy")
      await db.transaction(function* (q) {
        yield* releaseRunnerReservationSteps(q, "occupant", worker.instanceId);
        yield* q.exec(q.orm.delete(q.t.run).where(eq(q.t.run.id, "occupant")));
      });
    runner.heldSlots = (await db.run((q) =>
      q.one(
        q.orm
          .select({ held: count() })
          .from(q.t.runnerWork)
          .where(and(isNull(q.t.runnerWork.endedAt), gt(q.t.runnerWork.leaseUntil, Date.now()))),
      ),
    ))!.held;
    await db.run((q) => runnerRow(q, { status: "active" }));
  }
  async function expireLease(runId: string, seenAgo: number, leaseAgo: number) {
    await db.run(function* (q) {
      yield* runnerRow(q, { lastSeenAt: Date.now() - seenAgo });
      yield* q.exec(
        q.orm
          .update(q.t.runnerWork)
          .set({ leaseUntil: Date.now() - leaseAgo })
          .where(eq(q.t.runnerWork.runId, runId)),
      );
    });
  }
  const handled = new Set<string>();
  let unreachable: { command: RunnerCommand; since: number } | undefined;
  async function deliver(command: Extract<RunnerCommand, { type: "run" }>) {
    const grant = await work.issueGrant({
      runnerId,
      runId: command.runId,
      commandId: command.id,
      generation: command.generation,
    });
    const limited = fault === "usage-limit" && runner.faulty;
    if (limited) runner.faultedAttempts++;
    const outage = fault === "api-error" && runner.faulty;
    if (outage) {
      runner.faultedAttempts++;
      runner.faulty = false;
    }
    if (!limited && !outage) {
      const { branchName } = (await getWorkItem(db, command.itemId))!;
      await git(["--git-dir", origin, "update-ref", `refs/heads/${branchName}`, candidateSha]);
    }
    await results.submit({
      runnerId,
      runId: command.runId,
      generation: command.generation,
      token: grant.token,
      result: limited
        ? {
            ...receipt(command),
            stopReason: "error",
            errorMessage: "usage limit reached",
            agentFailure: { kind: "usage_limit", resetsAt: clockNow() + 120_000 },
          }
        : outage
          ? {
              ...receipt(command),
              stopReason: "error",
              errorMessage: "api_error: temporary provider failure.",
              agentFailure: { kind: "unknown" },
            }
          : { ...receipt(command), candidateSha, closeoutReport: passedReport(candidateSha) },
    });
  }
  async function checkpoint(
    command: Extract<RunnerCommand, { type: "run" }>,
    beforeReport?: (sha: string) => Promise<void>,
  ) {
    const branch = (await getWorkItem(db, command.itemId))!.branchName;
    await git(["-C", source, "checkout", "-q", "--detach", command.repository.baseSha]);
    writeFileSync(join(source, "saved.txt"), "saved before the agent hung\n");
    await git(["-C", source, "add", "saved.txt"]);
    await git(["-C", source, "commit", "-qm", CHECKPOINT_COMMIT_MESSAGE]);
    const sha = await git(["-C", source, "rev-parse", "HEAD"]);
    await git(["-C", source, "push", "-q", origin, `${sha}:refs/paws/checkpoints/${branch}`]);
    runner.checkpointSha = sha;
    await beforeReport?.(sha);
    await work.event({
      runnerId,
      runId: command.runId,
      generation: command.generation,
      sequence: 1,
      token: (
        await work.issueGrant({
          runnerId,
          runId: command.runId,
          commandId: command.id,
          generation: command.generation,
        })
      ).token,
      event: { type: "checkpoint", reason: "interval", sha },
    });
  }
  let holdRecoveryUntil = 0;
  const restart = { stopped: false, attached: false, recovering: false };
  async function stopFirstWorker() {
    if (restart.stopped) return;
    const lost = await db.run((q) =>
      q.all(q.orm.select().from(q.t.runnerWork).where(isNotNull(q.t.runnerWork.lostAt))),
    );
    if (lost.length === 0) return;
    restart.stopped = true;
    runner.stale = true;
    last = "scheduled";
    helper = "shutdown";
    await worker.orchestrator.shutdown().then(
      () => {
        last = "stopped";
      },
      () => report("shutdown-failed"),
    );
    helper = "restart";
    await heartbeatInstance(db, worker.instanceId, Date.now() - 2 * INSTANCE_DEAD_MS);
    const next = startWorker(await runnerFixtureInstance(db, clockNow()), true);
    next.jobs.register("fixture.start", async () => {
      runner.takeOvers++;
      foreground = "takeover";
      await recoverOnStartup(db, Date.now(), { role: "worker" });
      last = "taken-over";
      await db.run((q) =>
        q.exec(
          q.orm
            .update(q.t.job)
            .set({ runAt: 0 })
            .where(
              sql`${q.t.job.status} = 'pending' AND ${q.t.job.payload}->'follows' IS NOT NULL`,
            ),
        ),
      );
      foreground = "tick";
    });
    worker = next;
    const runId = (await listRuns(db))[0]!.id;
    await expireLease(runId, 120_000, 1 + RUNNER_LEASE_GRACE_MS);
    await db.run(function* (q) {
      const kept = q.orm.select().from(q.t.runProfile).where(eq(q.t.runProfile.runId, runId));
      const { candidate: _, ...snapshot } = (yield* q.one(kept))!.snapshot as object & {
        candidate?: unknown;
      };
      yield* saveRunProfileSteps(q, runId, snapshot, Date.now());
    });
    await enqueueJob(db, { queue: "fixture.start", jobKey: "fixture.start" });
    helper = "await-attachment";
  }
  async function recoverAfterAttach() {
    if (restart.recovering || !restart.attached) return;
    restart.recovering = true;
    last = "attached";
    helper = "publication-tick";
    worker.jobs.register(PUBLISH_BUNDLE_JOB, recovery);
  }
  const loop = (async () => {
    while (!runner.stopped) {
      await recover();
      if (fault === "sealed-restart") await stopFirstWorker();
      if (restart.stopped) await recoverAfterAttach();
      if (
        sealed &&
        Date.now() >= holdRecoveryUntil &&
        (fault !== "sealed-restart" || restart.recovering)
      )
        await worker.jobs.tick([PUBLISH_BUNDLE_JOB]);
      if (unreachable && Date.now() - unreachable.since > 250) {
        const { command } = unreachable;
        unreachable = undefined;
        runner.stale = false;
        runner.faulty = false;
        await heartbeat();
        if (command.type === "run") await deliver(command);
      }
      for (const [key, entry] of live)
        if (!entry.hung && !entry.stuck && entry.checked) {
          live.delete(key);
          if (!entry.unconfirmed) await deliver(entry.command);
        }
      if (!runner.stale) {
        const lostBefore =
          fault === "restarted" && runner.lostBeforeLease === null
            ? await db.run((q) =>
                q.one(
                  q.orm
                    .select({ leaseUntil: q.t.runnerWork.leaseUntil })
                    .from(q.t.runnerWork)
                    .where(isNull(q.t.runnerWork.endedAt)),
                ),
              )
            : null;
        const confirming = [...live.values()].filter((entry) => !entry.confirmed);
        const reply = await heartbeat();
        if (lostBefore && reply.fenced.length)
          runner.lostBeforeLease = lostBefore.leaseUntil > Date.now();
        for (const [key, entry] of live)
          if (
            entry.hung &&
            !reply.leases.some(
              (lease) =>
                lease.runId === entry.command.runId &&
                lease.generation === entry.command.generation,
            )
          ) {
            live.delete(key);
            terminated.push({
              runId: entry.command.runId,
              generation: entry.command.generation,
              commandId: entry.command.id,
            });
            runner.hungStopped = clockNow() - entry.at >= HUNG_RUN_MS;
          }
        for (const entry of confirming) {
          const consumed = await db.run((q) =>
            q.one(
              q.orm
                .select({ sequence: q.t.runnerWork.consumedSequence })
                .from(q.t.runnerWork)
                .where(
                  and(
                    eq(q.t.runnerWork.runId, entry.command.runId),
                    eq(q.t.runnerWork.generation, entry.command.generation),
                  ),
                ),
            ),
          );
          if (!live.has(entry.command.id) || (consumed?.sequence ?? 0) < (entry.events ?? 0))
            continue;
          entry.confirmed = true;
        }
      }
      for (const envelope of await work.commands(runnerId)) {
        const command = envelope.payload as RunnerCommand;
        if (handled.has(command.id)) continue;
        handled.add(command.id);
        await work.acknowledge(runnerId, command.id);
        if (command.type === "cancel") {
          live.delete(command.id);
          terminated.push({
            runId: command.runId,
            generation: command.generation,
            commandId: command.id,
          });
          await heartbeat();
          runner.stale = false;
        }
        if (command.type === "login_check")
          await health.submit(runnerId, {
            ...receipt(command),
            login: { agent: command.agent, authenticated: true, method: "subscription" },
          });
        if (command.type === "probe" && fault === "preparation-usage-limit" && runner.faulty) {
          runner.faultedAttempts++;
          await health.submit(runnerId, {
            ...receipt(command),
            stopReason: "error",
            errorMessage: "usage limit reached",
            agentFailure: { kind: "usage_limit", resetsAt: clockNow() + 120_000 },
          });
        } else if (command.type === "probe")
          await health.submit(runnerId, {
            ...receipt(command),
            models: [{ id: "fixture-implement-model", name: "Fixture" }],
          });
        if (command.type === "checkpoint" && fault === "deadline") {
          const running = [...live.values()].find((entry) => entry.command.runId === command.runId);
          runner.stopCheckpoint = running !== undefined;
          if (running)
            await work.event({
              runnerId,
              runId: command.runId,
              generation: command.generation,
              sequence: 1,
              token: (
                await work.issueGrant({
                  runnerId,
                  runId: command.runId,
                  commandId: running.command.id,
                  generation: command.generation,
                })
              ).token,
              event: { type: "checkpoint", reason: "stop" },
            });
        }
        if (command.type !== "run") continue;
        runner.turns++;
        if (sealed && runner.faulty) {
          helper = "seal";
          runner.faultedAttempts++;
          runner.faulty = false;
          const grant = { runnerId, runId: command.runId, commandId: command.id };
          const access = {
            ...grant,
            token: (await work.issueGrant({ ...grant, generation: command.generation })).token,
          };
          const file = join(root, `${command.id}.bundle`);
          await git(["-C", source, "bundle", "create", "-q", file, `${main}..main`]);
          const bytes = readFileSync(file);
          const sha256 = createHash("sha256").update(bytes).digest("hex");
          const at = { generation: command.generation, kind: "candidate" as const, sequence: 0 };
          const data = bytes.toString("base64");
          const outcome = { ...receipt(command), closeoutReport: passedReport(candidateSha) };
          await bundles.upload(access, { ...at, offset: 0, sha256, data });
          await bundles.finish(access, {
            ...{ ...at, sizeBytes: bytes.length, sha256, baseSha: command.repository.baseSha },
            ...{ candidateSha },
            outcome,
          });
          last = "sealed";
          helper = "await-loss";
          if (fault === "sealed-late-result")
            late = () =>
              results
                .submit({
                  ...{ runnerId, runId: command.runId, generation: command.generation },
                  ...{ token: access.token, result: { ...outcome, candidateSha } },
                })
                .then(
                  (submitted) => {
                    runner.lateResult = submitted.duplicate ? "duplicate" : "accepted";
                  },
                  (error: unknown) => {
                    runner.lateResult = `refused: ${String(error)}`;
                  },
                );
          const { branchName } = (await getWorkItem(db, command.itemId))!;
          if (fault === "sealed-deadline") holdRecoveryUntil = Date.now() + 3_000;
          if (fault === "sealed-refused") {
            const elsewhere = ["commit-tree", `${main}^{tree}`, "-p", main, "-m", "Moved"];
            const moved = await git(["--git-dir", origin, ...elsewhere]);
            await git(["--git-dir", origin, "update-ref", `refs/heads/${branchName}`, moved]);
          }
          await db.run((q) =>
            q.exec(
              q.orm
                .update(q.t.runnerCommand)
                .set({ acknowledgedAt: Date.now() - 2 * RUNNER_LIVE_GRACE_MS })
                .where(eq(q.t.runnerCommand.id, command.id)),
            ),
          );
          continue;
        }
        if (fault === "checkpoint-bundle" && runner.faulty) {
          runner.faultedAttempts++;
          runner.faulty = false;
          const grant = { runnerId, runId: command.runId, commandId: command.id };
          const access = {
            ...grant,
            token: (await work.issueGrant({ ...grant, generation: command.generation })).token,
          };
          const baseSha = command.repository.baseSha;
          await checkpoint(command, async (sha) => {
            const file = join(root, `${command.id}.checkpoint.bundle`);
            await git(["-C", source, "bundle", "create", "-q", file, `${baseSha}..HEAD`]);
            const bytes = readFileSync(file);
            const sha256 = createHash("sha256").update(bytes).digest("hex");
            const at = { generation: command.generation, kind: "checkpoint" as const, sequence: 1 };
            await bundles.upload(access, {
              ...at,
              offset: 0,
              sha256,
              data: bytes.toString("base64"),
            });
            await bundles.finish(access, {
              ...{ ...at, sizeBytes: bytes.length, sha256, baseSha, candidateSha: sha },
              ...{ outcome: null },
            });
          });
          await waitFor(
            async () =>
              (await getWorkItem(db, command.itemId))?.checkpoint?.wipCommit ===
                runner.checkpointSha &&
              (await listJobs(db)).some(
                ({ queue, status }) => queue === PUBLISH_BUNDLE_JOB && status === "done",
              ),
          );
          const { branchName } = (await getWorkItem(db, command.itemId))!;
          await git([
            "--git-dir",
            origin,
            "update-ref",
            "-d",
            `refs/paws/checkpoints/${branchName}`,
          ]);
          terminated.push({
            runId: command.runId,
            generation: command.generation,
            commandId: command.id,
          });
          await db.run((q) =>
            q.exec(
              q.orm
                .update(q.t.runnerCommand)
                .set({ acknowledgedAt: Date.now() - 2 * RUNNER_LIVE_GRACE_MS })
                .where(eq(q.t.runnerCommand.id, command.id)),
            ),
          );
          continue;
        }
        if (fault === "fenced" && runner.faulty) {
          if (runner.faultedAttempts === 2) {
            await checkpoint(command);
            await waitFor(
              async () =>
                (await getWorkItem(db, command.itemId))?.checkpoint?.wipCommit ===
                runner.checkpointSha,
            );
          }
          runner.faultedAttempts++;
          runner.stale = true;
          await expireLease(
            command.runId,
            60_001 + RUNNER_LEASE_GRACE_MS,
            1 + RUNNER_LEASE_GRACE_MS,
          );
          continue;
        }
        if (
          (fault === "restarted" && runner.faulty) ||
          (fault === "restarted-again" && runner.faultedAttempts < 4)
        ) {
          runner.faultedAttempts++;
          runner.faulty = false;
          terminated.push({
            runId: command.runId,
            generation: command.generation,
            commandId: command.id,
          });
          await db.run((q) =>
            q.exec(
              q.orm
                .update(q.t.runnerCommand)
                .set({ acknowledgedAt: Date.now() - 2 * RUNNER_LIVE_GRACE_MS })
                .where(eq(q.t.runnerCommand.id, command.id)),
            ),
          );
          continue;
        }
        if ((preparing || fault === "preparation-failure") && runner.faulty) {
          runner.faultedAttempts++;
          runner.faulty = false;
          const assignment = { runnerId, runId: command.runId, generation: command.generation };
          const { token } = await work.issueGrant({ ...assignment, commandId: command.id });
          await work.event({
            ...assignment,
            token,
            sequence: 1,
            event: preparationEvent("started", "Preparing the repository."),
          });
          if (fault === "preparation-failure") {
            await work.event({
              ...assignment,
              token,
              sequence: 2,
              event: preparationEvent("finished", "Preparing the repository failed."),
            });
            await results.submit({
              ...assignment,
              token,
              result: {
                ...receipt(command),
                stopReason: "error",
                failureReason: "preparation_failed",
                errorMessage: PREPARATION_ERROR,
              },
            });
          } else {
            await work.event({
              ...assignment,
              token,
              sequence: 2,
              event: preparationEvent(
                "retrying",
                "Preparing the repository, attempt 2. Temporary network issue",
              ),
            });
            live.set(command.id, { command, at: command.issuedAt, hung, events: 2 });
          }
          continue;
        }
        if (fault === "silent-live" && runner.faulty) {
          runner.faultedAttempts++;
          runner.faulty = false;
          live.set(command.id, { command, at: Date.now() });
          continue;
        }
        if (hung && runner.faulty) {
          runner.faultedAttempts++;
          runner.faulty = fault === "silent-hung-always";
          const entry = { command, at: command.issuedAt, hung: true, events: 0 };
          live.set(command.id, entry);
          if (fault === "silent-hung-checkpoint") {
            await checkpoint(command);
            entry.events = 1;
          }
          continue;
        }
        if (fault === "silent-unconfirmed" && runner.faulty) {
          runner.faultedAttempts++;
          runner.faulty = false;
          live.set(command.id, { command, at: command.issuedAt, unconfirmed: true });
          continue;
        }
        if (fault === "outage" && runner.faulty) {
          runner.faultedAttempts++;
          runner.stale = true;
          await expireLease(command.runId, 120_000, 60_000);
          unreachable = { command, since: Date.now() };
          continue;
        }
        if (fault === "deadline" && runner.faulty) {
          runner.faultedAttempts++;
          runner.faulty = false;
          live.set(command.id, { command, at: Date.now(), stuck: true });
          continue;
        }
        if (
          (fault === "silent-hung-checkpoint" || fault === "checkpoint-bundle") &&
          runner.checkpointSha
        )
          runner.recovered = { restore: command.restoreCheckpoint?.sha, prompt: command.prompt };
        await deliver(command);
      }
      await Bun.sleep(5);
    }
  })().catch((error: unknown) => {
    if (fault !== "sealed-restart") throw error;
    report("helper-failed");
    return "helper-failed";
  });

  let disarm: (() => void) | undefined;
  try {
    if (fault === "sealed-restart") {
      const due = () => report("deadline");
      if (probe) disarm = probe.watch(FAULT_BUDGET_MS, due);
      else {
        const timer = setTimeout(due, FAULT_BUDGET_MS);
        disarm = () => clearTimeout(timer);
      }
    }
    useGitReader(
      createRepositoryReader({
        locate: (path) => (path === mirror ? { access: remote, repository: "acme/fixture" } : null),
      }),
    );
    const item = await worker.orchestrator.startIssue();
    const deadline = Date.now() + FAULT_BUDGET_MS;
    while (
      Date.now() < deadline &&
      !["merge_queue", "merged", "failed", "awaiting_input"].includes(
        (await getWorkItem(db, item.id))?.state ?? "",
      )
    ) {
      foreground = "tick";
      const ran = await worker.jobs.tick();
      await recover();
      if (ran === null) {
        await outbox.tick();
        await Bun.sleep(10);
      }
    }
    foreground = "outbox";
    while ((await outbox.tick()).length > 0) await outbox.idle();
    const progress = async (kind: string) =>
      (await postedTexts(db)).filter((update) => update.kind === kind).map((update) => update.body);
    return {
      state: (await getWorkItem(db, item.id))?.state ?? null,
      thoughts: await progress("thought"),
      actions: await progress("action"),
      errors: await progress("error"),
      retries: (await listJobs(db))
        .filter((job) => job.queue === JOB_KIND.resume)
        .map((job) => (job.payload as { retry?: number }).retry ?? 0),
      runs: (await listRuns(db)).map((run) => `${run.kind}:${run.status}`),
      runIds: (await listRuns(db)).map((run) => run.id),
      hangs: (await listRuns(db)).flatMap((run) => run.checkpoint?.hangs ?? []).length,
      faultedAttempts: runner.faultedAttempts,
      deferredState: runner.deferredState,
      heldSlots: runner.heldSlots,
      lostBeforeLease: runner.lostBeforeLease,
      hungStopped: runner.hungStopped,
      checkpointSha: runner.checkpointSha,
      stopCheckpoint: runner.stopCheckpoint,
      recovered: runner.recovered,
      pushes: runner.pushes,
      branchUpdates: runner.branchUpdates,
      turns: runner.turns,
      lateResult: runner.lateResult,
      restoredFromBundle: runner.restoredFromBundle,
      candidateSha,
      resultShas: (await db.run((q) => q.all(q.orm.select().from(q.t.runnerResult)))).map(
        (row) => (row.payload as { candidateSha?: string }).candidateSha,
      ),
      takeOvers: runner.takeOvers,
      issueVmChecks: runner.issueVmChecks,
      results: (await db.run((q) => q.all(q.orm.select().from(q.t.runnerResult)))).length,
      questions: await db.run((q) =>
        q.all(
          q.orm
            .select({
              kind: q.t.question.kind,
              reason: q.t.question.reason,
              body: q.t.question.body,
            })
            .from(q.t.question),
        ),
      ),
      pendingJobs: (await listJobs(db))
        .filter(
          (job) =>
            job.status === "pending" &&
            job.queue !== JOB_KIND.reverify &&
            job.queue !== "agent.usage.after-run",
        )
        .map((job) => job.queue),
      detail: JSON.stringify({
        state: (await getWorkItem(db, item.id))?.state,
        runs: (await listRuns(db)).map((run) => `${run.kind}:${run.status}`),
        jobs: (await listJobs(db)).map(
          (job) => `${job.queue}:${job.status}:${job.lastError ?? ""}`,
        ),
        progress: (await postedTexts(db)).map((update) => `${update.kind}: ${update.body}`),
        faultedAttempts: runner.faultedAttempts,
        takeOvers: runner.takeOvers,
      }),
    };
  } finally {
    foreground = "cleanup";
    runner.stopped = true;
    const failed = await loop;
    await worker.orchestrator.shutdown().catch(() => undefined);
    useGitReader(null);
    await close();
    rmSync(root, { recursive: true, force: true });
    disarm?.();
    if (fault === "sealed-restart") expect(failed).toBeUndefined();
  }
}

function receipt(command: RunnerCommand) {
  return {
    executionId: workspaceId(),
    commandId: command.id,
    role: "implementer" as const,
    stopReason: "end_turn" as const,
    timedOut: false,
    cancelled: false,
    authRequired: false,
    agentExited: true,
    identity: {
      session: `session-${command.id}`,
      model: "fixture-implement-model",
      provider: "fixture",
    },
  };
}

function passedReport(head: string): string {
  return JSON.stringify({
    required: [
      {
        id: "check",
        status: "passed",
        result: {
          argv: ["/forbidden-local-check"],
          head,
          exitCode: 0,
          timedOut: false,
          durationMs: 1,
          timeoutSeconds: 5,
          stdout: "",
          stderr: "",
          truncated: false,
        },
      },
    ],
    pending: [],
    blocked: null,
    bypassed: false,
  });
}

const CLOSEOUT_POLICY = JSON.stringify({
  specVersion: "0.1",
  items: [
    {
      id: "check",
      kind: "command",
      gate: "beforePR",
      exec: ["/forbidden-local-check"],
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
});
