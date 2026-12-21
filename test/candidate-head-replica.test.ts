import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, test } from "bun:test";
import {
  candidateRef,
  ensureBareMirror,
  ensureCandidateRef,
  mirrorPath,
  restoreCandidateRef,
  runAgent,
  type RunAgentOptions,
  type RunAgentResult,
} from "../src/acp";
import { createCloseoutSession, workspacePolicyFiles } from "../src/closeout-spec";
import { JOB_KIND, type Clock } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  getItemCandidate,
  getRun,
  getWorkItem,
  listWorkItems,
  postgresDb,
  putWorkspaceUser,
  recordCiRerun,
  recordItemCandidate,
  saveCheckpoint,
  syncWorkspaceMember,
  type Db,
  type PgliteDb,
} from "../src/db";
import {
  CI_TEST_SHARDS,
  createFakeCiRuns,
  createFakeGitHub,
  defaultGitExec,
  type FakeCiRun,
  GitCommandError,
  pushBranch,
  type GitExec,
} from "../src/github";
import { createFakeTracker, type AcceptedLinearEvent } from "../src/linear";
import { attachOrchestrator, itemPathId, type AgentLaunch } from "../src/loop";
import { findOpenQuestion } from "../src/questions";
import { githubClient } from "./e2e-harness";
import { workspaceAdmission } from "./fake-workspace";
import { seed as seedRows } from "./pglite-fixtures";
import { cloneRunner, runnerCheckout } from "./helpers";
import { pgliteDb } from "./pglite";
import { waitFor } from "./wait-for";

const exec = promisify(execFile);
const fakeAgent = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

const repository = { owner: "acme", repo: "app" };
const CHECKPOINT_MAIN = "f".repeat(40);

async function git(...args: string[]): Promise<string> {
  return (await exec("git", args)).stdout.trim();
}

