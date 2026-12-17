import { boundResultSubmissions } from "./bound-runner-account";
import { boundHeartbeat } from "./bound-runner-account";
import { boundPlacementAccounts } from "./bound-runner-account";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { and, count, eq, gt, isNull } from "drizzle-orm";
import { mirrorPath, providerFor, type RunAgentOptions, type RunAgentResult } from "../src/acp";
import { useGitReader } from "../src/closeout-spec";
import { JOB_KIND, systemClock } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  bindLinearSessionTask,
  consumeWorkspaceBootstrap,
  getWorkItem,
  heartbeatInstance,
  INSTANCE_DEAD_MS,
  listJobs,
  listRuns,
  listWorkItems,
  putWorkspaceUser,
  recordLinearInstallation,
  recordRunnerHostStatus,
  releaseRunnerReservationSteps,
  reserveRunnerSlot,
  resumeUsagePauseNow,
  runnerReservationHolder,
  saveRunProfileSteps,
  runnerTurnWaitSteps,
  takeOverGoneRuns,
  wakeRunnerTurnWaitSteps,
  type Q,
} from "../src/db";
import { syncItemDependencies } from "../src/intake";
import { BranchMovedError, createGitHubGitReader, type GitHubClient } from "../src/github";
import {
  createFakeLinearIssueLifecycle,
  createFakeTracker,
  createLinearClient,
} from "../src/linear";
import { attachOrchestrator } from "../src/loop";
import {
  createRemoteAgentRunner,
  PUBLICATION_RECOVERY_JOB,
  publicationRecoveryHandler,
  type PublishReceipt,
} from "../src/runner-backend";
import { createRunBundles } from "../src/runner-bundles";
import { createFakeRunFileObjects } from "../src/run-files";
import { createRunnerControl } from "../src/runner-control";
import { createRunnerHealth } from "../src/runner-health";
import { createRunnerPlacement, eligibleRunnersSteps } from "../src/runner-placement";
import { RUNNER_LEASE_GRACE_MS, type RunnerCommand } from "../src/runner-protocol";
import { createRunnerResults } from "../src/runner-results";
import { createRunnerWork, RUNNER_LIVE_GRACE_MS, runnerTurnWaitHandler } from "../src/runner-work";
import { CHECKPOINT_COMMIT_MESSAGE } from "../src/runner-worker";
import { restoredCheckpointNote } from "../src/runner-backend";
import { issueWorkspaceBootstrap, workspaceId, workspaceTokenHash } from "../src/workspace";
import { tempStore } from "./pglite";
import { unownedGitExec } from "./e2e-harness";
import { createFakeRunnerAuthority, fakeRunnerCsr } from "./runner-authority-fixture";
import { advanceRunnerFixtureInstance, runnerFixtureInstance } from "./runner-instance-fixture";
import { CURRENT_RUNNER_RELEASE } from "./pglite-fixtures";
import { waitFor } from "./wait-for";
import { seedRun } from "./runner-rows";

type Fault =
  | "fenced"
  | "outage"
  | "busy"
  | "unpaired"
  | "usage-limit"
  | "api-error"
  | "preparation-usage-limit"
  | "linear-503"
  | "restarted"
  | "restarted-again"
  | "silent-live"
  | "silent-unconfirmed"
  | "silent-hung"
  | "silent-hung-checkpoint"
  | "silent-hung-always"
  | "below-minimum-finish"
  | "below-minimum-expired"
  | "deadline"
  | "sealed"
  | "sealed-deadline"
  | "sealed-below-minimum"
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
const BELOW_MINIMUM = "Runner below minimum version ";
const GITHUB_URL = "https://github.com/acme/fixture.git";
test.each([
  [
    "no paired runner",
    "unpaired",
    "No available paired runner can access this Linear task repository",
    1,
  ],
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
  // The lease was never let lapse: the heartbeat that left the command out fenced it.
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

test("a lost run whose publication outlasts its turn deadline waits for it instead of timing out", async () => {
  const result = await runRemoteFault("sealed-deadline");
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.errors, result.detail).toEqual([]);
  expect(result.pushes, result.detail).toBe(1);
  expect(result.turns, result.detail).toBe(1);
  expect(result.runs, result.detail).toEqual(["implement:ended"]);
}, 60_000);

test("a run released below the minimum at its deadline waits for its sealed candidate's publication", async () => {
  const result = await runRemoteFault("sealed-below-minimum");
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.errors, result.detail).toEqual([]);
  expect(result.pushes, result.detail).toBe(1);
  expect(result.turns, result.detail).toBe(1);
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

test("a refused publication of a lost run's candidate reruns its turn once", async () => {
  const result = await runRemoteFault("sealed-refused");
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.errors, result.detail).toEqual([]);
  expect(result.pushes, result.detail).toBe(1);
  expect(result.turns, result.detail).toBe(2);
  expect(
    result.thoughts.filter((body) => body === RUN_LOST),
    result.detail,
  ).toEqual([RUN_LOST]);
}, 60_000);

test("a push that landed but was never acknowledged is retried without a second branch update", async () => {
  const result = await runRemoteFault("sealed-ack-lost");
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.errors, result.detail).toEqual([]);
  expect(result.pushes, result.detail).toBe(2);
  expect(result.branchUpdates, result.detail).toBe(1);
  expect(result.results, result.detail).toBe(1);
  expect(result.turns, result.detail).toBe(1);
}, 60_000);

