import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, mock, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { worktreePath } from "../src/acp";
import type { FakeScript } from "../src/acp/testing/script";
import * as closeoutCommands from "../src/closeout-spec/run/exec";
import { FakeClock, JOB_KIND, RunnerCapacityWait, systemClock } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  getWorkItem,
  listJobs,
  listWorkItems,
  putWorkspaceUser,
  runnerSlotFree,
  syncWorkspaceMember,
  type Db,
} from "../src/db";
import { defaultGitExec, type GitHubResponse } from "../src/git";
import {
  createFakeCiRuns,
  createFakeGitHub,
  fakeMergeReadiness,
  fakePull,
  type FakeCheckContext,
  type FakeCiRun,
} from "../packages/plugin-github/src/github";
import { CI_TEST_SHARDS } from "../src/loop/candidate-ci";
import { createFakeTracker, type AcceptedLinearEvent } from "../src/linear";
import { itemPathId } from "../src/loop";
import { attachPlain as attachOrchestrator } from "./scripted-intake";
import { testFromCandidateCi } from "../src/loop/ci-recheck";
import {
  CLOSEOUT_POLICY,
  FAST_CHECK_EXEC,
  emptyReview,
  gitIdentity,
  githubClient,
  isMergeReadiness,
  repoLayout,
  stateOfPg,
  tickWithRestartsPg,
  writeOk,
} from "./e2e-harness";
import { workspaceAdmission } from "./fake-workspace";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { waitFor } from "./wait-for";
import { forGitHub } from "./github-repository";

const exec = promisify(execFile);
const fakeAgent = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;
const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const RUNS = "https://github.com/pmdroid/paws-demo/actions/runs";

const POLICY = CLOSEOUT_POLICY.replace(
  "    timeoutSeconds: 60\n",
  '    timeoutSeconds: 60\n    ci: "test (*)"\n',
);

const BROAD = POLICY.replace(FAST_CHECK_EXEC, '["bun", "test"]').replace(
  '    ci: "test (*)"\n',
  '    ci: "test (*)"\n    select:\n      runner: bun\n      full_on: ["ok.txt"]\n',
);

const shard = (index: number, conclusion: string | null, run: number): FakeCheckContext => ({
  name: `test (${index}/2)`,
  conclusion,
  detailsUrl: `${RUNS}/${run}/job/${run * 10 + index}`,
});

/* Invariant: One task through the merge queue. CI fails on the first accepted head, so the lane
 * sends it back. CI fails again on the fix, so the re-check sends it back without running
 * Closeout. On the third head the pull request conflicts, so the re-check sends it back to rebase
 * whatever its CI says (PAS-990). On the fourth head CI is pending, then green: the re-check waits,
 * takes `test` from CI and runs only the review. That head would fail `test` if it ran.
 */