function instance(input: {
  root: string;
  name: string;
  bare: string;
  shared: PgliteDb;
  checksRuns: string[];
  checkpointAtCheck?: unknown[];
  journal?: (line: string) => void;
  publicationGitExec?: GitExec;
  ciRuns?: FakeCiRun[];
  cancelFirstCiRun?: boolean;
}) {
  const pawsRoot = path.join(input.root, input.name);
  const home = path.join(input.root, `${input.name}-home`);
  const db = postgresDb(input.shared);
  const clock: Clock = { now: () => Date.now(), mono: () => Math.floor(performance.now()) };
  const jobs = new JobLoop(db, clock);
  const outbox = new OutboxDispatcher(db, clock);
  const tracker = createFakeTracker([
    {
      linearIssueId: "issue",
      identifier: "ACME-7",
      title: "Settings screen",
      description: null,
      subIssues: [],
    },
  ]);
  const clone = cloneRunner(repository, async (options): Promise<RunAgentResult> => {
    if (options.checkpoint !== false) return runAgent(options);
    input.checkpointAtCheck?.push((await listWorkItems(db))[0]?.checkpoint);
    input.checksRuns.push(
      `${input.name}:${await git("-C", options.worktreePath, "rev-parse", "HEAD")}`,
    );
    const session = createCloseoutSession(options.worktreePath, {
      policy: async () => workspacePolicyFiles(options.worktreePath),
      ...(options.closeoutRulesFirst ? { rulesFirst: true } : {}),
    });
    const listed = JSON.parse(await session.report()) as { pending: string[] };
    for (const id of listed.pending) await session.run(id);
    return {
      role: "implementer",
      stopReason: "end_turn",
      timedOut: false,
      cancelled: false,
      authRequired: false,
      agentExited: true,
      closeoutReport: await session.report({ probes: true }),
    };
  });
  // Stands in for the runner backend's import: the runner pushed its branch to GitHub, and the
  // control plane moved the candidate ref and recorded it.
  const runner = async (options: RunAgentOptions): Promise<RunAgentResult> => {
    const result = await clone(options);
    if (options.role !== "implementer" || options.checkpoint === false) return result;
    const item = (await listWorkItems(db))[0]!;
    const mirror = mirrorPath(options.pawsRoot, repository.owner, repository.repo);
    const sha = await git("--git-dir", mirror, "rev-parse", candidateRef(options.itemId));
    await git(
      "--git-dir",
      mirror,
      "push",
      "-q",
      input.bare,
      `${sha}:refs/heads/${item.branchName}`,
    );
    await recordItemCandidate(db, {
      itemId: item.id,
      sha,
      branch: item.branchName,
      recordedAt: Date.now(),
    });
    if (input.checkpointAtCheck)
      await saveCheckpoint(db, item.id, {
        ...(await getWorkItem(db, item.id))!.checkpoint!,
        checkpointMain: { sha, main: CHECKPOINT_MAIN },
      });
    return result;
  };
  const launch: AgentLaunch = (launched) => {
    const scriptPath = path.join(input.root, `script-${crypto.randomUUID()}.json`);
    writeFileSync(
      scriptPath,
      JSON.stringify({
        steps: [
          {
            type: "fs_write",
            path: path.join(runnerCheckout(pawsRoot, launched.itemId), "feature.txt"),
            content: "new\n",
          },
          { type: "end", stopReason: "end_turn" },
        ],
      }),
    );
    return { command: process.execPath, args: [fakeAgent, "", scriptPath], env: process.env };
  };
  const github = createFakeGitHub();
  const client = githubClient(input.bare, github, [], repository);
  const ciRuns = createFakeCiRuns(input.ciRuns);
  const githubPaths: string[] = [];
  let rerunPosts = 0;
  let readsAfterPost = 0;
  const orchestrator = attachOrchestrator({
    store: db,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    clock,
    pawsRoot,
    home,
    tracker,
    publicUrl: "https://paws.example",
    repositories: [{ ...repository, remoteUrl: input.bare }],
    githubForRepository: () => ({
      appId: "1",
      installationId: "2",
      privateKeyPem: privateKey as string,
      client: {
        async request(request) {
          githubPaths.push(request.path);
          const head = /head_sha=(\w+)/.exec(request.path)?.[1];
          if (request.path.endsWith("/actions/runs/7/rerun-failed-jobs")) {
            rerunPosts++;
            return { status: 201, body: {} };
          }
          if (head && request.path.includes("event=push") && rerunPosts && ++readsAfterPost === 1) {
            const run = ciRuns.runs[0]!;
            run.run_attempt = 2;
            run.conclusion = "success";
            run.jobs = CI_TEST_SHARDS.map((name) => ({
              name,
              status: "completed",
              conclusion: "success",
            }));
          }
          if (input.cancelFirstCiRun && head && ciRuns.runs.length === 0)
            ciRuns.runs.push({
              id: 7,
              head_sha: head,
              head_branch: "paws-ci/acme-7",
              conclusion: "cancelled",
            });
          return ciRuns.respond(request) ?? client.request(request);
        },
      },
    }),
    launch,
    remoteExecution: { agentForItem: () => runner, agentForSession: () => runAgent },
    ciRecheckWait: { pollMs: 10, maxWaitMs: 50 },
    ...(input.journal ? { journal: input.journal } : {}),
    ...(input.publicationGitExec ? { publicationGitExec: input.publicationGitExec } : {}),
  });
  const flush = async () => {
    for (let round = 0; round < 20; round++) {
      const claimed = await outbox.tick();
      await outbox.idle();
      if (claimed.length === 0) return;
    }
  };
  return {
    pawsRoot,
    db,
    jobs,
    tracker,
    github,
    orchestrator,
    flush,
    githubPaths,
    rerunPosts: () => rerunPosts,
  };
}

