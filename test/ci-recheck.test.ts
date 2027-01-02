import { fixtureRepositoryConfig } from "./fixture-agents";
import { attachTestWork, postedTexts, type TestIssue } from "./start-work";
import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, spyOn, test } from "bun:test";
import { worktreePath } from "../src/acp";
import type { FakeScript } from "../src/acp/testing/script";
import * as closeoutCommands from "../src/closeout-spec/run/exec";
import { systemClock } from "../src/core";
import { JobLoop, OutboxDispatcher, getWorkItem, listJobs, listWorkItems } from "../src/db";
import { type GitHubResponse } from "../packages/plugin-github/src/host-fault";
import {
  createFakeGitHub,
  fakeMergeReadiness,
  fakePull,
  type FakeCheckContext,
} from "../packages/plugin-github/src/github";
import { itemPathId } from "../src/loop";
import {
  CLOSEOUT_POLICY,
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
import { tempStore } from "./pglite";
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
test.each([false, true])(
  "PR checks feed Closeout with early draft %s",
  async (early) => {
    const layout = await repoLayout("paws-ci-recheck-");
    await commitPolicy(
      layout.bare,
      early ? POLICY.replace("    ci:", "    run_in: ci\n    ci:") : POLICY,
      {
        ".agents/paws.yaml":
          "version: 1\nlimits:\n  ci_fix_attempts: 5\nmerge:\n  ready_for_review: {mode: checks_passed}\n",
      },
    );
    let draft = false;
    let ready = 0;
    const issues: TestIssue[] = [
      {
        id: "recheck",
        identifier: "ENG-8",
        title: "Write ok.txt",
        description: null,
      },
    ];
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
        nth < (early ? 1 : 2)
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
      return {
        status: 200,
        body: { ...shown, draft, node_id: "PR1", mergeable: sha !== conflicted },
      };
    };
    const ran: string[] = [];
    const ciAtCheck: string[] = [];
    const ciAtRead: Array<[tip: string, head: string]> = [];
    const deleted: string[] = [];
    const realCommands = closeoutCommands.createCommandRunner;
    const commands = spyOn(closeoutCommands, "createCommandRunner").mockImplementation(
      (options) => {
        const runner = realCommands(options);
        return {
          ...runner,
          async runLogged(request) {
            ran.push(`${request.itemId}@${request.expectedHead}`);
            ciAtCheck.push(`${await ciTip(layout.bare)}@${request.expectedHead}`);
            return runner.runLogged(request);
          },
        };
      },
    );
    const journal: string[] = [];
    let turns = 0;
    let reviews = 0;
    let sequence = 0;
    const orchestrator = attachTestWork({
      store: db,
      issues,
      admission: workspaceAdmission(db),
      jobs,
      outbox,
      pawsRoot: layout.pawsRoot,
      home: layout.home,
      repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare }],
      retryBaseMs: 10,
      journal: (line) => journal.push(line),
      ciRecheckWait: { pollMs: 10, maxWaitMs: 60_000 },
      // Why: A plugin finds its access in the database, so a read inside a transaction never ends.
      async readRepositoryConfig(mirror, commit) {
        await listWorkItems(db);
        return fixtureRepositoryConfig(mirror, commit);
      },
      githubForRepository: forGitHub(() => ({
        appId: "1",
        installationId: "2",
        privateKeyPem: privateKey as string,
        client: {
          async request(req): Promise<GitHubResponse> {
            if (req.method === "POST" && req.path.endsWith("/pulls")) {
              expect(req.body).toMatchObject({ draft: true });
              draft = early;
              const response = await client.request(req);
              return { ...response, body: { ...(response.body as object), draft, node_id: "PR1" } };
            }
            if (
              req.path === "/graphql" &&
              JSON.stringify(req.body).includes("markPullRequestReadyForReview")
            ) {
              ready++;
              draft = false;
              return {
                status: 200,
                body: {
                  data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } },
                },
              };
            }
            if (isMergeReadiness(req)) {
              const { head } = (req.body as { variables: { head: string } }).variables;
              ciAtRead.push([await ciTip(layout.bare), head]);
              return ci(head);
            }
            if (
              req.method === "DELETE" ||
              (req.path === "/graphql" && JSON.stringify(req.body).includes("updateRefs("))
            )
              deleted.push(req.path);
            const number = Number(/\/pulls\/(\d+)$/.exec(req.path)?.[1]);
            if (number) return pull(await client.request({ ...req, method: "GET" }), number);
            return client.request(req);
          },
        },
      })),
      launch(input) {
        sequence += 1;
        let steps: FakeScript["steps"] = emptyReview().steps;
        if (input.purpose === "implement" || input.purpose === "fix") {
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
      await orchestrator.startIssue();
      const deadline = Date.now() + 120000;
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
        draft,
        ready,
        journal: journal.slice(-12),
        ran,
        jobs: (await listJobs(db)).map(
          (job) => `${job.queue}:${job.status}:${job.lastError ?? ""}`,
        ),
        progress: (await postedTexts(db)).map((update) => `${update.kind}: ${update.body}`),
      });
      expect(await stateOfPg(db, "ENG-8"), detail).toBe("merged");
      if (early) {
        expect(ran, detail).toEqual([]);
        expect(github.opened).toHaveLength(1);
        expect(ready, detail).toBe(1);
        expect(heads).toHaveLength(2);
        expect(turns).toBe(2);
        expect(await ciTip(layout.bare)).toBe("");
        return;
      }
      expect(heads.length, detail).toBe(3);
      const [first, second, third] = heads as [string, string, string];
      expect(conflicted, detail).not.toBeNull();
      expect(heads, detail).not.toContain(conflicted);
      expect(turns, detail).toBe(4);
      const returned = (await listJobs(db)).find(
        (job) =>
          job.jobKey?.startsWith("conflict:") && job.jobKey.endsWith(`:recheck:${conflicted}`),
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
        `item ENG-8 re-check at ${second.slice(0, 7)}: CI: \`test (0/2)\` failed. Sent back to the agent, fix 2 of 5.`,
      );
      expect(ciAtCheck.length, detail).toBeGreaterThan(0);
      expect(ciAtCheck, detail).toEqual(ciAtCheck.map(() => `@${first}`));
      expect(ciAtRead, detail).toEqual(ciAtRead.map(([, head]) => ["", head]));
      expect(new Set(ciAtRead.map(([, head]) => head)), detail).toEqual(
        new Set([first, second, conflicted!, third]),
      );
      expect(deleted, detail).toEqual([]);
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
  },
  180_000,
);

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
    await writeFile(path.join(tmp, ".agents", "paws.yaml"), "version: 1\n");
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