test("a merge-queue re-check waits for CI, sends red CI to a fix, a conflict to a rebase and takes green CI's results", async () => {
  const layout = await repoLayout("paws-ci-recheck-");
  await commitPolicy(layout.bare);
  const tracker = createFakeTracker([
    {
      linearIssueId: "recheck",
      identifier: "ENG-8",
      title: "Write ok.txt",
      description: null,
      subIssues: [],
    },
  ]);
  const { db, close } = await tempStore();
  const jobs = new JobLoop(db, systemClock, { backoffBaseMs: 10 });
  const outbox = new OutboxDispatcher(db, systemClock);
  const github = createFakeGitHub();
  const client = githubClient(layout.bare, github);
  const heads: string[] = [];
  const reads = new Map<string, number>();
  const ci = async (head: string): Promise<GitHubResponse> => {
    const main = (await git(layout.bare, ["rev-parse", "main"])).trim();
    if (head === conflicted) return { status: 200, body: fakeMergeReadiness(head, main) };
    if (!heads.includes(head)) heads.push(head);
    const read = (reads.get(head) ?? 0) + 1;
    reads.set(head, read);
    const nth = heads.indexOf(head);
    const checks =
      nth < 2
        ? [shard(0, "FAILURE", nth + 1), shard(1, "SUCCESS", nth + 1)]
        : [shard(0, read === 1 ? null : "SUCCESS", 3), shard(1, "SUCCESS", 3)];
    const body = fakeMergeReadiness(head, main);
    body.data.repository.object.statusCheckRollup.contexts.nodes = checks;
    return { status: 200, body };
  };
  let conflicted: string | null = null;
  const pull = async (answer: GitHubResponse, number: number): Promise<GitHubResponse> => {
    const [row] = await listWorkItems(db);
    const worktree = worktreePath(layout.pawsRoot, itemPathId((await getWorkItem(db, row!.id))!));
    const sha = (await git(worktree, ["rev-parse", "HEAD"])).trim();
    if (heads.length === 2 && !heads.includes(sha)) conflicted ??= sha;
    const { repository, title, head: branch } = github.opened[number - 1]!;
    const merged = (answer.body as { merge_commit_sha: string | null }).merge_commit_sha;
    const shown = fakePull({ number, repository, title, branch, sha, ...(merged && { merged }) });
    return { status: 200, body: { ...shown, mergeable: sha !== conflicted } };
  };
  const ran: string[] = [];
  const ciAtCheck: string[] = [];
  const ciAtRead: Array<[tip: string, head: string]> = [];
  const deleted: string[] = [];
  const realCommands = closeoutCommands.createCommandRunner;
  const commands = spyOn(closeoutCommands, "createCommandRunner").mockImplementation((options) => {
    const runner = realCommands(options);
    return {
      ...runner,
      async runLogged(request) {
        ran.push(`${request.itemId}@${request.expectedHead}`);
        ciAtCheck.push(`${await ciTip(layout.bare)}@${request.expectedHead}`);
        return runner.runLogged(request);
      },
    };
  });
  const journal: string[] = [];
  let turns = 0;
  let reviews = 0;
  let sequence = 0;
  const orchestrator = attachOrchestrator({
    store: db,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    tracker,
    repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare }],
    retryBaseMs: 10,
    journal: (line) => journal.push(line),
    ciRecheckWait: { pollMs: 10, maxWaitMs: 60_000 },
    githubForRepository: forGitHub(() => ({
      appId: "1",
      installationId: "2",
      privateKeyPem: privateKey as string,
      client: {
        async request(req): Promise<GitHubResponse> {
          if (isMergeReadiness(req)) {
            const { head } = (req.body as { variables: { head: string } }).variables;
            ciAtRead.push([await ciTip(layout.bare), head]);
            return ci(head);
          }
          if (req.method === "DELETE" && req.path.includes("/git/refs/heads/paws-ci/")) {
            deleted.push(req.path);
            const ref = decodeURIComponent(req.path.slice(req.path.indexOf("refs/heads/")));
            await git(layout.bare, ["update-ref", "-d", ref]);
            return { status: 204, body: null };
          }
          const number = Number(/\/pulls\/(\d+)$/.exec(req.path)?.[1]);
          if (number) return pull(await client.request({ ...req, method: "GET" }), number);
          return client.request(req);
        },
      },
    })),
    launch(input) {
      sequence += 1;
      let steps: FakeScript["steps"] = emptyReview().steps;
      if (input.purpose === "implement") {
        turns += 1;
        const file = turns === 1 ? null : turns === 2 ? "fix.txt" : `header-${turns}.txt`;
        steps = [
          file === null
            ? writeOk(input.worktree)
            : { type: "fs_write", path: path.join(input.worktree, file), content: "fix\n" },
          { type: "end" },
        ];
      } else if (input.purpose === "review") reviews += 1;
      const scriptPath = path.join(layout.root, `recheck-${sequence}.json`);
      writeFileSync(
        scriptPath,
        JSON.stringify({
          model: input.role === "reviewer" ? "test-codex-model" : "test-claude-model",
          steps,
        }),
      );
      return { command: process.execPath, args: [fakeAgent, "", scriptPath], env: process.env };
    },
  });
  try {
    await orchestrator.onLinearEvent(linearEvent());
    const deadline = Date.now() + 120_000;
    while (
      Date.now() < deadline &&
      !["failed", "merged", "awaiting_input"].includes((await stateOfPg(db, "ENG-8")) ?? "")
    ) {
      if ((await tickWithRestartsPg(jobs, orchestrator, db)) === null) {
        await outbox.tick();
        await Bun.sleep(25);
      }
    }
    while ((await outbox.tick()).length > 0) await outbox.idle();
    const detail = JSON.stringify({
      heads,
      ran,
      jobs: (await listJobs(db)).map((job) => `${job.queue}:${job.status}:${job.lastError ?? ""}`),
      progress: tracker.progress.map((update) => `${update.kind}: ${update.body}`),
    });
    expect(await stateOfPg(db, "ENG-8"), detail).toBe("merged");
    expect(heads.length, detail).toBe(3);
    const [first, second, third] = heads as [string, string, string];
    expect(conflicted, detail).not.toBeNull();
    expect(heads, detail).not.toContain(conflicted);
    expect(turns, detail).toBe(4);
    const returned = (await listJobs(db)).find(
      (job) => job.jobKey?.startsWith("conflict:") && job.jobKey.endsWith(`:recheck:${conflicted}`),
    );
    expect(returned?.payload, detail).toMatchObject({ reason: "conflict" });
    expect(journal, detail).toContain(
      `item ENG-8 re-check at ${conflicted!.slice(0, 7)}: the pull request conflicts with main. Sent back to the agent to rebase.`,
    );
    expect(ran, detail).toContain(`test@${first}`);
    expect(
      ran.filter((entry) => !entry.endsWith(first)),
      detail,
    ).toEqual([]);
    expect(reads.get(third), detail).toBeGreaterThanOrEqual(2);
    expect(reviews, detail).toBe(2);
    expect(
      journal.some((line) => line.includes("waits for CI")),
      detail,
    ).toBe(true);
    expect(journal, detail).toContain(
      `item ENG-8 re-check at ${second.slice(0, 7)}: CI: \`test (0/2)\` failed. Sent back to the agent, fix 2 of 3.`,
    );
    expect(ciAtCheck.length, detail).toBeGreaterThan(0);
    expect(ciAtCheck, detail).toEqual(ciAtCheck.map(() => `@${first}`));
    expect(ciAtRead, detail).toEqual(ciAtRead.map(([, head]) => ["", head]));
    expect(new Set(ciAtRead.map(([, head]) => head)), detail).toEqual(
      new Set([first, second, conflicted!, third]),
    );
    expect(deleted.length, detail).toBeGreaterThan(0);
    expect(await ciTip(layout.bare), detail).toBe("");
    const message = await git(layout.bare, ["log", "-1", "--format=%B", "main"]);
    expect(message, detail).toContain(
      `- test (command): passed attempt 1 — from CI run ${RUNS}/3/job/30: \`test (0/2)\` success, \`test (1/2)\` success`,
    );
  } finally {
    commands.mockRestore();
    await orchestrator.shutdown().catch(() => undefined);
    await close();
    await layout.cleanup();
  }
}, 180_000);

