import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "../acp";
import { FakeClock, JOB_KIND } from "../core";
import {
  JobLoop,
  OutboxDispatcher,
  applyWorkItemEvent,
  beginImplementRun,
  bindWorkItemRepository,
  enqueueJob,
  getRun,
  getWorkItem,
  insertQueuedItem,
  listJobs,
  listRebaseReturns,
  recordRebaseReturn,
  type Db,
} from "../db";
import type { GitHubClient } from "../github";
import { REBASE_CONFLICT_INSTRUCTION } from "../merge";
import { findOpenQuestion } from "../questions";
import { tempStore } from "../../test/pglite";
import {
  conflictTargetMain,
  conflictTopologyHandoff,
  conflictTopologySummary,
  conflictTopologyViolations,
  enforceConflictTopology,
  readLocalBranchTopology,
} from "./conflict-topology";
import { Orchestrator } from "./orchestrator";
import { restart } from "./operations";

const MAX_REBASE_RETURNS = 3;

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Paws Test",
  GIT_AUTHOR_EMAIL: "paws-test@example.invalid",
  GIT_COMMITTER_NAME: "Paws Test",
  GIT_COMMITTER_EMAIL: "paws-test@example.invalid",
};

function createGitRepo() {
  const dir = mkdtempSync(join(tmpdir(), "paws-conflict-topology-git-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const run = (args: string[]) => git(["-C", dir, ...args], { env: GIT_ENV });
  const commit = async (file: string, content: string, message: string) => {
    writeFileSync(join(dir, file), content);
    await run(["add", file]);
    await run(["commit", "-q", "-m", message]);
    return (await run(["rev-parse", "HEAD"])).trim().toLowerCase();
  };
  return { dir, run, commit };
}

async function createRunningItem(id = "PAS-808") {
  const { db, close } = await tempStore();
  cleanups.push(close);
  const item = await insertQueuedItem(db, { id, sessionKey: "ses-conflict", now: 1_000 });
  const { run } = await beginImplementRun(db, item.id, 1_000);
  const running = (await getWorkItem(db, item.id))!;
  return { db, item: running, runId: run.id };
}

const pendingResumes = async (db: Db) =>
  (await listJobs(db)).filter((job) => job.queue === JOB_KIND.resume && job.status === "pending");

describe("conflictTopologyViolations and handoff", () => {
  const targetMain = "a".repeat(40);
  const oldBase = "b".repeat(40);
  const mergeSha = "c".repeat(40);

  test("clean single-commit or empty rebased branch has no violations", () => {
    expect(
      conflictTopologyViolations(
        { rebasedOntoMain: true, mergeCommits: [], commits: 1, base: targetMain },
        targetMain,
      ),
    ).toEqual([]);
    expect(
      conflictTopologyViolations(
        { rebasedOntoMain: true, mergeCommits: [], commits: 0, base: targetMain },
        targetMain,
      ),
    ).toEqual([]);
  });

  test("reports merge commits with exact commit SHA and recovery instructions", () => {
    const violations = conflictTopologyViolations(
      { rebasedOntoMain: true, mergeCommits: [mergeSha], commits: 2, base: targetMain },
      targetMain,
    );
    expect(violations).toEqual([
      { kind: "merge_commits", commits: [mergeSha] },
      { kind: "multiple_commits", count: 2 },
    ]);
    const handoff = conflictTopologyHandoff(violations);
    expect(handoff).toContain(`\`${mergeSha.slice(0, 7)}\``);
    expect(handoff).toContain("Do not run `git merge`");
    expect(handoff).toContain("git reset --soft origin/main");
    expect(handoff).toContain(REBASE_CONFLICT_INSTRUCTION);
  });

  test("reports branch still based on older main", () => {
    const violations = conflictTopologyViolations(
      { rebasedOntoMain: false, mergeCommits: [], commits: 1, base: oldBase },
      targetMain,
    );
    expect(violations).toEqual([{ kind: "not_rebased", targetMain, actualBase: oldBase }]);
    const handoff = conflictTopologyHandoff(violations);
    expect(handoff).toContain(`\`${oldBase.slice(0, 7)}\``);
    expect(handoff).toContain(`\`${targetMain.slice(0, 7)}\``);
    expect(handoff).toContain("git rebase origin/main");
    expect(handoff).toContain(REBASE_CONFLICT_INSTRUCTION);
  });

  test("reports multiple linear commits above main", () => {
    const violations = conflictTopologyViolations(
      { rebasedOntoMain: true, mergeCommits: [], commits: 3, base: targetMain },
      targetMain,
    );
    expect(violations).toEqual([{ kind: "multiple_commits", count: 3 }]);
    const handoff = conflictTopologyHandoff(violations);
    expect(handoff).toContain("3 commits above `origin/main`");
    expect(handoff).toContain("git reset --soft $(git merge-base HEAD origin/main)");
    expect(conflictTopologySummary(violations)).toBe("3 commits instead of 1");
  });
});

describe("readLocalBranchTopology (real git)", () => {
  test("detects merge commits, stale bases, multiple commits, and clean single-commit rebases", async () => {
    const repo = createGitRepo();
    await repo.run(["init", "-q", "-b", "main"]);
    const m0 = await repo.commit("base.txt", "base\n", "Initial main");

    await repo.run(["checkout", "-q", "-b", "paws/feature"]);
    const branchCommit = await repo.commit("feature.txt", "feature\n", "Add feature");

    await repo.run(["checkout", "-q", "main"]);
    const m1 = await repo.commit("main.txt", "main-1\n", "Move main");
    await repo.run(["update-ref", "refs/remotes/origin/main", m1]);

    // 1. Not rebased (still on m0)
    expect(await readLocalBranchTopology(repo.dir, branchCommit, m1)).toEqual({
      rebasedOntoMain: false,
      mergeCommits: [],
      commits: 1,
      base: m0,
    });

    // 2. Agent merges origin/main instead of rebasing
    await repo.run(["checkout", "-q", "paws/feature"]);
    await repo.run(["merge", "-q", "--no-ff", "--no-edit", m1]);
    const mergedHead = (await repo.run(["rev-parse", "HEAD"])).trim().toLowerCase();
    expect(await readLocalBranchTopology(repo.dir, mergedHead, m1)).toEqual({
      rebasedOntoMain: true,
      mergeCommits: [mergedHead],
      commits: 2,
      base: m1,
    });

    // 3. Rebased cleanly onto m1, but with 2 commits
    await repo.run(["reset", "-q", "--hard", m1]);
    await repo.commit("feature.txt", "part-1\n", "Part 1");
    const twoCommitHead = await repo.commit("feature.txt", "part-2\n", "Part 2");
    expect(await readLocalBranchTopology(repo.dir, twoCommitHead, m1)).toEqual({
      rebasedOntoMain: true,
      mergeCommits: [],
      commits: 2,
      base: m1,
    });

    // 4. Squashed single-commit clean rebase onto m1
    await repo.run(["reset", "-q", "--soft", m1]);
    await repo.run(["commit", "-q", "-m", "Squashed feature"]);
    const cleanHead = (await repo.run(["rev-parse", "HEAD"])).trim().toLowerCase();
    expect(await readLocalBranchTopology(repo.dir, cleanHead, m1)).toEqual({
      rebasedOntoMain: true,
      mergeCommits: [],
      commits: 1,
      base: m1,
    });

    // 5. Main advances further with a merge commit m2 while cleanHead stays rebased on m1 -> still clean
    await repo.run(["checkout", "-q", "-b", "side", m1]);
    const side = await repo.commit("side.txt", "side\n", "Side PR");
    await repo.run(["checkout", "-q", "main"]);
    await repo.commit("other.txt", "other\n", "Other main");
    await repo.run(["merge", "-q", "--no-ff", "--no-edit", side]);
    const m2 = (await repo.run(["rev-parse", "HEAD"])).trim().toLowerCase();
    await repo.run(["update-ref", "refs/remotes/origin/main", m2]);
    expect(await readLocalBranchTopology(repo.dir, cleanHead, m1)).toEqual({
      rebasedOntoMain: true,
      mergeCommits: [],
      commits: 1,
      base: m1,
    });

    // 6. Branch rebased onto m2 (which is itself a merge commit on main) -> main's merge commit is not flagged
    await repo.run(["checkout", "-q", "paws/feature"]);
    await repo.run(["rebase", "-q", m2]);
    const rebasedOnM2 = (await repo.run(["rev-parse", "HEAD"])).trim().toLowerCase();
    expect(await readLocalBranchTopology(repo.dir, rebasedOnM2, m1)).toEqual({
      rebasedOntoMain: true,
      mergeCommits: [],
      commits: 1,
      base: m2,
    });

    // 7. Unknown targetMain fails safely with null
    expect(await readLocalBranchTopology(repo.dir, rebasedOnM2, "9".repeat(40))).toBeNull();
  });
});

describe("enforceConflictTopology", () => {
  const targetMain = "1".repeat(40);
  const oldBase = "2".repeat(40);
  const head = "3".repeat(40);
  const mergeSha = "4".repeat(40);

  test("rejects a merge commit, restarts with reason conflict, and records rebase return", async () => {
    const { db, item, runId } = await createRunningItem();
    const result = await enforceConflictTopology(db, {
      item,
      runId,
      sessionId: "ses-conflict",
      head,
      targetMain,
      topology: { rebasedOntoMain: true, mergeCommits: [mergeSha], commits: 2, base: targetMain },
      now: 2_000,
    });

    expect(result.outcome).toBe("restarted");
    expect(result.violations.map((v) => v.kind)).toEqual(["merge_commits", "multiple_commits"]);
    expect((await getWorkItem(db, item.id))?.state).toBe("queued");
    expect((await getRun(db, runId))?.status).toBe("ended");

    const resumes = await pendingResumes(db);
    expect(resumes).toHaveLength(1);
    const payload = resumes[0]!.payload as { reason: string; handoff: string };
    expect(payload.reason).toBe("conflict");
    expect(payload.handoff).toContain(`\`${mergeSha.slice(0, 7)}\``);
    expect(payload.handoff).toContain("Do not run `git merge`");
    expect(payload.handoff).toContain("git reset --soft origin/main");
    expect(payload.handoff).toContain(REBASE_CONFLICT_INSTRUCTION);

    expect(await listRebaseReturns(db, item.id, 0)).toMatchObject([
      { reason: "merge", base: targetMain },
    ]);
    expect(await findOpenQuestion(db, "ses-conflict")).toBeNull();
  });

  test("rejects a branch that was not rebased onto main with the specific violation", async () => {
    const { db, item, runId } = await createRunningItem();
    const result = await enforceConflictTopology(db, {
      item,
      runId,
      sessionId: "ses-conflict",
      head,
      targetMain,
      topology: { rebasedOntoMain: false, mergeCommits: [], commits: 1, base: oldBase },
      now: 2_000,
    });

    expect(result.outcome).toBe("restarted");
    expect(result.violations).toEqual([{ kind: "not_rebased", targetMain, actualBase: oldBase }]);
    const [resume] = await pendingResumes(db);
    const payload = resume!.payload as { reason: string; handoff: string };
    expect(payload.reason).toBe("conflict");
    expect(payload.handoff).toContain(`\`${oldBase.slice(0, 7)}\``);
    expect(payload.handoff).toContain(`\`${targetMain.slice(0, 7)}\``);
    expect(payload.handoff).toContain("git rebase origin/main");
  });

  test("passes a cleanly rebased single-commit branch without restarting", async () => {
    const { db, item, runId } = await createRunningItem();
    const result = await enforceConflictTopology(db, {
      item,
      runId,
      sessionId: "ses-conflict",
      head,
      targetMain,
      topology: { rebasedOntoMain: true, mergeCommits: [], commits: 1, base: targetMain },
      now: 2_000,
    });

    expect(result).toEqual({ outcome: "ok", violations: [] });
    expect((await getWorkItem(db, item.id))?.state).toBe("running");
    expect((await getRun(db, runId))?.status).toBe("active");
    expect(await pendingResumes(db)).toEqual([]);
    expect(await listRebaseReturns(db, item.id, 0)).toEqual([]);
  });

  test("exhausting the rebase budget escalates cleanly to rebase_budget_spent instead of looping", async () => {
    const { db, item, runId } = await createRunningItem();
    for (let attempt = 0; attempt < MAX_REBASE_RETURNS; attempt++) {
      const current = (await getWorkItem(db, item.id))!;
      const restarted = await enforceConflictTopology(db, {
        item: current,
        runId,
        sessionId: "ses-conflict",
        head,
        targetMain,
        topology: { rebasedOntoMain: true, mergeCommits: [mergeSha], commits: 2, base: targetMain },
        now: 2_000 + attempt,
      });
      expect(restarted.outcome).toBe("restarted");
      await applyWorkItemEvent(db, item.id, "dispatched");
    }

    // Fourth violation hits the spent budget and asks the team.
    const fourthItem = (await getWorkItem(db, item.id))!;
    const escalated = await enforceConflictTopology(db, {
      item: fourthItem,
      runId,
      sessionId: "ses-conflict",
      head,
      targetMain,
      topology: { rebasedOntoMain: true, mergeCommits: [mergeSha], commits: 2, base: targetMain },
      now: 5_000,
    });

    expect(escalated.outcome).toBe("asked");
    expect((await getWorkItem(db, item.id))?.state).toBe("awaiting_input");
    expect((await getRun(db, runId))?.status).toBe("ended");
    expect(await findOpenQuestion(db, "ses-conflict")).toMatchObject({
      reason: "rebase_budget_spent",
      body: expect.stringContaining(`after ${MAX_REBASE_RETURNS} attempts`),
    });
    expect((await findOpenQuestion(db, "ses-conflict"))?.body).toContain("merge commit");
    expect(await listRebaseReturns(db, item.id, 0)).toHaveLength(MAX_REBASE_RETURNS);
  });

  test("conflictTargetMain skips push conflicts and resolves target main from latest rebase return", async () => {
    const { db, item } = await createRunningItem();
    const pushJobId = await enqueueJob(db, {
      queue: JOB_KIND.resume,
      payload: { itemId: item.id, reason: "conflict" },
      now: 1_100,
    });
    await recordRebaseReturn(db, {
      itemId: item.id,
      jobId: pushJobId,
      candidate: null,
      reason: "push",
      base: null,
      files: ["a.ts"],
      recordedAt: 1_100,
    });
    expect(await conflictTargetMain(db, item.id, targetMain)).toEqual({
      skip: true,
      targetMain: null,
    });

    const mergeJobId = await enqueueJob(db, {
      queue: JOB_KIND.resume,
      payload: { itemId: item.id, reason: "conflict" },
      now: 1_200,
    });
    await recordRebaseReturn(db, {
      itemId: item.id,
      jobId: mergeJobId,
      candidate: head,
      reason: "merge",
      base: targetMain,
      files: null,
      recordedAt: 1_200,
    });
    expect(await conflictTargetMain(db, item.id, oldBase)).toEqual({
      skip: false,
      targetMain,
    });
  });
});

describe("Orchestrator.checkConflictBranchTopology (mirror and mirror-free modes)", () => {
  async function createOrchestratorFixture(options: {
    storedCandidates?: boolean;
    githubClient?: GitHubClient;
  }) {
    const root = mkdtempSync(join(tmpdir(), "paws-conflict-orch-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const { db, close } = await tempStore();
    cleanups.push(close);
    const clock = new FakeClock(10_000);
    const lines: string[] = [];
    const orchestrator = new Orchestrator({
      store: db,
      clock,
      jobs: new JobLoop(db, clock),
      outbox: new OutboxDispatcher(db, clock),
      pawsRoot: root,
      journal: (line) => lines.push(line),
      ...(options.storedCandidates
        ? {
            remoteExecution: {} as NonNullable<
              ConstructorParameters<typeof Orchestrator>[0]["remoteExecution"]
            >,
            githubMirrors: false,
          }
        : {}),
      ...(options.githubClient
        ? {
            githubForRepository: () => ({
              appId: "1",
              installationId: "2",
              privateKeyPem: "unused",
              tokenProvider: { mode: "token", tokenFor: async () => "fake-token" },
              client: options.githubClient!,
            }),
          }
        : {}),
    });
    cleanups.push(() => orchestrator.shutdown());
    const item = await insertQueuedItem(db, {
      id: "PAS-909",
      sessionKey: "ses-orch",
      now: clock.now(),
    });
    await bindWorkItemRepository(db, item.id, {
      owner: "acme",
      repo: "widgets",
      remoteUrl: "https://github.com/acme/widgets.git",
    });
    const { run } = await beginImplementRun(db, item.id, clock.now());
    const running = (await getWorkItem(db, item.id))!;
    return { db, orchestrator, item: running, runId: run.id, lines };
  }

  test("local mode rejects merge commits and passes cleanly rebased single-commit branches", async () => {
    const repo = createGitRepo();
    await repo.run(["init", "-q", "-b", "main"]);
    await repo.commit("base.txt", "base\n", "Initial main");
    await repo.run(["checkout", "-q", "-b", "paws/pas-909"]);
    await repo.commit("work.txt", "work\n", "Feature work");
    await repo.run(["checkout", "-q", "main"]);
    const m1 = await repo.commit("main.txt", "moved\n", "Main moved");
    await repo.run(["update-ref", "refs/remotes/origin/main", m1]);

    // Merge commit on branch -> rejected & restarted.
    await repo.run(["checkout", "-q", "paws/pas-909"]);
    await repo.run(["merge", "-q", "--no-ff", "--no-edit", m1]);
    const mergedHead = (await repo.run(["rev-parse", "HEAD"])).trim().toLowerCase();

    const f = await createOrchestratorFixture({});
    const okMerged = await f.orchestrator["checkConflictBranchTopology"](
      f.item,
      f.runId,
      repo.dir,
      mergedHead,
      m1,
      new AbortController().signal,
    );
    expect(okMerged).toBe(false);
    expect((await getWorkItem(f.db, f.item.id))?.state).toBe("queued");
    expect(
      f.lines.some((line) => line.includes("conflict-fix turn") && line.includes("merge commit")),
    ).toBe(true);

    // Next turn fixes it: single linear commit on top of m1 -> passes!
    await applyWorkItemEvent(f.db, f.item.id, "dispatched");
    const nextItem = (await getWorkItem(f.db, f.item.id))!;
    await repo.run(["reset", "-q", "--soft", m1]);
    await repo.run(["commit", "-q", "-m", "Clean squashed work"]);
    const cleanHead = (await repo.run(["rev-parse", "HEAD"])).trim().toLowerCase();

    const okClean = await f.orchestrator["checkConflictBranchTopology"](
      nextItem,
      f.runId,
      repo.dir,
      cleanHead,
      m1,
      new AbortController().signal,
    );
    expect(okClean).toBe(true);
    expect((await getWorkItem(f.db, f.item.id))?.state).toBe("running");
  });

  test("mirror-free (storedCandidates) mode enforces topology via GitHub compare API", async () => {
    const targetMain = "a".repeat(40);
    const oldMain = "b".repeat(40);
    const mergeHead = "c".repeat(40);
    const cleanHead = "d".repeat(40);

    const calls: string[] = [];
    const responses = new Map<string, unknown>([
      [
        `/repos/acme/widgets/compare/main...${mergeHead}?per_page=100&page=1`,
        {
          status: "ahead",
          ahead_by: 2,
          total_commits: 2,
          merge_base_commit: { sha: targetMain },
          commits: [
            { sha: "e".repeat(40), parents: [{ sha: oldMain }] },
            { sha: mergeHead, parents: [{ sha: "e".repeat(40) }, { sha: targetMain }] },
          ],
        },
      ],
      [
        `/repos/acme/widgets/compare/main...${cleanHead}?per_page=100&page=1`,
        {
          status: "ahead",
          ahead_by: 1,
          total_commits: 1,
          merge_base_commit: { sha: targetMain },
          commits: [{ sha: cleanHead, parents: [{ sha: targetMain }] }],
        },
      ],
    ]);

    const f = await createOrchestratorFixture({
      storedCandidates: true,
      githubClient: {
        request: async (req) => {
          calls.push(req.path);
          return { status: 200, body: responses.get(req.path) };
        },
      },
    });

    // Merge commit rejected via GitHub compare API.
    const okMerged = await f.orchestrator["checkConflictBranchTopology"](
      f.item,
      f.runId,
      "/nonexistent/mirror",
      mergeHead,
      targetMain,
      new AbortController().signal,
    );
    expect(okMerged).toBe(false);
    expect((await getWorkItem(f.db, f.item.id))?.state).toBe("queued");

    // Clean rebased single commit accepted via GitHub compare API.
    await applyWorkItemEvent(f.db, f.item.id, "dispatched");
    const nextItem = (await getWorkItem(f.db, f.item.id))!;
    const okClean = await f.orchestrator["checkConflictBranchTopology"](
      nextItem,
      f.runId,
      "/nonexistent/mirror",
      cleanHead,
      targetMain,
      new AbortController().signal,
    );
    expect(okClean).toBe(true);
    expect((await getWorkItem(f.db, f.item.id))?.state).toBe("running");
    expect(calls).toEqual([
      `/repos/acme/widgets/compare/main...${mergeHead}?per_page=100&page=1`,
      `/repos/acme/widgets/compare/main...${cleanHead}?per_page=100&page=1`,
    ]);
  });

  test("normal (non-conflict) turns proceed to verify even with a merge commit or multiple commits, while conflict turns are enforced end-to-end in runItem", async () => {
    const bare = mkdtempSync(join(tmpdir(), "paws-conflict-bare-"));
    cleanups.push(() => rmSync(bare, { recursive: true, force: true }));
    const seed = createGitRepo();
    await seed.run(["init", "-q", "-b", "main"]);
    await seed.commit("base.txt", "base\n", "Initial main");
    await git(["clone", "-q", "--bare", seed.dir, bare], { env: GIT_ENV });

    // Move main on bare so origin/main has an extra commit m1.
    const m1 = await seed.commit("main.txt", "main-1\n", "Main moved");
    await seed.run(["push", "-q", bare, "main"]);
    // Also remember initial main m0.
    const m0 = (await seed.run(["rev-parse", "HEAD~1"])).trim().toLowerCase();

    async function runTurn(options: {
      conflictRestart: boolean;
      act: (worktree: string) => Promise<void>;
    }) {
      const root = mkdtempSync(join(tmpdir(), "paws-conflict-runitem-"));
      cleanups.push(() => rmSync(root, { recursive: true, force: true }));
      const { db, close } = await tempStore();
      cleanups.push(close);
      const clock = new FakeClock(20_000);
      const verified: string[] = [];
      const lines: string[] = [];
      const orchestrator = new Orchestrator({
        store: db,
        clock,
        jobs: new JobLoop(db, clock),
        outbox: new OutboxDispatcher(db, clock),
        pawsRoot: root,
        journal: (line) => lines.push(line),
        repositories: [{ owner: "acme", repo: "widgets", remoteUrl: bare }],
      });
      cleanups.push(() => orchestrator.shutdown());
      orchestrator["prepareConversation"] = async () => ({
        replies: "",
        promptRunner: async (input) => {
          await options.act(input.worktreePath);
          return {
            role: "implementer",
            stopReason: "end_turn",
            agentExited: true,
            cancelled: false,
            timedOut: false,
            authRequired: false,
            identity: { session: "ses-agent", model: "test-model", provider: "test" },
          };
        },
      });
      orchestrator["preflight"] = async () => {};
      orchestrator["adoptBranchArrivals"] = async () => "";
      orchestrator["verify"] = async (_item, _worktree, _base, head) => {
        verified.push(head);
      };

      const item = await insertQueuedItem(db, {
        id: "PAS-910",
        sessionKey: "ses-runitem",
        now: clock.now(),
      });
      await bindWorkItemRepository(db, item.id, {
        owner: "acme",
        repo: "widgets",
        remoteUrl: bare,
      });
      if (options.conflictRestart) {
        const { run } = await beginImplementRun(db, item.id, clock.now());
        const running = (await getWorkItem(db, item.id))!;
        const jobId = await restart(db, running, {
          reason: "conflict",
          body: REBASE_CONFLICT_INSTRUCTION,
          now: clock.now() + 1,
          fix: { triggers: { base: m1 }, headBefore: m0 },
        });
        await recordRebaseReturn(db, {
          itemId: item.id,
          jobId: jobId!,
          candidate: m0,
          reason: "merge",
          base: m1,
          files: null,
          recordedAt: clock.now() + 1,
        });
        await applyWorkItemEvent(db, item.id, "dispatched");
        expect(run.id).toBeTruthy();
      } else {
        await applyWorkItemEvent(db, item.id, "dispatched");
      }
      const running = (await getWorkItem(db, item.id))!;
      await orchestrator["runItem"](
        running,
        options.conflictRestart ? REBASE_CONFLICT_INSTRUCTION : undefined,
      );
      return { db, itemId: item.id, verified, lines };
    }

    const worktreeMergeCommit = async (worktree: string) => {
      const wt = (args: string[]) => git(["-C", worktree, ...args], { env: GIT_ENV });
      await wt(["reset", "-q", "--hard", m0]);
      writeFileSync(join(worktree, "work.txt"), "work\n");
      await wt(["add", "work.txt"]);
      await wt(["commit", "-q", "-m", "Old branch commit"]);
      await wt(["merge", "-q", "--no-ff", "--no-edit", "origin/main"]);
    };

    // 1. Normal (non-conflict) turn with a merge commit -> NOT rejected, reaches verify().
    const normal = await runTurn({ conflictRestart: false, act: worktreeMergeCommit });
    expect(normal.verified, normal.lines.join("\n")).toHaveLength(1);
    expect(await pendingResumes(normal.db)).toEqual([]);

    // 2. Conflict-fix turn with a merge commit -> rejected BEFORE verify(), restarted with reason "conflict".
    const mergedConflict = await runTurn({ conflictRestart: true, act: worktreeMergeCommit });
    expect(mergedConflict.verified).toEqual([]);
    expect((await getWorkItem(mergedConflict.db, mergedConflict.itemId))?.state).toBe("queued");
    const restarts = await pendingResumes(mergedConflict.db);
    expect(
      restarts.some((job) =>
        String((job.payload as { handoff?: string }).handoff).includes("Do not run `git merge`"),
      ),
    ).toBe(true);

    // 3. Conflict-fix turn with a clean single-commit rebase onto origin/main -> reaches verify().
    const cleanConflict = await runTurn({
      conflictRestart: true,
      act: async (worktree) => {
        const wt = (args: string[]) => git(["-C", worktree, ...args], { env: GIT_ENV });
        await wt(["reset", "-q", "--hard", "origin/main"]);
        writeFileSync(join(worktree, "work.txt"), "clean\n");
        await wt(["add", "work.txt"]);
        await wt(["commit", "-q", "-m", "Clean rebased work"]);
      },
    });
    expect(cleanConflict.verified).toHaveLength(1);
  });
});