test("a GitHub outage during publication recovery is retried until the candidate is published once", async () => {
  const result = await runRemoteFault("sealed-outage");
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.errors, result.detail).toEqual([]);
  expect(result.pushes, result.detail).toBe(3);
  expect(result.branchUpdates, result.detail).toBe(1);
  expect(result.results, result.detail).toBe(1);
  expect(result.turns, result.detail).toBe(1);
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

test("a runner that loses each attempt asks after three attempts", async () => {
  const result = await runRemoteFault("restarted-again");
  expect(result.state, result.detail).toBe("awaiting_input");
  expect(result.faultedAttempts, result.detail).toBe(3);
  expect(result.retries, result.detail).toEqual([]);
  expect(result.thoughts).toContain(RUN_LOST);
}, 60_000);

test("a silent run that the runner still reports as live is not recovered", async () => {
  const result = await runRemoteFault("silent-live");
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.errors, result.detail).toEqual([]);
  expect(result.retries, result.detail).toEqual([]);
  expect(result.faultedAttempts, result.detail).toBe(1);
  expect(
    result.thoughts.some((body) => body.includes(RUN_LOST)),
    result.detail,
  ).toBe(false);
  expect(result.runs, result.detail).toEqual(["implement:ended"]);
}, 60_000);

test("a silent run that the runner does not confirm is recovered after the silence bound", async () => {
  const result = await runRemoteFault("silent-unconfirmed");
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.errors, result.detail).toEqual([]);
  expect(result.retries, result.detail).toEqual([]);
  expect(result.faultedAttempts, result.detail).toBe(1);
  expect(
    result.thoughts.filter((body) => body.includes(RUN_LOST)),
    result.detail,
  ).toEqual([RUN_LOST]);
  expect(result.runs, result.detail).toEqual(["implement:ended"]);
}, 60_000);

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

test("a hung run recovers onto its last interval checkpoint, and the prompt says so", async () => {
  const result = await runRemoteFault("silent-hung-checkpoint");
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.hungStopped, result.detail).toBe(true);
  expect(result.checkpointSha, result.detail).toMatch(/^[a-f0-9]{40}$/);
  expect(result.recovered?.restore, result.detail).toBe(result.checkpointSha!);
  expect(result.recovered?.prompt, result.detail).toContain(
    restoredCheckpointNote(result.checkpointSha!),
  );
}, 60_000);

test("an agent that hangs after every start is asked about after its third hang and not dispatched again", async () => {
  const result = await runRemoteFault("silent-hung-always");
  expect(result.state, result.detail).toBe("awaiting_input");
  expect(result.faultedAttempts, result.detail).toBe(3);
  expect(result.questions, result.detail).toEqual([
    expect.objectContaining({ kind: "runner-wait", reason: "agent_hung" }),
  ]);
  expect(result.questions[0]!.body, result.detail).toContain(result.runIds[0]!);
  expect(result.pendingJobs, result.detail).toEqual([]);
  expect(result.retries, result.detail).toEqual([]);
}, 60_000);