test.each(["refused", "full", "over", "narrow", "unwritable", "transient"] as const)(
  "a %s candidate goes to paws-ci only when its test check is broad and takes test from CI there",
  pushedCandidate,
  180_000,
);

test(
  "a full-suite test that passed in the agent's turn is accepted without waiting for CI",
  () => pushedCandidate("in-turn"),
  180_000,
);

test(
  "a deferred test frees the runner slot while CI runs and takes it back to run test locally",
  () => pushedCandidate("late"),
  180_000,
);

test(
  "a local test parked for a runner slot runs locally when its job comes back, without waiting for CI again",
  () => pushedCandidate("parked"),
  180_000,
);

type Selection =
  | "refused"
  | "full"
  | "over"
  | "narrow"
  | "unwritable"
  | "late"
  | "parked"
  | "transient"
  | "in-turn";

async function pushedCandidate(mode: Selection): Promise<void> {
  const clock = mode === "transient" ? new FakeClock(Date.now()) : systemClock;
  const refused = mode === "refused";
  const unwritable = mode === "unwritable";
  const files = {
    full: 0,
    refused: 0,
    over: 121,
    narrow: 30,
    unwritable: 0,
    late: 0,
    parked: 0,
    transient: 0,
    "in-turn": 0,
  }[mode];
  const inTurn = mode === "in-turn";
  const pushed = ["full", "over", "late", "parked", "transient"].includes(mode);
  const ci = mode === "late" || mode === "parked" ? "late" : pushed ? "passed" : mode;
  const marks: Promise<unknown>[] = [];
  const layout = await repoLayout("paws-ci-refused-");
  const tests = Object.fromEntries(
    Array.from({ length: files }, (_, i) => [
      `a${i}.test.ts`,
      `import { test } from "bun:test";\nimport "./a";\ntest("a", () => {});\n`,
    ]),
  );
  const policy = files ? BROAD.replace('["ok.txt"]', '["scripts/**"]') : BROAD;
  await commitPolicy(layout.bare, policy, { "a.ts": "export {};\n", ...tests });
  const tracker = createFakeTracker([
    {
      linearIssueId: "recheck",
      identifier: "ENG-8",
      title: "Write ok.txt",
      description: null,
      subIssues: [],
    },
  ]);
  const { db, close } = await tempStore();
  const jobs = new JobLoop(db, clock, { backoffBaseMs: 10 });
  const outbox = new OutboxDispatcher(db, clock);
  const ran: string[] = [];
  const slotFree: boolean[] = [];
  const realCommands = closeoutCommands.createCommandRunner;
  const commands = spyOn(closeoutCommands, "createCommandRunner").mockImplementation((options) => {
    const runner = realCommands(options);
    return {
      ...runner,
      async runLogged(request) {
        ran.push(`${request.itemId}@${request.expectedHead}`);
        if (request.itemId === "test" && ci === "late")
          slotFree.push(await runnerSlotFree(db, ["box"], Date.now()));
        if (request.itemId === "test" && mode === "parked" && ran.length === 1)
          throw new RunnerCapacityWait(["box"]);
        return runner.runLogged(request);
      },
    };
  });
  const journal: string[] = [];
  const gitExec = defaultGitExec();
  const client = githubClient(layout.bare, createFakeGitHub());
  const runs: FakeCiRun[] = [];
  const results: string[] = [];
  const ciRuns = createFakeCiRuns(runs);
  let resets = 0;
  const orchestrator = attachOrchestrator({
    clock,
    store: db,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    tracker,
    repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare }],
    retryBaseMs: 10,
    placementPollMs: 10,
    journal: (line) => journal.push(line),
    ciRecheckWait: { pollMs: 20, maxWaitMs: ci === "late" ? 2_000 : 60_000 },
    publicationGitExec: async (args, { signal: _signal, ...options }) => {
      if (refused && args.some((arg) => arg.includes("refs/heads/paws-ci/")))
        throw new Error("push refused");
      const result = await gitExec(args, options);
      if (ci === "late" && !slotFree.length && args.some((arg) => arg.includes("paws-ci/"))) {
        await occupySlot(db, (await listWorkItems(db))[0]!.currentRunId!);
        slotFree.push(await runnerSlotFree(db, ["box"], Date.now()));
      }
      return result;
    },
    githubForRepository: forGitHub(() => ({
      appId: "1",
      installationId: "2",
      privateKeyPem: privateKey as string,
      client: {
        async request(req) {
          const branch = /\/actions\/workflows\/ci\.yml\/runs\?branch=([^&]+)/.exec(req.path);
          if (unwritable && branch) {
            const head_branch = decodeURIComponent(branch[1]!);
            const live = { id: 9, head_sha: "0".repeat(40), head_branch, status: "queued" };
            return { status: 200, body: { workflow_runs: [live] } };
          }
          if (unwritable && JSON.stringify(req.body ?? null).includes('"actions":"write"'))
            return { status: 422, body: { message: "permissions not granted" } };
          const sha = /head_sha=(\w+)/.exec(req.path)?.[1];
          const outage = sha || req.path === "/repos/pmdroid/paws-demo";
          if (outage && mode === "transient" && resets++ < 2)
            throw Object.assign(new Error("The socket connection was closed unexpectedly"), {
              code: "ECONNRESET",
            });
          if (sha && !runs.some((run) => run.head_sha === sha) && ci === "late") {
            runs.push({ id: 41, head_sha: sha, head_branch: "paws-ci/ENG-8", status: "queued" });
            slotFree.push(await runnerSlotFree(db, ["box"], Date.now()));
          } else if (sha && !runs.some((run) => run.head_sha === sha)) {
            const shards = CI_TEST_SHARDS.map((name) => ({ name, conclusion: "success" }));
            runs.push({ id: 41, head_sha: sha, head_branch: "paws-ci/ENG-8", jobs: shards });
          }
          return ciRuns.respond(req) ?? client.request(req);
        },
      },
    })),
    launch(input) {
      if (input.purpose === "review")
        marks.push(
          listJobs(db).then((all) =>
            all.filter((job) => job.status === "running").map((job) => job.payload),
          ),
        );
      const steps =
        input.purpose === "implement"
          ? [
              files
                ? { ...writeOk(input.worktree, ""), path: path.join(input.worktree, "a.ts") }
                : writeOk(input.worktree),
              ...(inTurn
                ? [
                    {
                      type: "terminal" as const,
                      command: "sh",
                      args: [
                        "-c",
                        "git add -A && git -c user.name=t -c user.email=t@t commit -qm change",
                      ],
                      cwd: input.worktree,
                    },
                    { type: "run_check" as const, id: "test" },
                  ]
                : []),
              { type: "end" as const },
            ]
          : emptyReview().steps;
      const scriptPath = path.join(layout.root, `refused-${input.purpose}-${Date.now()}.json`);
      const result = inTurn && input.purpose === "implement" ? `${scriptPath}.result` : "";
      if (result) results.push(result);
      writeFileSync(
        scriptPath,
        JSON.stringify({
          model: input.role === "reviewer" ? "test-codex-model" : "test-claude-model",
          steps,
        }),
      );
      return { command: process.execPath, args: [fakeAgent, result, scriptPath], env: process.env };
    },
  });
  try {
    await orchestrator.onLinearEvent(linearEvent());
    await waitFor(
      async () => {
        if ((await tickWithRestartsPg(jobs, orchestrator, db)) === null) await outbox.tick();
        if (clock instanceof FakeClock) {
          const held = (await listJobs(db)).find(
            (job) => job.queue === JOB_KIND.reverify && job.status === "pending",
          );
          if (held) {
            expect(held.runAt - clock.now()).toBe(300_000);
            expect(await stateOfPg(db, "ENG-8")).toBe("verifying");
            expect(tracker.questions).toHaveLength(0);
            clock.advance(300_000);
          }
        }
        if (mode === "parked") {
          const parked = (await listJobs(db)).find(
            (job) => job.status === "pending" && job.runAt > Date.now(),
          );
          if (parked) {
            await seed(
              db,
              (q) =>
                q.orm
                  .update(q.t.runnerCapacity)
                  .set({ capacity: 2 })
                  .where(eq(q.t.runnerCapacity.runnerId, "box")),
              (q) => q.orm.update(q.t.job).set({ runAt: 0 }).where(eq(q.t.job.id, parked.id)),
            );
          }
        }
        return ["failed", "merged", "awaiting_input"].includes(
          (await stateOfPg(db, "ENG-8")) ?? "",
        );
      },
      { timeoutMs: 120_000, what: "ENG-8 to settle" },
    );
    const turn = results.map((file) => JSON.parse(readFileSync(file, "utf8")).closeouts);
    const detail = JSON.stringify({ ran, journal, slotFree, turn });
    expect(await stateOfPg(db, "ENG-8"), detail).toBe("merged");
    if (inTurn) {
      expect(turn[0]?.[0], detail).toStartWith("test passed.");
      expect(
        journal.filter((line) => line.includes("waits for CI to run test")),
        detail,
      ).toEqual([]);
      const accepted = await git(layout.bare, ["log", "-1", "--format=%B", "main"]);
      expect(accepted, detail).toContain(
        "- test (command): passed attempt 1 — passed in the agent's turn",
      );
      return;
    }
    expect(slotFree, detail).toEqual(mode === "late" ? [false, true, false] : slotFree);
    const waits = journal.filter((line) => line.includes("waits for CI to run test"));
    expect(waits, detail).toHaveLength(mode === "transient" ? 2 : pushed ? 1 : 0);
    if (mode === "parked")
      expect(
        ran.filter((entry) => entry.startsWith("test@")),
        detail,
      ).toHaveLength(2);
    if (ci === "passed")
      expect(JSON.stringify(await Promise.all(marks)), detail).not.toContain('"kind":"ci"');
    const failed = journal.filter((line) => line.includes("ci_candidate_push_failed"));
    expect(failed, detail).toHaveLength(refused ? 1 : 0);
    expect(resets > 2, detail).toBe(mode === "transient");
    expect(
      ran.some((entry) => entry.startsWith("test@")),
      detail,
    ).toBe(ci !== "passed");
    expect(await ciTip(layout.bare), detail).toBe(pushed ? runs[0]!.head_sha : "");
    const skipped = journal.filter((line) => line.includes("paws-ci skipped"));
    expect(skipped, detail).toEqual(
      mode === "narrow" ? ["item ENG-8 paws-ci skipped: selection selected/30"] : [],
    );
    const held = journal.filter((line) => line.includes("not pushed: run 9 of an older candidate"));
    expect(held, detail).toHaveLength(unwritable ? 1 : 0);
    const message = await git(layout.bare, ["log", "-1", "--format=%B", "main"]);
    if (ci === "late")
      expect(journal, detail).toContain(
        `item ENG-8 test at ${runs[0]!.head_sha.slice(0, 7)} from CI: runs locally, CI did not finish in time`,
      );
    if (ci === "passed")
      expect(message, detail).toContain(`passed attempt 1 — from CI run ${RUNS}/41/attempts/1:`);
  } finally {
    commands.mockRestore();
    await orchestrator.shutdown().catch(() => undefined);
    await close();
    await layout.cleanup();
  }
}