test.each(["missing", "stale"])(
  "replica restores a %s candidate ref",
  async (cache) => {
    const root = await mkdtemp(path.join(tmpdir(), "paws-candidate-replica-"));
    const checkMark = path.join(root, "check-ran");
    const bare = await originWithPolicy(root, checkMark);
    const shared = await pgliteDb();
    const checksRuns: string[] = [];
    const a = instance({ root, name: "a", bare, shared, checksRuns });
    const b = instance({ root, name: "b", bare, shared, checksRuns });
    try {
      await a.orchestrator.onLinearEvent(created());
      await seedRows(a.db, (q) => q.orm.update(q.t.workItem).set({ delegatedBy: "delegator-1" }));
      const turn = a.jobs.tick();
      await attachRunnerLease(a.db);
      await turn;
      await a.flush();

      const item = (await listWorkItems(b.db))[0]!;
      expect((await getWorkItem(b.db, item.id))?.state).toBe("awaiting_input");
      const recorded = (await getItemCandidate(b.db, item.id))!;
      expect(recorded.branch).toBe(item.branchName);
      expect(checksRuns).toEqual([`a:${recorded.sha}`]);

      const mirrorB = mirrorPath(b.pawsRoot, repository.owner, repository.repo);
      if (cache === "stale") {
        await ensureBareMirror({ ...repository, remoteUrl: bare, pawsRoot: b.pawsRoot });
        const main = await git("--git-dir", mirrorB, "rev-parse", "main");
        expect(main).not.toBe(recorded.sha);
        const ref = await git(
          "--git-dir",
          mirrorPath(a.pawsRoot, repository.owner, repository.repo),
          "for-each-ref",
          "--format=%(refname)",
          "refs/paws/candidates",
        );
        await git("--git-dir", mirrorB, "update-ref", ref, main);
      }

      // B has none of A's run files: the run's agent profile and candidate come from the database.
      expect(existsSync(path.join(b.pawsRoot, "runs", item.currentRunId!))).toBe(false);
      const question = (await findOpenQuestion(b.db, "ses_1"))!;
      expect(
        await b.orchestrator.decideLinkAsk({
          questionId: question.id,
          decision: "approve",
          note: "The field moved to a new route.",
          answeredBy: "delegator-1",
          actor: { workspaceId: "ws-1", userId: "user-1", name: "Owner" },
        }),
      ).toBe("answered");
      while ((await b.jobs.tick([JOB_KIND.reverify])) !== null);
      await b.flush();

      expect(checksRuns).toEqual([`a:${recorded.sha}`, `b:${recorded.sha}`]);
      expect(
        await git(
          "--git-dir",
          mirrorB,
          "for-each-ref",
          "--format=%(objectname)",
          "refs/paws/candidates",
        ),
      ).toBe(recorded.sha);
      expect((await getWorkItem(b.db, item.id))?.state).toBe("merge_queue");
      expect(b.github.opened).toEqual([]);

      const [candidate] = (
        await git(
          "--git-dir",
          mirrorB,
          "for-each-ref",
          "--format=%(refname)",
          "refs/paws/candidates",
        )
      ).split("\n");
      if (cache === "missing") await git("--git-dir", mirrorB, "update-ref", "-d", candidate!);
      else
        await git(
          "--git-dir",
          mirrorB,
          "update-ref",
          candidate!,
          await git("--git-dir", mirrorB, "rev-parse", "main"),
        );
      const atOpen: string[][] = [];
      const open = b.github.open.bind(b.github);
      b.github.open = async (input) => {
        atOpen.push([
          await git("--git-dir", mirrorB, "rev-parse", candidate!),
          await git("--git-dir", bare, "rev-parse", `refs/heads/${input.head}`),
        ]);
        return open(input);
      };

      for (
        let tick = 0;
        tick < 20 && (await getWorkItem(b.db, item.id))?.state !== "merged";
        tick++
      ) {
        await b.jobs.tick();
        await b.flush();
      }
      expect((await getWorkItem(b.db, item.id))?.state).toBe("merged");
      expect(atOpen).toEqual([[recorded.sha, recorded.sha]]);
      expect(b.github.merged.map((merge) => merge.expectedHeadSha)).toEqual([recorded.sha]);
      expect(a.github.merged).toEqual([]);
    } finally {
      await a.orchestrator.shutdown();
      await b.orchestrator.shutdown();
      await shared.$client.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  120_000,
);

test("verification keeps the runner checkpoint's main", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paws-candidate-checkpoint-"));
  const bare = await originWithPolicy(root, path.join(root, "check-ran"));
  const shared = await pgliteDb();
  const checkpointAtCheck: unknown[] = [];
  const a = instance({ root, name: "a", bare, shared, checksRuns: [], checkpointAtCheck });
  try {
    await a.orchestrator.onLinearEvent(created());
    const turn = a.jobs.tick();
    await attachRunnerLease(a.db);
    await turn;
    const sha = (await getItemCandidate(a.db, (await listWorkItems(a.db))[0]!.id))!.sha;
    expect(checkpointAtCheck).toEqual([
      expect.objectContaining({
        phase: "verifying",
        wipCommit: sha,
        checkpointMain: { sha, main: CHECKPOINT_MAIN },
      }),
    ]);
  } finally {
    await a.orchestrator.shutdown();
    await shared.$client.close();
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);

test.each(["missing", "invalid"])(
  "a runner-backed candidate runs test on the runner when the setting is %s",
  async (setting) => {
    const root = await mkdtemp(path.join(tmpdir(), "paws-runner-test-"));
    const marker = path.join(root, "check-ran");
    const bare = await originWithPolicy(root, marker, true, setting === "invalid" ? "local" : null);
    const shared = await pgliteDb();
    const checksRuns: string[] = [];
    const journal: string[] = [];
    const a = instance({
      root,
      name: "a",
      bare,
      shared,
      checksRuns,
      journal: (line) => journal.push(line),
    });
    try {
      await a.orchestrator.onLinearEvent(created());
      await seedRows(a.db, (q) => q.orm.update(q.t.workItem).set({ delegatedBy: "delegator-1" }));
      const turn = a.jobs.tick();
      await attachRunnerLease(a.db);
      await turn;
      await a.flush();

      const item = (await listWorkItems(a.db))[0]!;
      const { sha, branch } = (await getItemCandidate(a.db, item.id))!;
      expect(checksRuns).toEqual([`a:${sha}`]);
      expect(existsSync(marker)).toBe(true);
      expect(await git("--git-dir", bare, "rev-parse", `refs/heads/${branch}`)).toBe(sha);
      expect(await git("--git-dir", bare, "for-each-ref", "refs/heads/paws-ci/")).toBe("");
      expect(
        a.githubPaths.filter((route) => /paws-ci|actions\/workflows\/ci\.yml\/runs/.test(route)),
      ).toEqual([]);
      expect(journal.filter((line) => line.includes("test runs on the runner"))).toEqual([
        "item ACME-7 test runs on the runner for acme/app",
      ]);
      expect(journal.some((line) => line.includes("is invalid: /closeout/test"))).toBe(
        setting === "invalid",
      );
      expect(a.tracker.questions).toHaveLength(0);
    } finally {
      await a.orchestrator.shutdown();
      await shared.$client.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  120_000,
);

test.each(["imported", "refused", "cancelled", "spent"])(
  "a runner-backed candidate asks when CI is unreported (%s)",
  async (outcome) => {
    const root = await mkdtemp(path.join(tmpdir(), "paws-candidate-ci-"));
    const bare = await originWithPolicy(root, path.join(root, "check-ran"), true);
    const shared = await pgliteDb();
    const checksRuns: string[] = [];
    const ciRuns: FakeCiRun[] = [];
    const local = outcome === "spent";
    const interruptedCi = local || outcome === "cancelled";
    const journal: string[] = [];
    const bundles: string[][] = [];
    const real = defaultGitExec();
    const publicationGitExec: GitExec = async (args, options) => {
      if (args[0] === "bundle" && args[1] === "create") {
        bundles.push(args);
        if (outcome === "refused") throw new GitCommandError(args, "fatal: bundle refused");
      }
      return real(args, options);
    };
    const a = instance({
      root,
      name: "a",
      bare,
      shared,
      checksRuns,
      journal: (line) => journal.push(line),
      publicationGitExec,
      ciRuns,
      cancelFirstCiRun: interruptedCi,
    });
    try {
      await a.orchestrator.onLinearEvent(created());
      await seedRows(a.db, (q) => q.orm.update(q.t.workItem).set({ delegatedBy: "delegator-1" }));
      const turn = a.jobs.tick();
      await attachRunnerLease(a.db);
      await turn;
      await a.flush();

      const item = (await listWorkItems(a.db))[0]!;
      const recorded = (await getItemCandidate(a.db, item.id))!;
      const ref = candidateRef(itemPathId(item));
      const detail = JSON.stringify({ journal, bundles });
      const failed = journal.filter((line) => line.includes("ci_candidate_push_failed"));
      expect(checksRuns, detail).toEqual([]);
      expect(
        bundles.map((args) => args.includes(ref)),
        detail,
      ).toEqual([true]);
      expect(failed, detail).toHaveLength(outcome === "refused" ? 1 : 0);
      expect(
        await git(
          "--git-dir",
          bare,
          "for-each-ref",
          "--format=%(objectname)",
          "refs/heads/paws-ci/",
        ),
        detail,
      ).toBe(outcome === "refused" ? "" : recorded.sha);
      const asked = a.tracker.questions.at(-1)?.body ?? "";
      expect(asked, detail).toContain(
        interruptedCi
          ? "CI run 7 was cancelled"
          : `CI didn't report test for ${recorded.sha.slice(0, 7)} within 1 min; push again or retry`,
      );
      expect(asked, detail).not.toContain("never started");
      expect((await getWorkItem(a.db, item.id))?.checkpoint?.localTestHead, detail).toBeUndefined();
      if (outcome === "refused") return;
      const question = (await findOpenQuestion(a.db, "ses_1"))!;
      expect(question.options).toContain("Retry Closeout");
      const jobs = CI_TEST_SHARDS.map((name) => ({ name, conclusion: "success" }));
      const receipt = { sha: recorded.sha, run_id: 41, run_attempt: 1, jobs };
      if (!interruptedCi)
        ciRuns.push({ id: 41, head_sha: recorded.sha, head_branch: "paws-ci/acme-7", receipt });
      if (local)
        await recordCiRerun(a.db, {
          itemId: item.id,
          head: recorded.sha,
          runIds: [7],
          reason: "already tried",
          at: Date.now(),
        });
      await a.orchestrator.onLinearEvent({
        ...created(),
        dedupeKey: "retry",
        action: "prompted",
        body: "Retry Closeout",
        payload: JSON.stringify({ questionId: question.id, answeredBy: "pascal" }),
      });
      await waitFor(
        async () => {
          await a.jobs.tick([JOB_KIND.reverify]);
          await a.flush();
          const state = (await getWorkItem(a.db, item.id))?.state;
          return state === "merge_queue" || state === "awaiting_input";
        },
        { timeoutMs: 60_000, what: "Retry Closeout to settle" },
      );
      expect(a.tracker.questions, journal.join("\n")).toHaveLength(1);
      expect((await getWorkItem(a.db, item.id))?.acceptedHead).toBe(recorded.sha);
      expect(a.rerunPosts()).toBe(outcome === "cancelled" ? 1 : 0);
      expect(checksRuns).toEqual(local ? [`a:${recorded.sha}`] : []);
      await pushBranch({
        worktree: mirrorPath(a.pawsRoot, repository.owner, repository.repo),
        ref,
        expected: recorded.sha,
        ci: true,
        issue: item.linearIdentifier!,
        branchKey: itemPathId(item).toLowerCase(),
        owner: repository.owner,
        repo: repository.repo,
        remoteUrl: bare,
        gitExec: publicationGitExec,
        tokenProvider: { mode: "token", tokenFor: async () => "token" },
      });
      expect(bundles, detail).toHaveLength(1);
    } finally {
      await a.orchestrator.shutdown();
      await shared.$client.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  120_000,
);

test("a recorded candidate SHA that GitHub lacks is an error that names it", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paws-candidate-missing-"));
  try {
    const bare = await originWithPolicy(root, path.join(root, "check-ran"));
    const missing = "0123456789abcdef0123456789abcdef01234567";
    const restore = restoreCandidateRef({
      ...repository,
      remoteUrl: bare,
      itemId: "01ACME",
      pawsRoot: path.join(root, "b"),
      sha: missing,
      signal: AbortSignal.timeout(30_000),
    });
    await expect(restore).rejects.toThrow(
      `Candidate head ${missing} of 01ACME is missing on GitHub`,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a GitHub remote is never fetched without the repository's authenticated git", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paws-candidate-access-"));
  try {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    const restore = restoreCandidateRef({
      ...repository,
      remoteUrl: "https://github.com/acme/app.git",
      itemId: "01ACME",
      pawsRoot: path.join(root, "b"),
      sha,
      signal: AbortSignal.timeout(30_000),
    });
    await expect(restore).rejects.toThrow(`Candidate head ${sha} of 01ACME needs GitHub access`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a rolled-back candidate restores the recorded SHA over the cached descendant, and an unrelated one is refused", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paws-candidate-cache-"));
  try {
    const bare = await originWithPolicy(root, path.join(root, "check-ran"));
    const pawsRoot = path.join(root, "a");
    const place = { ...repository, remoteUrl: bare, itemId: "01ACME", pawsRoot };
    const signal = AbortSignal.timeout(30_000);
    const {
      mirrorPath: mirror,
      ref,
      head: main,
    } = await ensureBareMirror(place).then(() => ensureCandidateRef(place));
    const tree = await git("--git-dir", mirror, "rev-parse", `${main}^{tree}`);
    const ahead = await git(
      "--git-dir",
      mirror,
      "-c",
      "user.name=acme",
      "-c",
      "user.email=acme@example.com",
      "commit-tree",
      tree,
      "-p",
      main,
      "-m",
      "ahead",
    );
    await git("--git-dir", mirror, "update-ref", ref, ahead);
    await restoreCandidateRef({ ...place, sha: main, signal });
    expect(await git("--git-dir", mirror, "rev-parse", ref)).toBe(main);

    await git("--git-dir", mirror, "update-ref", ref, main);
    await restoreCandidateRef({ ...place, sha: ahead, signal });
    expect(await git("--git-dir", mirror, "rev-parse", ref)).toBe(ahead);

    const unrelated = await git(
      "--git-dir",
      mirror,
      "-c",
      "user.name=acme",
      "-c",
      "user.email=acme@example.com",
      "commit-tree",
      tree,
      "-m",
      "unrelated",
    );
    await expect(restoreCandidateRef({ ...place, sha: unrelated, signal })).rejects.toThrow(
      `Candidate head ${unrelated} of 01ACME does not descend from its base or main`,
    );
    expect(await git("--git-dir", mirror, "rev-parse", ref)).toBe(ahead);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function originWithPolicy(
  root: string,
  checkMark: string,
  ci = false,
  testMode: string | null = ci ? "ci" : null,
): Promise<string> {
  const bare = path.join(root, "origin.git");
  const seed = path.join(root, "seed");
  await exec("git", ["init", "--bare", "-b", "main", bare]);
  await exec("git", ["clone", bare, seed]);
  await exec("git", ["-C", seed, "config", "user.email", "paws-test@example.com"]);
  await exec("git", ["-C", seed, "config", "user.name", "Paws Test"]);
  await exec("git", ["-C", seed, "config", "commit.gpgsign", "false"]);
  await mkdir(path.join(seed, ".agents", "probes"), { recursive: true });
  const probe = path.join(seed, ".agents", "probes", "contract.ts");
  await writeFile(probe, `process.exit(${ci ? 0 : 1});\n`);
  const check = [
    process.execPath,
    "-e",
    `require("node:fs").writeFileSync(${JSON.stringify(checkMark)}, "ran")`,
  ];
  await writeFile(
    path.join(seed, ".agents", "closeout.yaml"),
    [
      'specVersion: "0.1"',
      "items:",
      "  - id: test",
      "    kind: command",
      "    gate: beforePR",
      `    exec: ${JSON.stringify(ci ? ["bun", "test"] : check)}`,
      "    timeoutSeconds: 30",
      ...(ci ? ['    ci: "test (*)"', '    select: { runner: bun, full_on: ["**"] }'] : []),
    ].join("\n"),
  );
  await writeFile(
    path.join(seed, ".agents", "paws.yaml"),
    [
      "version: 1",
      ...(testMode === null ? [] : [`closeout: { test: ${testMode} }`]),
      "probes:",
      "  - id: api-contract",
      "    summary: No removed field or route.",
      "    probe: .agents/probes/contract.ts",
      "    failOn: P1",
      "    onFail: approve",
      "",
    ].join("\n"),
  );
  await writeFile(path.join(seed, "README.md"), "paws demo\n");
  if (ci)
    await writeFile(
      path.join(seed, "ci.test.ts"),
      `import { test } from "bun:test"; test("passes", () => Bun.write(${JSON.stringify(checkMark)}, "ran"));`,
    );
  await exec("git", ["-C", seed, "add", "."]);
  await exec("git", ["-C", seed, "commit", "-m", "init"]);
  await exec("git", ["-C", seed, "push", "origin", "HEAD:main"]);
  return bare;
}

async function attachRunnerLease(db: Db): Promise<void> {
  for (let attempt = 0; attempt < 2000; attempt += 1) {
    const item = (await listWorkItems(db))[0];
    const run = item?.currentRunId ? await getRun(db, item.currentRunId) : null;
    if (run?.status === "active") {
      const now = Date.now();
      const userId = await putWorkspaceUser(db, {
        id: "user-1",
        linearUserId: "user-linear",
        name: "Owner",
        email: "owner@example.invalid",
      });
      await seedRows(db, (q) =>
        q.orm
          .insert(q.t.workspace)
          .values({ id: "ws-1", linearOrganizationId: "org-1", name: "Workspace", createdAt: now }),
      );
      await syncWorkspaceMember(db, {
        workspaceId: "ws-1",
        userId,
        role: "admin",
        active: true,
        teamIds: [],
        now,
      });
      await seedRows(
        db,
        (q) =>
          q.orm.insert(q.t.runner).values({
            id: "runner-1",
            workspaceId: "ws-1",
            ownerUserId: userId,
            name: "Runner",
            status: "active",
            createdAt: now,
            lastSeenAt: now,
          }),
        (q) => q.orm.insert(q.t.runnerCapacity).values({ runnerId: "runner-1", capacity: 1 }),
        (q) =>
          q.orm.insert(q.t.runnerWork).values({
            runId: run.id,
            runnerId: "runner-1",
            workspaceId: "ws-1",
            generation: 1,
            runnerFence: 0,
            commandId: `cmd-${run.id}`,
            leaseUntil: now + 60_000,
          }),
      );
      return;
    }
    await Bun.sleep(10);
  }
  throw new Error("implement run did not become active");
}

function created(): AcceptedLinearEvent {
  return {
    dedupeKey: "created:issue",
    deliveryId: null,
    source: "webhook",
    action: "created",
    sessionId: "ses_1",
    issueId: "issue",
    activityId: null,
    actorId: null,
    body: null,
    signal: null,
    updatedAtMs: Date.now(),
    payload: "{}",
  };
}