test("a runner that is unreachable for longer than its lease keeps its run and reaches Closeout", async () => {
  const result = await runRemoteFault("outage");
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.errors, result.detail).toEqual([]);
  expect(result.retries, result.detail).toEqual([]);
  expect(result.faultedAttempts, result.detail).toBe(1);
  expect(result.runs, result.detail).toEqual(["implement:ended"]);
}, 60_000);

test("a slot taken before assignment waits for the runner without a retry and reaches Closeout", async () => {
  const result = await runRemoteFault("busy");
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.errors, result.detail).toEqual([]);
  expect(result.deferredState, result.detail).toBe("running");
  expect(result.retries, result.detail).toEqual([]);
  expect(result.faultedAttempts, result.detail).toBe(1);
  // The retry places the run again, and its start line is not posted a second time.
  expect(result.thoughts, result.detail).toEqual([
    "Starting on fixture in acme/fixture.",
    "Worked for less than a minute.",
  ]);
  expect(result.runs, result.detail).toEqual(["implement:ended"]);
}, 60_000);

test("a fenced lease on every attempt asks after three attempts instead of deferring", async () => {
  const result = await runRemoteFault("fenced");
  expect(result.state, result.detail).toBe("awaiting_input");
  expect(result.runs, result.detail).toEqual(["implement:lost"]);
  expect(result.faultedAttempts, result.detail).toBe(3);
  expect(result.questions, result.detail).toEqual([
    expect.objectContaining({ kind: "runner-wait", reason: "recovery_budget" }),
  ]);
  expect(result.questions[0]!.body).toContain(`WIP commit ${result.checkpointSha}`);
}, 60_000);

test("a Linear 503 while the task starts on its runner is retried and the task reaches Closeout", async () => {
  const result = await runRemoteFault("linear-503");
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.errors, result.detail).toEqual([]);
  expect(result.retries, result.detail).toEqual([1]);
  expect(result.faultedAttempts, result.detail).toBe(1);
  expect(
    result.thoughts.some(
      (body) =>
        body.includes("Linear GraphQL HTTP 503") && /Paws tries again in \d+ s\.$/.test(body),
    ),
    result.detail,
  ).toBe(true);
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

test("a temporary agent API error is retried and the task reaches Closeout", async () => {
  const result = await runRemoteFault("api-error");
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.errors, result.detail).toEqual([]);
  expect(result.faultedAttempts, result.detail).toBe(1);
  expect(result.retries, result.detail).toEqual([1]);
}, 60_000);

test("a usage limit while the implementer is prepared posts one action naming the agent and the reset time", async () => {
  const result = await runRemoteFault("preparation-usage-limit");
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.errors, result.detail).toEqual([]);
  expect(result.faultedAttempts, result.detail).toBe(1);
  expect(
    result.thoughts.filter((body) => body.includes("usage limit")),
    result.detail,
  ).toEqual([]);
  expect(
    result.actions.filter((body) => body.includes("usage limit is reached")),
    result.detail,
  ).toEqual([
    expect.stringMatching(
      /^Waiting for Claude: its usage limit is reached until \w{3} \d{1,2} \w{3} \d{2}:\d{2} UTC\. Paws continues on its own when the quota is free again\.$/,
    ),
  ]);
}, 60_000);

test("a runner that falls below the minimum version mid-run still finishes and reports it, and gets no new run", async () => {
  const result = await runRemoteFault("below-minimum-finish");
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.errors, result.detail).toEqual([]);
  expect(result.faultedAttempts, result.detail).toBe(1);
  expect(
    result.thoughts.some((body) => body.startsWith(BELOW_MINIMUM)),
    result.detail,
  ).toBe(false);
  expect(result.runs, result.detail).toEqual(["implement:ended"]);
  expect(result.outdated, result.detail).toBe(true);
}, 60_000);

test("a run on a runner below the minimum version is released after its limit and requeued with the reason", async () => {
  const result = await runRemoteFault("below-minimum-expired");
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.errors, result.detail).toEqual([]);
  expect(result.faultedAttempts, result.detail).toBe(1);
  expect(
    result.thoughts.filter((body) => body.startsWith(BELOW_MINIMUM)),
    result.detail,
  ).toHaveLength(1);
  expect(result.runs, result.detail).toEqual(["implement:lost", "implement:ended"]);
}, 60_000);