async function occupySlot(db: Db, runId: string): Promise<void> {
  const ownerUserId = await putWorkspaceUser(db, {
    id: "slot-owner",
    linearUserId: "slot-owner-linear",
    name: "Owner",
    email: "owner@example.invalid",
  });
  await seed(db, (q) =>
    q.orm
      .insert(q.t.workspace)
      .values({ id: "ws-slot", linearOrganizationId: "org-slot", name: "Slot", createdAt: 0 }),
  );
  await syncWorkspaceMember(db, {
    workspaceId: "ws-slot",
    userId: ownerUserId,
    role: "admin",
    active: true,
    teamIds: [],
    now: 0,
  });
  await seed(
    db,
    (q) =>
      q.orm.insert(q.t.runner).values({
        id: "box",
        workspaceId: "ws-slot",
        ownerUserId,
        name: "box",
        status: "active",
        createdAt: 0,
        lastSeenAt: Date.now(),
      }),
    (q) => q.orm.insert(q.t.runnerCapacity).values({ runnerId: "box", capacity: 1 }),
    (q) =>
      q.orm.insert(q.t.runnerWork).values({
        runId,
        runnerId: "box",
        workspaceId: "ws-slot",
        generation: 1,
        runnerFence: 0,
        commandId: "cmd-checks",
        leaseUntil: 0,
        endedAt: 1,
        teardownConfirmedAt: 1,
      }),
    (q) => q.orm.update(q.t.run).set({ status: "active" }).where(eq(q.t.run.id, runId)),
  );
}

async function commitPolicy(
  bare: string,
  policy = POLICY,
  files: Record<string, string> = {},
): Promise<void> {
  const tmp = await mkdtemp(path.join(tmpdir(), "paws-ci-policy-"));
  try {
    await exec("git", ["clone", bare, tmp]);
    await gitIdentity(tmp);
    await writeFile(path.join(tmp, ".agents", "closeout.yaml"), policy);
    await writeFile(path.join(tmp, ".agents", "paws.yaml"), "version: 1\ncloseout: { test: ci }\n");
    for (const [name, text] of Object.entries(files)) await writeFile(path.join(tmp, name), text);
    await exec("git", ["-C", tmp, "add", "."]);
    await exec("git", ["-C", tmp, "commit", "-m", "map test to CI"]);
    await exec("git", ["-C", tmp, "push", "origin", "HEAD:main"]);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

async function ciTip(bare: string): Promise<string> {
  return (
    await git(bare, ["for-each-ref", "--format=%(objectname)", "refs/heads/paws-ci/"])
  ).trim();
}

async function git(dir: string, args: string[]): Promise<string> {
  return (await exec("git", ["-C", dir, ...args])).stdout;
}

function linearEvent(): AcceptedLinearEvent {
  return {
    dedupeKey: "created:recheck",
    deliveryId: null,
    source: "webhook",
    action: "created",
    sessionId: "ses_1",
    issueId: "recheck",
    activityId: null,
    actorId: null,
    body: null,
    signal: null,
    updatedAtMs: Date.now(),
    payload: "{}",
  };
}

test.each([true, false])(
  "cancelled candidate CI stops polling with deferred=%s",
  async (deferred) => {
    const reason = "CI run 7 was cancelled";
    const read = mock(async () => ({ state: "unusable" as const, reason }));
    const sleep = mock(async () => {
      throw new Error("cancelled CI must not sleep");
    });
    expect(
      await testFromCandidateCi({
        id: "test",
        head: "5d3f8c73",
        read,
        sleep,
        deferred,
        now: () => 0,
      }),
    ).toEqual({ kind: deferred ? "unreported" : "local", reason });
    expect(read).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  },
);