test("a run that passes its deadline below the counted limit recovers", async () => {
  const result = await runRemoteFault("deadline");
  expect(result.state, result.detail).toBe("merge_queue");
  expect(result.errors, result.detail).toEqual([]);
  expect(result.faultedAttempts, result.detail).toBe(1);
  expect(
    result.questions.map(({ kind, reason }) => ({ kind, reason })),
    result.detail,
  ).toEqual([]);
  expect(result.runs, result.detail).toEqual(["implement:ended"]);
  expect(result.stopCheckpoint, result.detail).toBe(true);
}, 60_000);

async function runRemoteFault(fault: Fault) {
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
  const main = await git(["--git-dir", origin, "rev-parse", "refs/heads/main"]);
  writeFileSync(join(source, "result.txt"), "candidate\n");
  await git(["-C", source, "add", "."]);
  await git(["-C", source, "commit", "-m", "Candidate"]);
  const candidateSha = await git(["-C", source, "rev-parse", "HEAD"]);
  await git(["-C", source, "push", origin, "HEAD:refs/heads/candidate"]);
  await git(["clone", "--bare", origin, mirror]);
  await git(["--git-dir", mirror, "update-ref", "refs/remotes/origin/main", main]);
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
      const tree = /^git\/trees\/([\da-f]{40})\?recursive=1$/.exec(resource);
      if (tree) {
        const entries = await git(["--git-dir", origin, "ls-tree", "-r", tree[1]!]);
        const files = entries.split("\n").map((entry) => {
          const [mode, type, sha, filePath] = entry.split(/\s+/);
          return { mode, type, sha, path: filePath };
        });
        return { status: 200, body: { tree: files } };
      }
      const blob = /^git\/blobs\/([\da-f]{40})$/.exec(resource);
      if (blob) {
        const bytes = await git(["--git-dir", origin, "cat-file", "blob", blob[1]!]);
        return {
          status: 200,
          body: { encoding: "base64", content: Buffer.from(bytes).toString("base64") },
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
  };

  const { db, close } = await tempStore();
  const now = Date.now();
  const userId = await putWorkspaceUser(db, {
    id: workspaceId(),
    linearUserId: "owner",
    name: "Owner",
    email: "owner@example.invalid",
  });
  const workspace = await consumeWorkspaceBootstrap(db, {
    id: workspaceId(),
    organizationId: "org",
    name: "Fixture",
    userId,
    tokenHash: workspaceTokenHash(await issueWorkspaceBootstrap(db, "org", now)),
    now,
  });
  await db.run((q) =>
    q.exec(
      q.orm
        .insert(q.t.workspaceRepository)
        .values({ workspaceId: workspace.id, repository: "acme/fixture", teamId: "team" }),
    ),
  );
  const runnerRow = (q: Q, values: Partial<typeof q.t.runner.$inferInsert>) =>
    q.exec(q.orm.update(q.t.runner).set(values).where(eq(q.t.runner.id, runnerId)));
  const control = createRunnerControl({
    store: db,
    authority: createFakeRunnerAuthority(),
    disconnect() {},
  });
  const enrollment = {
    name: "fixture",
    csr: fakeRunnerCsr("client"),
  };
  const owner = {
    workspaceId: workspace.id,
    userId,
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
  const hung = fault.startsWith("silent-hung");
  const clock = { held: fault.startsWith("silent") ? Date.now() : null };
  const clockNow = () => clock.held ?? Date.now();
  await boundPlacementAccounts(db);
  const work = createRunnerWork({
    store: db,
    now: clockNow,
    keyId: "fixture",
    privateKey: generateKeyPairSync("ed25519").privateKey,
    eventKey: Buffer.alloc(32, 7),
  });
  boundHeartbeat(db, work);
  const results = createRunnerResults({ store: db, work, now: clockNow });
  const health = createRunnerHealth({ store: db, work, now: clockNow });
  boundResultSubmissions(db, results, health);
  const lifecycle = createFakeLinearIssueLifecycle({
    id: "issue",
    teamId: "team",
    assigneeId: "owner",
    delegateId: "app-user",
    stateType: "started",
    projectId: "project",
  });
  const runner = {
    faulty: true,
    stale: false,
    stopped: false,
    faultedAttempts: 0,
    deferredState: null as string | null,
    heldSlots: null as number | null,
    lostBeforeLease: null as boolean | null,
    outdated: null as boolean | null,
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
  const sealed = fault.startsWith("sealed");
  // The work this fake runner names in its heartbeat, for faults where the runner reports it.
  const reporting =
    fault === "restarted" ||
    fault === "restarted-again" ||
    fault === "silent-live" ||
    fault === "below-minimum-expired" ||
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
      1,
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      reporting
        ? [...live.values()].map(({ command }) => ({
            runId: command.runId,
            generation: command.generation,
          }))
        : undefined,
      undefined,
      terminated,
    );
  const objects = createFakeRunFileObjects();
  const bundles = createRunBundles({ db, work, objects, key: randomBytes(32) });
  const publish: PublishReceipt = async (stored, { ref, expected, beforePush }) => {
    runner.pushes++;
    if (fault === "sealed-outage" && runner.pushes <= 2)
      throw new Error("GitHub git push failed with status 502");
    const tip = await gitRef(`refs/heads/${ref}`);
    // As publishStoredBundle: a branch already at the candidate is published.
    if (tip === stored.candidateSha) return;
    if (tip !== expected) throw new BranchMovedError(ref, tip);
    await beforePush({ git: (args) => git(["-C", source, ...args]) });
    await git(["--git-dir", origin, "update-ref", `refs/heads/${ref}`, stored.candidateSha!]);
    runner.branchUpdates++;
    if (fault === "sealed-ack-lost" && runner.branchUpdates === 1)
      throw new Error("GitHub git push: the connection closed before the server replied");
  };
  // The lost runner's own submission of its sealed result, with the grant it held.
  let late: (() => Promise<void>) | null = null;
  const tracker = createFakeTracker([
    {
      linearIssueId: "issue",
      identifier: "ENG-42",
      title: "Write output",
      description: null,
      subIssues: [],
    },
  ]);
  const publishLost = publicationRecoveryHandler(
    db,
    publish,
    (q, id, ws) => work.scopeSteps(q, id, ws),
    clockNow,
  );
  const recovery: typeof publishLost = async (job, context) => {
    const submit = late;
    late = null;
    await submit?.();
    return publishLost(job, context);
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
        async read(runId, generation, commandId) {
          const entry = live.get(commandId);
          if (entry?.advanced) entry.checked = true;
          if (entry?.confirmed && !entry.advanced && !entry.stuck) {
            entry.advanced = true;
            const at = clockNow() + (entry.hung ? HUNG_RUN_MS : SILENT_RUN_MS);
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
      ...(hung ? { hungRunMs: HUNG_RUN_MS } : {}),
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
        if (fault === "linear-503" && runner.faulty) {
          runner.faultedAttempts++;
          await createLinearClient({
            auth: {
              hasToken: async () => true,
              ensureFresh: async () => "synthetic-linear-token",
              forceRefresh: async () => "synthetic-linear-token",
            },
            fetch: async () => new Response("", { status: 503 }),
          }).query("query { viewer { id } }");
        }
        return { appId: "1", login: "paws[bot]", id: 1 };
      },
    });

    const jobs = new JobLoop(db, systemClock);
    if (fault !== "sealed-restart") jobs.register(PUBLICATION_RECOVERY_JOB, recovery);
    const orchestrator = attachOrchestrator({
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
      tracker,
      repositories: [{ owner: "acme", repo: "fixture", remoteUrl: GITHUB_URL }],
      publicationGitExec: unownedGitExec,
      githubMirrors: sealed,
      githubForRepository: () => binding,
      retryBaseMs: 10,
      placementPollMs: 5,
      launch() {
        return { command: "/forbidden-local-agent", args: [] };
      },
      remoteExecution: {
        agentForSession() {
          throw new Error("This fixture does not request a routing helper");
        },
        agentForItem(itemId) {
          return async (options: RunAgentOptions): Promise<RunAgentResult> => {
            if (options.role === "implementer")
              return backend.forItem(itemId)({
                ...options,
                async networkGit() {
                  throw new Error("Runner faults use the fixture GitHub API");
                },
                ...((fault === "below-minimum-expired" ||
                  fault === "deadline" ||
                  fault === "sealed-deadline" ||
                  fault === "sealed-below-minimum") &&
                runner.faultedAttempts === 0
                  ? { timeoutMs: 1_500 }
                  : {}),
              });
            const sessionId = `review-${++reviews}`;
            if (!options.prepareOnly)
              await options.onEvent?.({
                type: "session_update",
                sessionId,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "[]" },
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
    if (fault === "below-minimum-expired") {
      if (!tracker.progress.some((update) => update.body.startsWith(BELOW_MINIMUM))) return;
      runner.faulty = false;
      live.clear();
      await recordRunnerHostStatus(
        db,
        runnerId,
        { runnerVersion: CURRENT_RUNNER_RELEASE },
        Date.now(),
      );
      return;
    }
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
            errorMessage: "You've hit your session limit. Retry-After: 120",
          }
        : outage
          ? {
              ...receipt(command),
              stopReason: "error",
              errorMessage:
                "Internal error: API Error: 500 Internal server error. This is a server-side issue, usually temporary — try again in a moment.",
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
  const restart = { stopped: false, recovering: false };
  async function stopFirstWorker() {
    const recoveries = (await listJobs(db)).filter((j) => j.queue === PUBLICATION_RECOVERY_JOB);
    if (restart.stopped || recoveries.length === 0) return;
    restart.stopped = true;
    runner.stale = true;
    await worker.orchestrator.shutdown().catch(() => undefined);
    await heartbeatInstance(db, worker.instanceId, Date.now() - 2 * INSTANCE_DEAD_MS);
    const next = startWorker(await runnerFixtureInstance(db, clockNow()), true);
    next.jobs.register(
      JOB_KIND.runnerTurn,
      runnerTurnWaitHandler(db, {
        instanceId: next.instanceId,
        takeOver: (only) => {
          runner.takeOvers++;
          return takeOverGoneRuns(db, next.instanceId, Date.now(), { role: "worker", only });
        },
      }),
    );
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
    const wait = (await db.run((q) => runnerTurnWaitSteps(q, runId)))!;
    await db.transaction((q) => wakeRunnerTurnWaitSteps(q, wait, Date.now()));
  }
  async function recoverAfterAttach() {
    const runId = (await listRuns(db))[0]?.id;
    if (restart.recovering || !runId) return;
    if ((await runnerReservationHolder(db, runId, Date.now())) !== worker.instanceId) return;
    restart.recovering = true;
    worker.jobs.register(PUBLICATION_RECOVERY_JOB, recovery);
  }
  const loop = (async () => {
    while (!runner.stopped) {
      await recover();
      if (fault === "sealed-restart") await stopFirstWorker();
      if (restart.stopped) await recoverAfterAttach();
      if (sealed && Date.now() >= holdRecoveryUntil && (!restart.stopped || restart.recovering))
        await worker.jobs.tick([PUBLICATION_RECOVERY_JOB]);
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
        // A hung agent's lease is no longer renewed although the runner still names its work.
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
        const command = JSON.parse(
          Buffer.from(envelope.payload, "base64url").toString(),
        ) as RunnerCommand;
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
            errorMessage: "You've hit your session limit. Retry-After: 120",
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
            ...{ candidateSha, expectedHead: null },
            outcome,
          });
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
          if (fault === "sealed-below-minimum") {
            await recordRunnerHostStatus(db, runnerId, { runnerVersion: "0.1.0" }, Date.now());
            live.set(command.id, { command, at: Date.now(), stuck: true });
            continue;
          }
          if (fault === "sealed-refused")
            await git(["--git-dir", origin, "update-ref", `refs/heads/${branchName}`, main]);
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
          // The runner saves a checkpoint with its bundle, then is lost with the hidden ref.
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
              ...{ expectedHead: null, outcome: null },
            });
          });
          await waitFor(
            async () =>
              (await getWorkItem(db, command.itemId))?.checkpoint?.wipCommit ===
              runner.checkpointSha,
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
          // The runner ran the command for a while, then restarted and came back without it.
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
        if (fault === "silent-live" && runner.faulty) {
          // A tool call that prints nothing for longer than the silence bound, then finishes.
          runner.faultedAttempts++;
          runner.faulty = false;
          live.set(command.id, { command, at: Date.now() });
          continue;
        }
        if (hung && runner.faulty) {
          // The runner stays alive and names the command, but its agent never sends anything.
          runner.faultedAttempts++;
          runner.faulty = fault === "silent-hung-always";
          // Paws starts its silence clock when it issues the command, which a busy machine can
          // leave well before this loop picks it up, so the hung bound is measured from then.
          const entry = { command, at: command.issuedAt, hung: true, events: 0 };
          live.set(command.id, entry);
          if (fault === "silent-hung-checkpoint") {
            await checkpoint(command);
            entry.events = 1;
          }
          continue;
        }
        if (fault === "silent-unconfirmed" && runner.faulty) {
          // A runner that does not name its work keeps renewing the lease while it is silent.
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
        if (fault.startsWith("below-minimum") && runner.faulty) {
          runner.faultedAttempts++;
          await recordRunnerHostStatus(db, runnerId, { runnerVersion: "0.1.0" }, Date.now());
          if (fault === "below-minimum-expired") {
            live.set(command.id, { command, at: Date.now(), stuck: true });
            continue;
          }
          runner.faulty = false;
          runner.outdated = (
            await db.run((q) =>
              eligibleRunnersSteps(q, {
                workspaceId: workspace.id,
                teamId: "team",
                ownerUserId: userId,
                agent: "claude",
                purpose: "work",
              }),
            )
          ).some((candidate) => candidate.id === runnerId && candidate.reason === "outdated");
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
  })();

  try {
    useGitReader(
      createGitHubGitReader({
        locate: (path) => (path === mirror ? { ...binding, owner: "acme", repo: "fixture" } : null),
      }),
    );
    await worker.orchestrator.onLinearEvent({
      dedupeKey: "created:issue",
      deliveryId: null,
      source: "webhook",
      action: "created",
      sessionId: "session",
      issueId: "issue",
      activityId: null,
      actorId: null,
      body: null,
      signal: null,
      updatedAtMs: Date.now(),
      payload: "{}",
    });
    const item = (await listWorkItems(db))[0]!;
    await recordLinearInstallation(db, {
      organizationId: "org",
      oauthClientId: "app",
      appUserId: "app-user",
      sessionId: "session",
      teamId: "team",
      observedAtMs: now,
    });
    await bindLinearSessionTask(db, "session", item.delegationId, { actorId: "owner" });
    await db.run((q) =>
      q.exec(
        q.orm.update(q.t.workItem).set({ ownerUserId: userId }).where(eq(q.t.workItem.id, item.id)),
      ),
    );
    await syncItemDependencies(db, {
      itemId: item.id,
      workspaceId: workspace.id,
      expectedGeneration: 0,
      tracker,
      lifecycle,
    });
    await worker.orchestrator.reconcileExecution();
    const deadline = Date.now() + 45_000;
    while (
      Date.now() < deadline &&
      !["merge_queue", "merged", "failed", "awaiting_input"].includes(
        (await getWorkItem(db, item.id))?.state ?? "",
      )
    ) {
      const ran = await worker.jobs.tick();
      await recover();
      if (ran === null) {
        await outbox.tick();
        await Bun.sleep(10);
      }
    }
    while ((await outbox.tick()).length > 0) await outbox.idle();
    const progress = (kind: string) =>
      tracker.progress.filter((update) => update.kind === kind).map((update) => update.body);
    return {
      state: (await getWorkItem(db, item.id))?.state ?? null,
      thoughts: progress("thought"),
      actions: progress("action"),
      errors: progress("error"),
      retries: (await listJobs(db))
        .filter((job) => job.queue === JOB_KIND.resume)
        .map((job) => (job.payload as { retry?: number }).retry ?? 0),
      runs: (await listRuns(db)).map((run) => `${run.kind}:${run.status}`),
      runIds: (await listRuns(db)).map((run) => run.id),
      faultedAttempts: runner.faultedAttempts,
      deferredState: runner.deferredState,
      heldSlots: runner.heldSlots,
      lostBeforeLease: runner.lostBeforeLease,
      outdated: runner.outdated,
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
        progress: tracker.progress.map((update) => `${update.kind}: ${update.body}`),
        faultedAttempts: runner.faultedAttempts,
        takeOvers: runner.takeOvers,
      }),
    };
  } finally {
    runner.stopped = true;
    await loop;
    await worker.orchestrator.shutdown().catch(() => undefined);
    useGitReader(null);
    await close();
    rmSync(root, { recursive: true, force: true });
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
